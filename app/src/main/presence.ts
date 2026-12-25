// User presence for approvals and policy changes (plan section 4; docs/decisions/0004).
//
// The engine accepts a decision only with the presence token, which only the main process
// holds. The main process attaches it only when the request follows, within a short
// window, a real activation in the app's window: a left mouse button release, Enter
// pressed, or Space released. Electron reports those through the WebContents
// 'input-event', which sees only input that reached the window from the operating system
// (or from DevTools automation in tests). Script in the page cannot produce it:
// `element.click()` or `dispatchEvent()` never reach the browser process.
//
// Each activation authorizes at most one decision, so one click cannot approve two requests.
// Key repeat does not count, so holding Enter down approves nothing beyond the first press.

/** Proof that a decision follows a real activation. Only PresenceGate creates them. */
export class PresenceGrant {
  /** @internal */
  constructor(
    readonly senderId: number,
    readonly inputAt: number,
  ) {
    if (!issuing) throw new Error('only PresenceGate issues presence grants');
  }
}

let issuing = false;

/** The sender id of grants for the app's own native menus (no WebContents has a negative id). */
export const NATIVE_MENU = -1;

/** What the gate reads from Electron's Input event. */
export interface InputLike {
  type: string;
  button?: string;
  key?: string;
  isAutoRepeat?: boolean;
}

/** The input that activates a focused button in Chromium, one event per press. */
export function isActivation(input: InputLike): boolean {
  if (input.isAutoRepeat) return false;
  if (input.type === 'mouseUp') return input.button === 'left';
  const enter = input.key === 'Enter';
  const space = input.key === ' ' || input.key === 'Spacebar';
  // Real key presses arrive as rawKeyDown; DevTools-dispatched ones (tests) as keyDown.
  if (input.type === 'rawKeyDown' || input.type === 'keyDown') return enter;
  if (input.type === 'keyUp') return space;
  return false;
}

export interface PresenceGateOptions {
  /** How long after the activation a decision may arrive. */
  windowMs?: number;
  now?: () => number;
}

export class PresenceGate {
  private readonly windowMs: number;
  private readonly now: () => number;
  /** The latest unused activation per WebContents id. */
  private readonly last = new Map<number, number>();
  /** Computer use is acting (main/computer/service.ts): input does not count until a moment after. */
  private holds = 0;
  private heldUntil = 0;

  constructor(options: PresenceGateOptions = {}) {
    this.windowMs = options.windowMs ?? 1_500;
    this.now = options.now ?? (() => Date.now());
  }

  /** Call for every 'input-event' of a window that may show approvals. */
  noteInput(senderId: number, input: InputLike): void {
    if (this.holds > 0 || this.now() < this.heldUntil) return;
    if (isActivation(input)) this.last.set(senderId, this.now());
  }

  /**
   * Computer use is about to inject input: until the returned function is called, and for the window
   * after, no input counts as an activation. An injected click must never approve anything, even if it
   * lands in the app (the helper refuses AEL's own windows too).
   */
  hold(): () => void {
    this.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      this.heldUntil = Math.max(this.heldUntil, this.now() + this.windowMs);
    };
  }

  /**
   * A grant if the sender's latest activation is recent and unused; it is used up either way
   * when a grant is issued. Null otherwise.
   */
  consume(senderId: number): PresenceGrant | null {
    const at = this.last.get(senderId);
    if (at === undefined) return null;
    const age = this.now() - at;
    if (age < 0 || age > this.windowMs) return null;
    this.last.delete(senderId);
    issuing = true;
    try {
      return new PresenceGrant(senderId, at);
    } finally {
      issuing = false;
    }
  }

  /**
   * A grant for a click on one of the app's own native menus (the tray's "Pause automations"). Electron
   * runs a MenuItem's click handler only for a real click, or when the main process's own code calls it,
   * never for anything a page does. Refused while computer use is acting, as other input is.
   */
  nativeMenuClick(): PresenceGrant | null {
    if (this.holds > 0 || this.now() < this.heldUntil) return null;
    issuing = true;
    try {
      return new PresenceGrant(NATIVE_MENU, this.now());
    } finally {
      issuing = false;
    }
  }

  /** The WebContents is gone. */
  forget(senderId: number): void {
    this.last.delete(senderId);
  }
}
