// Registers the invoke handlers. Each request is checked before its handler runs:
// 1. the sender must be the main frame of a page on the app's own origin;
// 2. the arguments must match the channel's schema exactly.
// The handler's answer is validated against the contract as well.
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { InvokeChannel } from '../shared/channels';
import { invokeContract, type InvokeArgs, type InvokeResult } from '../shared/ipc';
import type { RotatingLog } from './log';
import { originOf } from './protocol';

export type InvokeHandlers = {
  [C in InvokeChannel]: (...args: InvokeArgs<C>) => InvokeResult<C> | Promise<InvokeResult<C>>;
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

type EventLike = { senderFrame: FrameLike | null | undefined };

export function wrapInvokeHandler<C extends InvokeChannel>(
  channel: C,
  handler: InvokeHandlers[C],
  isTrusted: SenderCheck,
  log: RotatingLog,
): (event: EventLike, ...args: unknown[]) => Promise<InvokeResult<C>> {
  const contract = invokeContract[channel];
  return async (event, ...raw) => {
    if (!isTrusted(event.senderFrame)) {
      log.warn('ipc', `refused ${channel}: the sender is not the app's own page`);
      throw new IpcRefused(`${channel}: refused`);
    }
    const parsed = contract.args.safeParse(raw);
    if (!parsed.success) {
      log.warn('ipc', `refused ${channel}: invalid arguments`);
      throw new IpcRefused(`${channel}: invalid arguments`);
    }
    const call = handler as (...args: unknown[]) => unknown;
    const result = await call(...(parsed.data as unknown[]));
    return contract.result.parse(result) as InvokeResult<C>;
  };
}

export function registerInvokeHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  handlers: InvokeHandlers,
  isTrusted: SenderCheck,
  log: RotatingLog,
): void {
  for (const channel of Object.keys(invokeContract) as InvokeChannel[]) {
    const wrapped = wrapInvokeHandler(channel, handlers[channel], isTrusted, log);
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => wrapped(event, ...args));
  }
}
