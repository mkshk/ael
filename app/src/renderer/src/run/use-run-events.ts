// Follows one run's events through the main process (window.ael.runs.watch). Keeps them in
// order for the timeline, and refreshes the run's data as they arrive.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { RunEvent, RunStreamMessage } from '../../../shared/views';
import { keys } from '../lib/api';
import { useEngineReady } from '../lib/engine';
import { appendEvent } from './events';

export type StreamState = 'connecting' | 'live' | 'reconnecting' | 'ended';

/** Most events kept for one run's timeline; older ones are dropped from the view only. */
const MAX_EVENTS = 5_000;

/**
 * `epoch`: a new value watches again from the first event (a run resumed after its stream
 * ended, for example after an approval).
 */
export function useRunEvents(runId: string, epoch = 0): { events: RunEvent[]; state: StreamState } {
  const ready = useEngineReady();
  const client = useQueryClient();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [state, setState] = useState<StreamState>('connecting');
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    // Keep showing what arrived while the engine restarts; the stream resumes after it.
    if (!ready) return;
    let watchId: string | null = null;
    let cancelled = false;
    const early: RunStreamMessage[] = [];
    setEvents([]);
    setState('connecting');

    const refresh = (lists: boolean): void => {
      clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(() => {
        void client.invalidateQueries({ queryKey: keys.run(runId), exact: true });
        if (lists) {
          void client.invalidateQueries({ queryKey: keys.runs, exact: true });
          void client.invalidateQueries({ queryKey: keys.approvals });
        }
      }, 150);
    };

    const handle = (message: RunStreamMessage): void => {
      if (message.kind === 'event') {
        setState('live');
        setEvents((prev) => appendEvent(prev, message.event, MAX_EVENTS));
        const name = message.event.event;
        // Progress comes a few times a second and changes nothing the run's data shows.
        if (name !== 'capability_progress') refresh(name.startsWith('approval_') || name === 'run_finished' || name === 'run_started');
      } else if (message.kind === 'reconnecting') {
        setState('reconnecting');
      } else {
        setState('ended');
        refresh(true);
      }
    };

    const off = window.ael.runs.onStream((message) => {
      if (watchId === null) early.push(message); // arrived before watch() answered
      else if (message.watchId === watchId) handle(message);
    });
    void window.ael.runs.watch(runId).then((result) => {
      if (!result.ok) {
        setState('ended');
        return;
      }
      if (cancelled) {
        void window.ael.runs.unwatch(result.value.watchId);
        return;
      }
      watchId = result.value.watchId;
      for (const message of early.splice(0)) if (message.watchId === watchId) handle(message);
    });
    return () => {
      cancelled = true;
      off();
      clearTimeout(refreshTimer.current);
      if (watchId !== null) void window.ael.runs.unwatch(watchId);
    };
  }, [runId, ready, client, epoch]);

  return { events, state };
}
