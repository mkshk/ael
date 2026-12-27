import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toRunDetail } from '../../src/main/engine/views';
import { keyForPath, layoutGraph, nodesByKey, SIZES, statusByKey } from '../../src/renderer/src/run/layout';
import type { GraphNode, NodeRow } from '../../src/shared/views';

const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'engine', name), 'utf8'));
const triage = toRunDetail(fixture('run-waiting.json'));
const summarize = toRunDetail(fixture('run-dry.json'));
const asking = toRunDetail(fixture('run-asking.json'));

const step = (id: string, deps: string[] = []): GraphNode => ({ id, kind: 'step', deps: deps.map((node) => ({ node, kind: 'data' })) });

describe('layoutGraph', () => {
  it('puts each node in the column after its latest dependency', () => {
    const layout = layoutGraph([step('a'), step('b', ['a']), step('c', ['a']), step('d', ['b', 'c'])]);
    const x = Object.fromEntries(layout.nodes.map((n) => [n.key, n.x]));
    expect(x.a).toBe(0);
    expect(x.b).toBe(x.c);
    expect(x.b).toBe(SIZES.nodeWidth + SIZES.gapX);
    expect(x.d).toBe(2 * (SIZES.nodeWidth + SIZES.gapX));
    expect(layout.edges.map((e) => e.key).sort()).toEqual(['a->b', 'a->c', 'b->d', 'c->d']);
    const ys = layout.nodes.filter((n) => n.key === 'b' || n.key === 'c').map((n) => n.y);
    expect(new Set(ys).size).toBe(2);
  });

  it('nests if branches as lanes, parents before children, positions relative to the parent', () => {
    const layout = layoutGraph(triage.graph!.nodes);
    const keys = layout.nodes.map((n) => n.key);
    expect(keys).toEqual(['text', 'data', 'if#1', 'if#1/then/flagged', 'if#1/else/filed']);
    const container = layout.nodes.find((n) => n.key === 'if#1')!;
    expect(container.lanes?.map((l) => l.label)).toEqual(['then', 'else']);
    const flagged = layout.nodes.find((n) => n.key === 'if#1/then/flagged')!;
    expect(flagged.parentKey).toBe('if#1');
    expect(flagged.x).toBe(SIZES.pad);
    expect(flagged.y + flagged.height).toBeLessThanOrEqual(container.height);
    expect(container.width).toBe(SIZES.nodeWidth + 2 * SIZES.pad);
    // data feeds the if; order edges keep their kind
    expect(layout.edges.find((e) => e.key === 'text->if#1')?.kind).toBe('order');
  });

  it('survives a dependency cycle (not produced by the compiler)', () => {
    const layout = layoutGraph([step('a', ['b']), step('b', ['a'])]);
    expect(layout.nodes).toHaveLength(2);
  });
});

describe('keyForPath and statusByKey', () => {
  it('maps node paths to graph keys, through loops and branches', () => {
    const nodes = summarize.graph!.nodes;
    expect(keyForPath(nodes, 'for#1[0]/text')).toBe('for#1/body/text');
    expect(keyForPath(nodes, 'for#1[12]/text')).toBe('for#1/body/text');
    expect(keyForPath(nodes, 'body')).toBe('body');
    expect(keyForPath(nodes, 'text')).toBeNull(); // only exists inside the loop
    expect(keyForPath(nodes, 'nope[0]/text')).toBeNull();
    expect(keyForPath(nodes, 'files/inner')).toBeNull(); // a sub-workflow's rows
    expect(keyForPath(triage.graph!.nodes, 'flagged')).toBe('if#1/then/flagged');
  });

  it('gives each node the state that matters most across its rows', () => {
    const nodes = summarize.graph!.nodes;
    const row = (p: string, state: NodeRow['state']): NodeRow => ({ path: p, kind: 'step', state, attempts: 1 });
    const statuses = statusByKey(nodes, [row('for#1[0]/text', 'succeeded'), row('for#1[1]/text', 'failed'), row('for#1[2]/text', 'skipped'), row('files', 'succeeded')]);
    expect(statuses.get('for#1/body/text')).toMatchObject({ state: 'failed' });
    expect(statuses.get('for#1/body/text')?.rows).toHaveLength(3);
    expect(statuses.get('files')?.state).toBe('succeeded');
  });

  it('reads the real run: the waiting step and the skipped branch', () => {
    const statuses = statusByKey(triage.graph!.nodes, triage.nodes);
    expect(statuses.get('if#1/then/flagged')?.state).toBe('waiting');
    expect(statuses.get('if#1/else/filed')?.state).toBe('skipped');
    expect([...nodesByKey(triage.graph!.nodes).keys()]).toEqual(['text', 'data', 'if#1', 'if#1/then/flagged', 'if#1/else/filed']);
  });

  it('reads a run with a loop until and a match (ael-ir/2), waiting for an answer', () => {
    const statuses = statusByKey(asking.graph!.nodes, asking.nodes);
    expect(statuses.get('loop#1/body/tries')).toMatchObject({ state: 'succeeded' });
    expect(statuses.get('loop#1/body/tries')?.rows).toHaveLength(3); // one per pass
    expect(statuses.get('match#2/"b", "c"/other')?.state).toBe('succeeded');
    expect(statuses.get('match#2/else/none')?.state).toBe('skipped');
    expect(statuses.get('month')?.state).toBe('waiting');
    expect(keyForPath(asking.graph!.nodes, 'tries')).toBeNull(); // only exists inside the loop
  });
});
