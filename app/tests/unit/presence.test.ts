import { describe, expect, it } from 'vitest';
import { isActivation, PresenceGate, PresenceGrant } from '../../src/main/presence';

const click = { type: 'mouseUp', button: 'left' };

describe('isActivation', () => {
  it('counts the input that activates a button, once per press', () => {
    expect(isActivation(click)).toBe(true);
    expect(isActivation({ type: 'mouseDown', button: 'left' })).toBe(false);
    expect(isActivation({ type: 'mouseUp', button: 'right' })).toBe(false);
    expect(isActivation({ type: 'rawKeyDown', key: 'Enter' })).toBe(true);
    expect(isActivation({ type: 'keyDown', key: 'Enter' })).toBe(true);
    expect(isActivation({ type: 'keyUp', key: 'Enter' })).toBe(false);
    expect(isActivation({ type: 'keyUp', key: ' ' })).toBe(true);
    expect(isActivation({ type: 'rawKeyDown', key: ' ' })).toBe(false);
    expect(isActivation({ type: 'char', key: 'Enter' })).toBe(false);
    expect(isActivation({ type: 'mouseMove' })).toBe(false);
    expect(isActivation({ type: 'rawKeyDown', key: 'a' })).toBe(false);
  });

  it('ignores key repeat', () => {
    expect(isActivation({ type: 'rawKeyDown', key: 'Enter', isAutoRepeat: true })).toBe(false);
  });
});

describe('PresenceGate', () => {
  const at = (start = 1_000) => {
    let now = start;
    return { now: () => now, advance: (ms: number) => (now += ms) };
  };

  it('grants once per activation, within the window', () => {
    const clock = at();
    const gate = new PresenceGate({ now: clock.now, windowMs: 1_500 });
    expect(gate.consume(1)).toBeNull();
    gate.noteInput(1, click);
    clock.advance(100);
    const grant = gate.consume(1);
    expect(grant).toBeInstanceOf(PresenceGrant);
    expect(grant).toMatchObject({ senderId: 1, inputAt: 1_000 });
    expect(gate.consume(1)).toBeNull();
  });

  it('refuses an activation older than the window', () => {
    const clock = at();
    const gate = new PresenceGate({ now: clock.now, windowMs: 1_500 });
    gate.noteInput(1, click);
    clock.advance(1_501);
    expect(gate.consume(1)).toBeNull();
  });

  it('keeps windows apart: input in one window does not authorize another', () => {
    const gate = new PresenceGate();
    gate.noteInput(1, click);
    expect(gate.consume(2)).toBeNull();
    expect(gate.consume(1)).not.toBeNull();
  });

  it('ignores input that is not an activation', () => {
    const gate = new PresenceGate();
    gate.noteInput(1, { type: 'mouseMove' });
    gate.noteInput(1, { type: 'mouseDown', button: 'left' });
    gate.noteInput(1, { type: 'rawKeyDown', key: 'Enter', isAutoRepeat: true });
    expect(gate.consume(1)).toBeNull();
  });

  it('forgets a closed window', () => {
    const gate = new PresenceGate();
    gate.noteInput(1, click);
    gate.forget(1);
    expect(gate.consume(1)).toBeNull();
  });

  it('is the only way to make a grant', () => {
    expect(() => new PresenceGrant(1, 0)).toThrow('only PresenceGate issues presence grants');
  });
});
