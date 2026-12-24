// Follows the engine's GET /v1/browser/jobs (docs/decisions/0011): one `job` event per browser.fetch
// call. The stream itself is ../engine/jobs.ts, shared with computer use.
import type { EngineClient } from '../engine/client';
import { EngineJobStream, type JobStreamOptions } from '../engine/jobs';
import type { RotatingLog } from '../log';
import { RenderJobSchema, type RenderJob } from './gate';

export type { JobStreamOptions } from '../engine/jobs';

export class JobStream extends EngineJobStream<RenderJob> {
  constructor(
    client: Pick<EngineClient, 'stream'>,
    onJob: (job: RenderJob) => void,
    log: Pick<RotatingLog, 'info' | 'warn'>,
    options: JobStreamOptions = {},
  ) {
    super(
      {
        path: '/v1/browser/jobs',
        schema: RenderJobSchema,
        area: 'browser',
        connected: 'rendering pages for the engine',
        refused: 'the engine refused the page renderer; browser.fetch will not render in the app',
        malformed: 'the engine sent a page job the app does not understand; skipped',
      },
      client,
      onJob,
      log,
      options,
    );
  }
}
