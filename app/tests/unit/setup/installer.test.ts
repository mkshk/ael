import { describe, expect, it } from 'vitest';
import type { Progress } from '../../../src/shared/setup';
import { Aborted, Installer, isAbort, type StepDef } from '../../../src/main/setup/installer';

const settle = () => new Promise((r) => setTimeout(r, 0));

function step(id: string, run: StepDef['run'] = async () => 'done'): StepDef {
  return { id, label: id, run };
}

/** A step that waits until released or aborted; aborting keeps "partial work" for the next try. */
function gate(id: string) {
  let release: () => void = () => {};
  let runs = 0;
  const def: StepDef = {
    id,
    label: id,
    run: ({ signal, report }) => {
      runs++;
      report({ detail: 'downloading', bytesDone: 10, bytesTotal: 100 });
      return new Promise((resolve, reject) => {
        release = () => resolve('done');
        signal.addEventListener('abort', () => reject(new Aborted('paused')));
      });
    },
  };
  return { def, release: () => release(), runs: () => runs };
}

describe('Installer', () => {
  it('runs the steps in order and reports each outcome', async () => {
    const order: string[] = [];
    const emitted: Progress[] = [];
    const installer = new Installer((p) => emitted.push(p));
    installer.load([
      step('a', async () => (order.push('a'), 'done')),
      step('b', async () => (order.push('b'), 'skipped')),
      step('c', async ({ report }) => (order.push('c'), report({ bytesDone: 5, bytesTotal: 5 }), 'done')),
    ]);
    await installer.start();
    expect(order).toEqual(['a', 'b', 'c']);
    const progress = installer.progress();
    expect(progress.status).toBe('done');
    expect(progress.steps.map((s) => s.state)).toEqual(['done', 'skipped', 'done']);
    expect(progress.steps[2]?.bytesDone).toBe(5);
    expect(emitted.at(-1)?.status).toBe('done');
    expect(installer.busy).toBe(false);
  });

  it('stops at a failing step with its code, and Resume runs it again', async () => {
    let tries = 0;
    const installer = new Installer(() => {});
    installer.load([
      step('a'),
      step('b', async () => {
        tries++;
        if (tries === 1) throw Object.assign(new Error('the disk is full'), { code: 'disk_full' });
        return 'done';
      }),
      step('c'),
    ]);
    await installer.start();
    expect(installer.progress()).toMatchObject({ status: 'failed', error: { code: 'disk_full', message: 'the disk is full' } });
    expect(installer.progress().steps.map((s) => s.state)).toEqual(['done', 'failed', 'pending']);
    await installer.start();
    expect(installer.progress().status).toBe('done');
    expect(installer.progress().error).toBeUndefined();
    expect(tries).toBe(2);
  });

  it('pauses the running step and resumes it from the top', async () => {
    const g = gate('download');
    const installer = new Installer(() => {});
    installer.load([step('a'), g.def, step('c')]);
    const run = installer.start();
    await settle();
    expect(installer.progress().steps[1]).toMatchObject({ state: 'running', detail: 'downloading', bytesDone: 10, bytesTotal: 100 });
    installer.pause();
    expect(installer.status).toBe('pausing');
    await run;
    expect(installer.progress().status).toBe('paused');
    expect(installer.progress().steps.map((s) => s.state)).toEqual(['done', 'paused', 'pending']);
    const again = installer.start();
    await settle();
    g.release();
    await again;
    expect(installer.progress().status).toBe('done');
    expect(g.runs()).toBe(2);
  });

  it('cancels a run, and a paused one', async () => {
    const g = gate('download');
    const installer = new Installer(() => {});
    installer.load([g.def, step('after')]);
    const run = installer.start();
    await settle();
    installer.cancel();
    await run;
    expect(installer.status).toBe('cancelled');
    expect(installer.progress().steps[1]?.state).toBe('pending');

    const paused = new Installer(() => {});
    const h = gate('x');
    paused.load([h.def]);
    const r = paused.start();
    await settle();
    paused.pause();
    await r;
    paused.cancel();
    expect(paused.status).toBe('cancelled');
  });

  it('refuses new steps while running', async () => {
    const g = gate('x');
    const installer = new Installer(() => {});
    installer.load([g.def]);
    const run = installer.start();
    expect(() => installer.load([])).toThrow('already running');
    expect(installer.start()).toBe(run);
    g.release();
    await run;
  });

  it('runs onDone before it reports done, and only when every step finished', async () => {
    const seen: string[] = [];
    const installer = new Installer(
      (p) => seen.push(p.status),
      Date.now,
      async () => void seen.push('onDone'),
    );
    installer.load([step('a')]);
    await installer.start();
    expect(seen.indexOf('onDone')).toBeLessThan(seen.lastIndexOf('done'));
    expect(seen.filter((s) => s === 'done')).toHaveLength(1);

    const failing = new Installer(() => {}, Date.now, async () => void seen.push('not this'));
    failing.load([step('x', async () => Promise.reject(new Error('no')))]);
    await failing.start();
    expect(seen).not.toContain('not this');
  });

  it('computes a transfer rate over the last seconds', async () => {
    let now = 0;
    const installer = new Installer(() => {}, () => now);
    let report: (u: { bytesDone: number }) => void = () => {};
    let finish: () => void = () => {};
    installer.load([
      {
        id: 'x',
        label: 'x',
        run: (ctx) => {
          report = ctx.report;
          return new Promise((resolve) => (finish = () => resolve('done')));
        },
      },
    ]);
    const run = installer.start();
    await settle();
    report({ bytesDone: 0 });
    now = 1000;
    report({ bytesDone: 5_000_000 });
    expect(installer.progress().steps[0]?.rate).toBe(5_000_000);
    finish();
    await run;
    expect(installer.progress().steps[0]?.rate).toBeUndefined();
  });

  it('isAbort recognizes aborts', () => {
    const live = new AbortController();
    expect(isAbort(new Aborted('x'), live.signal)).toBe(true);
    expect(isAbort({ code: 'aborted' }, live.signal)).toBe(true);
    expect(isAbort(new Error('x'), live.signal)).toBe(false);
    live.abort();
    expect(isAbort(new Error('x'), live.signal)).toBe(true);
  });
});
