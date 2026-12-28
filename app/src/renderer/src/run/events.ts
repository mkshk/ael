// Run events (engine/docs/EVENTS.md) as one line of text each, for the timeline.
// Pure, so unit tests run in Node.
import type { RunEvent } from '../../../shared/views';
import { t, tDynamic } from '../i18n';

export type EventTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface DescribedEvent {
  text: string;
  tone: EventTone;
  /** The node the event is about, if any. */
  node?: string;
  /** Milliseconds since the execution started. */
  tMs?: number;
  execution?: number;
  detail?: string;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

const TONES: Record<string, EventTone> = {
  node_succeeded: 'success',
  node_failed: 'danger',
  node_retry: 'warning',
  approval_requested: 'warning',
  approval_pending: 'warning',
  approval_granted: 'success',
  approval_not_needed: 'info',
  approval_denied: 'danger',
  question_pending: 'warning',
  question_answered: 'success',
  question_declined: 'warning',
  run_paused: 'warning',
  message_delivered: 'info',
};

export function describeEvent(event: RunEvent): DescribedEvent {
  const d = event.data;
  const node = str(d.node);
  const vars = { node: node ?? '?', event: event.event };
  let text: string;
  let tone: EventTone = TONES[event.event] ?? 'neutral';
  let detail: string | undefined;
  switch (event.event) {
    case 'run_started':
      text = t('ev.run_started', { mode: tDynamic(`mode.${str(d.mode) ?? 'run'}`, str(d.mode) ?? 'run').toLowerCase() });
      tone = 'info';
      break;
    case 'run_finished': {
      const status = str(d.status) ?? 'unknown';
      text = t('ev.run_finished', { status: tDynamic(`status.${status}`, status).toLowerCase() });
      tone = status === 'succeeded' ? 'success' : status === 'waiting' ? 'warning' : status === 'failed' ? 'danger' : 'neutral';
      const error = d.error as { message?: unknown } | null | undefined;
      if (status === 'failed' && error && typeof error.message === 'string') detail = error.message;
      break;
    }
    case 'node_started':
      text = t('ev.node_started', vars);
      detail = str(d.call);
      break;
    case 'node_failed': {
      text = t('ev.node_failed', vars);
      const error = d.error as { message?: unknown } | null | undefined;
      if (error && typeof error.message === 'string') detail = error.message;
      break;
    }
    case 'capability_log':
      text = t('ev.capability_log', vars);
      detail = str(d.message);
      break;
    case 'capability_progress': {
      text = t('ev.capability_progress', vars);
      const fraction = typeof d.fraction === 'number' ? ` (${Math.round(d.fraction * 100)}%)` : '';
      detail = `${str(d.message) ?? ''}${fraction}`;
      break;
    }
    default:
      if (event.event.startsWith('agent_')) text = t('ev.agent', vars);
      else text = tDynamic(`ev.${event.event}`, t('ev.other', vars), vars);
  }
  const out: DescribedEvent = { text, tone };
  if (node !== undefined) out.node = node;
  if (typeof d.t_ms === 'number') out.tMs = d.t_ms;
  if (typeof d.execution === 'number') out.execution = d.execution;
  if (detail !== undefined) out.detail = detail;
  return out;
}

export interface StepProgress {
  /** 0 to 1, or null while the capability cannot tell. */
  fraction: number | null;
  message: string;
}

/** The last `capability_progress` of each node (a long media job reports a few times a second). */
export function latestProgress(events: readonly RunEvent[]): Map<string, StepProgress> {
  const out = new Map<string, StepProgress>();
  for (const event of events) {
    if (event.event !== 'capability_progress') continue;
    const node = str(event.data.node);
    if (node === undefined) continue;
    const fraction = typeof event.data.fraction === 'number' ? Math.min(1, Math.max(0, event.data.fraction)) : null;
    out.set(node, { fraction, message: str(event.data.message) ?? '' });
  }
  return out;
}

/** Adds an event to the timeline's list, keeping only the newest progress event of each node. */
export function appendEvent(events: readonly RunEvent[], event: RunEvent, max: number): RunEvent[] {
  let next = events.length >= max ? events.slice(events.length - max + 1) : events.slice();
  if (event.event === 'capability_progress') {
    const node = event.data.node;
    next = next.filter((e) => e.event !== 'capability_progress' || e.data.node !== node);
  }
  next.push(event);
  return next;
}
