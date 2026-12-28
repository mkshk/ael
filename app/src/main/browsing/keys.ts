// Keys for browser.press, as the Chrome DevTools Protocol's Input.dispatchKeyEvent takes them (decision 0024).
// The engine checks the names (ael.browsing.key_list): named keys in lower case, or one character.

export interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  /** The character it types, if any. */
  text?: string;
}

const NAMED: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
};
for (let n = 1; n <= 12; n += 1) NAMED[`f${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };

/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

const MODIFIER_KEYS: Record<number, KeyDef> = {
  1: { key: 'Alt', code: 'AltLeft', keyCode: 18 },
  2: { key: 'Control', code: 'ControlLeft', keyCode: 17 },
  4: { key: 'Meta', code: 'MetaLeft', keyCode: 91 },
  8: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
};

/** The definition of one key that is not a modifier: a named key, or one character. Null when unknown. */
export function keyDef(name: string, shift = false): KeyDef | null {
  const named = NAMED[name.toLowerCase()];
  if (named) return named;
  if ([...name].length !== 1) return null;
  const upper = name.toUpperCase();
  if (/^[a-z]$/i.test(name)) {
    const ch = shift ? upper : name;
    return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: ch };
  }
  if (/^[0-9]$/.test(name)) return { key: name, code: `Digit${name}`, keyCode: 48 + Number(name), text: name };
  return { key: name, code: '', keyCode: 0, text: name };
}

export interface KeyPlan {
  modifiers: number;
  /** Modifier keys to hold, in order. */
  hold: KeyDef[];
  /** The keys pressed while they are held. */
  press: KeyDef[];
}

/** What to send for a combination such as ["Control", "a"]. Throws on an unknown key. */
export function planKeys(keys: readonly string[]): KeyPlan {
  let modifiers = 0;
  const hold: KeyDef[] = [];
  const press: KeyDef[] = [];
  for (const k of keys) {
    const bit = MODIFIER_BITS[k.toLowerCase()];
    if (bit !== undefined) {
      if (!(modifiers & bit)) hold.push(MODIFIER_KEYS[bit]!);
      modifiers |= bit;
    }
  }
  for (const k of keys) {
    if (MODIFIER_BITS[k.toLowerCase()] !== undefined) continue;
    const def = keyDef(k, (modifiers & 8) !== 0);
    if (!def) throw new Error(`unknown key ${JSON.stringify(k)}`);
    press.push(def);
  }
  if (press.length === 0 && hold.length > 0) press.push(hold.pop()!); // a modifier alone is pressed itself
  return { modifiers, hold, press };
}

/** The Input.dispatchKeyEvent calls for a plan: hold the modifiers, press each key, release in reverse. */
export function keyEvents(plan: KeyPlan): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let held = 0;
  for (const m of plan.hold) {
    held |= bitOf(m);
    events.push({ type: 'rawKeyDown', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: held });
  }
  for (const k of plan.press) {
    // Text goes with the key only without Ctrl, Alt or Meta: Control+a selects, it does not type "a".
    const types = k.text !== undefined && (plan.modifiers & 7) === 0;
    events.push({
      type: types ? 'keyDown' : 'rawKeyDown',
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      modifiers: plan.modifiers,
      ...(types ? { text: k.text, unmodifiedText: k.text } : {}),
    });
    events.push({ type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers: plan.modifiers });
  }
  for (const m of [...plan.hold].reverse()) {
    held &= ~bitOf(m);
    events.push({ type: 'keyUp', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: held });
  }
  return events;
}

function bitOf(def: KeyDef): number {
  return def.key === 'Alt' ? 1 : def.key === 'Control' ? 2 : def.key === 'Meta' ? 4 : 8;
}
