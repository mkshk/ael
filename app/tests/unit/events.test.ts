import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SseParser } from '../../src/main/engine/sse';
import { appendEvent, describeEvent, latestProgress } from '../../src/renderer/src/run/events';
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
      'Run finished: waiting for you',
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

  it('describes the person and task-loop events (M12)', () => {
    const line = (event: string, data: Record<string, unknown> = {}) => describeEvent({ id: '2.1', event, data });
    expect(line('question_asked', { node: 'month', capability: 'human.ask' }).text).toBe('month asks you a question');
    expect(line('question_pending', { node: 'month' })).toMatchObject({ text: 'Waiting for your answer to month', tone: 'warning' });
    expect(line('question_answered', { node: 'month', by: 'asker' })).toMatchObject({ text: 'Answered month', tone: 'success' });
    expect(line('question_declined', { node: 'month' }).text).toBe('Declined month');
    expect(line('message_delivered', { node: 'helper', turn: 2, seq: 1 })).toMatchObject({ text: 'Your message reached helper', tone: 'info' });
    expect(line('run_paused', { node: '' })).toMatchObject({ text: 'Paused, as you asked', tone: 'warning' });
    expect(line('loop_again', { node: 'loop#1', iteration: 0 }).text).toBe('loop#1 runs again');
    expect(line('tools_loaded', { node: 'helper', tools: ['filesystem.read'] }).text).toBe('Tools found for helper');
    expect(line('plan_revised', { node: 'b', objective: 'x', why: 'y' }).text).toBe('Plan revised for b');
    expect(line('replan_skipped', { node: '' }).text).toBe('Plan kept as it was');
  });
});

describe('capability progress', () => {
  const progress = (id: string, node: string, fraction: number | null, message: string): RunEvent => ({
    id,
    event: 'capability_progress',
    data: { node, fraction, message, t_ms: 1 },
  });

  it('keeps only the newest progress of each step in the timeline, and reads it', () => {
    let events: RunEvent[] = [{ id: '1', event: 'node_started', data: { node: 'clip', call: 'video.from_image@1.0.0' } }];
    events = appendEvent(events, progress('2', 'clip', null, 'Loading the model'), 100);
    events = appendEvent(events, progress('3', 'voice', 0.5, 'Speaking'), 100);
    events = appendEvent(events, progress('4', 'clip', 0.25, 'Generating: step 5 of 20'), 100);
    expect(events.map((e) => e.id)).toEqual(['1', '3', '4']);
    expect(latestProgress(events)).toEqual(new Map([
      ['voice', { fraction: 0.5, message: 'Speaking' }],
      ['clip', { fraction: 0.25, message: 'Generating: step 5 of 20' }],
    ]));
    expect(describeEvent(events[2]!)).toMatchObject({ text: 'Progress of clip', detail: 'Generating: step 5 of 20 (25%)', node: 'clip' });
    expect(describeEvent(progress('5', 'clip', null, 'Saving')).detail).toBe('Saving');
    expect(appendEvent(events, { id: '6', event: 'node_succeeded', data: { node: 'clip' } }, 3).map((e) => e.id)).toEqual(['3', '4', '6']);
  });
});
