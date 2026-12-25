import { describe, expect, it } from 'vitest';
import { coerceInput, inputKind, inputKindOfText } from '../../src/shared/inputs';

const value = (text: string, kind: Parameters<typeof coerceInput>[1], optional = false) => {
  const result = coerceInput(text, kind, optional);
  if (!result.ok) throw new Error(`not a value: ${result.message}`);
  return result.value;
};
const message = (text: string, kind: Parameters<typeof coerceInput>[1]) => {
  const result = coerceInput(text, kind, false);
  return result.ok ? null : result.message;
};

describe('run form inputs', () => {
  it('picks a control for each declared type', () => {
    expect(inputKind('String')).toEqual({ kind: 'text', optional: false });
    expect(inputKind('Path')).toEqual({ kind: 'path', optional: false });
    expect(inputKind('Int')).toEqual({ kind: 'int', optional: false });
    expect(inputKind('Float')).toEqual({ kind: 'float', optional: false });
    expect(inputKind('Bool')).toEqual({ kind: 'bool', optional: false });
    expect(inputKind('Duration')).toEqual({ kind: 'duration', optional: false });
    expect(inputKind('Any')).toEqual({ kind: 'any', optional: false });
    expect(inputKind({ optional: 'Int' })).toEqual({ kind: 'int', optional: true });
    expect(inputKind({ list: 'String' })).toEqual({ kind: 'json', optional: false });
    expect(inputKind({ optional: { map: 'Int' } })).toEqual({ kind: 'json', optional: true });
    expect(inputKind('Invoice')).toEqual({ kind: 'json', optional: false });
  });

  it('reads text as the engine command line does', () => {
    expect(value(' a b ', 'text')).toBe(' a b ');
    expect(value('in/acme.txt', 'path')).toBe('in/acme.txt');
    expect(value('42', 'int')).toBe(42);
    expect(value('-7', 'int')).toBe(-7);
    expect(value('1000', 'float')).toBe(1000);
    expect(value('2.5e3', 'float')).toBe(2500);
    expect(value('.5', 'float')).toBe(0.5);
    expect(value('Yes', 'bool')).toBe(true);
    expect(value('0', 'bool')).toBe(false);
    expect(value('hello', 'any')).toBe('hello');
    expect(value('["a", 1]', 'any')).toEqual(['a', 1]);
    expect(value('{"k": null}', 'json')).toEqual({ k: null });
    expect(value('3', 'json')).toBe(3);
  });

  it('takes durations in milliseconds or with a unit', () => {
    expect(value('1500', 'duration')).toBe(1500);
    expect(value('30s', 'duration')).toBe(30_000);
    expect(value('5m', 'duration')).toBe(300_000);
    expect(value('1.5h', 'duration')).toBe(5_400_000);
    expect(value('2d', 'duration')).toBe(172_800_000);
    expect(value('250ms', 'duration')).toBe(250);
  });

  it('leaves an empty field out, so the default (or a dry-run sample) applies', () => {
    expect(coerceInput('', 'int', false)).toEqual({ ok: true, value: undefined });
    expect(coerceInput('   ', 'text', false)).toEqual({ ok: true, value: undefined });
  });

  it('gives null only to an optional input', () => {
    expect(value('null', 'int', true)).toBeNull();
    expect(value('null', 'text', false)).toBe('null');
    expect(message('null', 'int')).toBe('Enter a whole number.');
  });

  it('says what to type instead', () => {
    expect(message('4.2', 'int')).toBe('Enter a whole number.');
    expect(message('soon', 'duration')).toBe('Enter milliseconds, or a duration such as 30s, 5m or 2h.');
    expect(message('1,000', 'float')).toBe('Enter a number.');
    expect(message('maybe', 'bool')).toBe('Choose true or false.');
    expect(message('[1,', 'json')).toBe('Enter JSON, such as ["a", "b"] or {"key": 1}.');
    expect(message('{oops', 'any')).toBe('Enter JSON, such as ["a", "b"] or {"key": 1}.');
  });

  it('reads a type printed as AEL, as pack reports give it', () => {
    expect(inputKindOfText('String')).toEqual({ kind: 'text', optional: false });
    expect(inputKindOfText('String?')).toEqual({ kind: 'text', optional: true });
    expect(inputKindOfText('Int')).toEqual({ kind: 'int', optional: false });
    expect(inputKindOfText(' Path ')).toEqual({ kind: 'path', optional: false });
    expect(inputKindOfText('Bool?')).toEqual({ kind: 'bool', optional: true });
    expect(inputKindOfText('List<String>')).toEqual({ kind: 'json', optional: false });
    expect(inputKindOfText('Map<String, Int>?')).toEqual({ kind: 'json', optional: true });
  });
});
