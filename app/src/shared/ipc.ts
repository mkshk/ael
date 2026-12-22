// The IPC contract between the renderer and the main process, as zod schemas.
//
// The renderer is treated as untrusted: the main process validates every request
// against these schemas (arguments and the sender's origin) before running anything,
// and validates its own answers too, so the contract cannot drift silently.
// No schema here carries an engine token, and none ever should.
import { z } from 'zod';
import { Invoke, type InvokeChannel } from './channels';

export const engineStates = ['stopped', 'starting', 'ready', 'restarting', 'failed', 'stopping'] as const;
export const EngineStateSchema = z.enum(engineStates);
export type EngineState = z.infer<typeof EngineStateSchema>;

export const EngineStatusSchema = z
  .object({
    state: EngineStateSchema,
    /** From the engine's ready line. */
    version: z.string().optional(),
    irVersion: z.string().optional(),
    pid: z.number().int().positive().optional(),
    /** Automatic restarts since the app started. */
    restarts: z.number().int().nonnegative(),
    /** Why the engine last stopped unexpectedly, in words a person can act on. */
    lastError: z.string().optional(),
    /** While restarting: when the next start attempt happens (milliseconds since the epoch). */
    retryAt: z.number().optional(),
  })
  .strict();
export type EngineStatus = z.infer<typeof EngineStatusSchema>;

export const AppInfoSchema = z
  .object({
    appVersion: z.string(),
    electronVersion: z.string(),
    chromeVersion: z.string(),
    platform: z.string(),
    arch: z.string(),
    packaged: z.boolean(),
    dataDir: z.string(),
    logsDir: z.string(),
  })
  .strict();
export type AppInfo = z.infer<typeof AppInfoSchema>;

const noArgs = z.tuple([]);

/** Every invoke channel: its argument tuple and its result. */
export const invokeContract = {
  [Invoke.appInfo]: { args: noArgs, result: AppInfoSchema },
  [Invoke.openLogs]: { args: noArgs, result: z.void() },
  [Invoke.engineStatus]: { args: noArgs, result: EngineStatusSchema },
  [Invoke.engineRestart]: { args: noArgs, result: EngineStatusSchema },
} as const satisfies Record<InvokeChannel, { args: z.ZodTuple; result: z.ZodType }>;

export type InvokeArgs<C extends InvokeChannel> = z.infer<(typeof invokeContract)[C]['args']>;
export type InvokeResult<C extends InvokeChannel> = z.infer<(typeof invokeContract)[C]['result']>;
