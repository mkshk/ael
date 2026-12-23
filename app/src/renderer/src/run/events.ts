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
  approval_denied: 'danger',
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
