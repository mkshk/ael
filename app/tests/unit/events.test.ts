import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SseParser } from '../../src/main/engine/sse';
import { describeEvent } from '../../src/renderer/src/run/events';
import type { RunEvent } from '../../src/shared/views';

const stored = (): RunEvent[] =>
  new SseParser()
    .feed(fs.readFileSync(path.join(__dirname, 'fixtures', 'engine', 'events.txt'), 'utf8'))
    .map((f) => {
      const data = JSON.parse(f.data) as Record<string, unknown>;
      return { id: f.id!, event: String(data.event), data };
    });

describe('describeEvent', () => {
  it('describes a real run in words', () => {
    const lines = stored().map((e) => describeEvent(e).text);
    expect(lines).toEqual([
      'Run started (run)',
      'Permissions granted',
      'Started text',
      'text succeeded',
      'Started data',
      'data succeeded',
      'Started if#1',
      'Skipped filed',
      'Started flagged',
      'Approval requested for flagged',
      'Waiting for approval of flagged',
      'Run finished: waiting for approval',
    ]);
  });

  it('keeps the node, time, execution and a tone', () => {
    const [, , started, succeeded] = stored();
    expect(describeEvent(started!)).toMatchObject({ node: 'text', execution: 1, tone: 'neutral', detail: 'document.extract_text@1.0.0' });
    expect(describeEvent(succeeded!)).toMatchObject({ tone: 'success', tMs: 2.6 });
  });

  it('says why a run failed and handles events it does not know', () => {
    const failed = describeEvent({ id: '1.9', event: 'run_finished', data: { status: 'failed', error: { message: 'boom' } } });
    expect(failed).toMatchObject({ text: 'Run finished: failed', tone: 'danger', detail: 'boom' });
    expect(describeEvent({ id: '1.1', event: 'agent_step', data: { node: 'a' } }).text).toBe('agent_step in a');
    expect(describeEvent({ id: '1.2', event: 'brand_new', data: {} }).text).toBe('brand_new');
  });
});
