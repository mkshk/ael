// Registers the invoke handlers. Each request is checked before its handler runs:
// 1. the sender must be the main frame of a page on the app's own origin;
// 2. the arguments must match the channel's schema exactly.
// The handler's answer is validated against the contract as well.
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { InvokeChannel } from '../shared/channels';
import { invokeContract, type InvokeArgs, type InvokeResult } from '../shared/ipc';
import type { RotatingLog } from './log';
import { originOf } from './protocol';

/** What handlers may use of the sending WebContents. */
export interface SenderLike {
  readonly id: number;
  send(channel: string, ...args: unknown[]): void;
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
}

/** Passed to every handler, before the channel's own arguments. */
export interface InvokeContext {
  sender: SenderLike;
}

export type InvokeHandlers = {
  [C in InvokeChannel]: (context: InvokeContext, ...args: InvokeArgs<C>) => InvokeResult<C> | Promise<InvokeResult<C>>;
};

/** What the sender check needs from Electron's WebFrameMain. */
export interface FrameLike {
  url: string;
  parent: unknown;
}

export type SenderCheck = (frame: FrameLike | null | undefined) => boolean;

export function trustedSender(appOrigins: ReadonlySet<string>): SenderCheck {
  return (frame) => !!frame && frame.parent === null && appOrigins.has(originOf(frame.url) ?? '');
}

/** Thrown to the renderer. Its message names the channel and nothing else. */
export class IpcRefused extends Error {
  override name = 'IpcRefused';
}

type EventLike = { senderFrame: FrameLike | null | undefined; sender: SenderLike };

export function wrapInvokeHandler<C extends InvokeChannel>(
  channel: C,
  handler: InvokeHandlers[C],
  isTrusted: SenderCheck,
  log: RotatingLog,
  isOpen: () => boolean = () => true,
): (event: EventLike, ...args: unknown[]) => Promise<InvokeResult<C>> {
  const contract = invokeContract[channel];
  return async (event, ...raw) => {
    if (!isOpen()) throw new IpcRefused(`${channel}: AEL is closing`);
    if (!isTrusted(event.senderFrame)) {
      log.warn('ipc', `refused ${channel}: the sender is not the app's own page`);
      throw new IpcRefused(`${channel}: refused`);
    }
    const parsed = contract.args.safeParse(raw);
    if (!parsed.success) {
      log.warn('ipc', `refused ${channel}: invalid arguments`);
      throw new IpcRefused(`${channel}: invalid arguments`);
    }
    const call = handler as (context: InvokeContext, ...args: unknown[]) => unknown;
    const result = await call({ sender: event.sender }, ...(parsed.data as unknown[]));
    return contract.result.parse(result) as InvokeResult<C>;
  };
}

export function registerInvokeHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  handlers: InvokeHandlers,
  isTrusted: SenderCheck,
  log: RotatingLog,
  /** False once AEL is closing after Reset: no handler may write files again. */
  isOpen?: () => boolean,
): void {
  for (const channel of Object.keys(invokeContract) as InvokeChannel[]) {
    const wrapped = wrapInvokeHandler(channel, handlers[channel], isTrusted, log, isOpen);
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) =>
      wrapped({ senderFrame: event.senderFrame, sender: event.sender }, ...args),
    );
  }
}
