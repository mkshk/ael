import { describe, expect, it } from 'vitest';
import { printExpr, printType } from '../../src/shared/expr';

describe('printExpr', () => {
  it('prints references, fields, literals and calls as AEL source', () => {
    expect(printExpr({ get: { ref: 'input' }, field: 'invoice' })).toBe('input.invoice');
    expect(printExpr({ lit: 200 })).toBe('200');
    expect(printExpr({ lit: 'USD' })).toBe('"USD"');
    expect(printExpr({ lit: null })).toBe('none');
    expect(printExpr({ lit: false })).toBe('false');
    expect(printExpr({ schema: 'Invoice' })).toBe('Invoice');
    expect(printExpr({ call: 'basename', args: [{ get: { ref: 'input' }, field: 'invoice' }] })).toBe('basename(input.invoice)');
    expect(printExpr({ index: { ref: 'rows' }, at: { lit: 0 } })).toBe('rows[0]');
    expect(printExpr({ failed: 'flagged' })).toBe('failed(flagged)');
    expect(printExpr({ list: [{ lit: 1 }, { lit: 2 }] })).toBe('[1, 2]');
    expect(printExpr({ map: { a: { lit: 1 } } })).toBe('{"a": 1}');
  });

  it('keeps operator precedence, with parentheses only where needed', () => {
    const cond = {
      op: 'and',
      args: [
        { op: '>', args: [{ get: { ref: 'data' }, field: 'total' }, { get: { ref: 'input' }, field: 'threshold' }] },
        { op: '==', args: [{ get: { ref: 'data' }, field: 'currency' }, { lit: 'USD' }] },
      ],
    };
    expect(printExpr(cond)).toBe('data.total > input.threshold and data.currency == "USD"');
    expect(printExpr({ op: '*', args: [{ op: '+', args: [{ lit: 1 }, { lit: 2 }] }, { lit: 3 }] })).toBe('(1 + 2) * 3');
    expect(printExpr({ op: '-', args: [{ lit: 1 }, { op: '-', args: [{ lit: 2 }, { lit: 3 }] }] })).toBe('1 - (2 - 3)');
    expect(printExpr({ op: 'not', args: [{ op: 'or', args: [{ ref: 'a' }, { ref: 'b' }] }] })).toBe('not (a or b)');
    expect(printExpr({ op: 'neg', args: [{ ref: 'x' }] })).toBe('-x');
  });

  it('prints string interpolation with its parts', () => {
    const e = { concat: [{ lit: 'out/reviewed/' }, { get: { ref: 'data' }, field: 'vendor' }, { lit: '-' }, { call: 'basename', args: [{ ref: 'f' }] }] };
    expect(printExpr(e)).toBe('"out/reviewed/{data.vendor}-{basename(f)}"');
  });

  it('falls back to JSON for shapes it does not know, and caps the length', () => {
    expect(printExpr({ weird: [1] })).toBe('{"weird":[1]}');
    expect(printExpr('raw')).toBe('"raw"');
    const long = printExpr({ lit: 'x'.repeat(1000) });
    expect(long.length).toBe(400);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('printType', () => {
  it('prints IR types as AEL writes them', () => {
    expect(printType('Path')).toBe('Path');
    expect(printType({ list: 'String' })).toBe('List<String>');
    expect(printType({ optional: { record: 'Document' } })).toBe('Document?');
    expect(printType({ map: ['String', { list: 'Int' }] })).toBe('Map<String, List<Int>>');
    expect(printType({ fields: { a: 'Int', b: 'String' } })).toBe('{a: Int, b: String}');
    expect(printType(null)).toBe('Any');
  });
});
