import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgsSyntaxError, parseArgs, repeatedFlag } from './args.mjs';

test('reads positionals, bare flags, `--key value` and `--key=value`', () => {
  assert.deepEqual(parseArgs(['dir', '--check', '--name', 'bindings', '--out=a=b', 'tail']), {
    _: ['dir', 'tail'],
    check: true,
    name: 'bindings',
    out: 'a=b',
  });
});

test('a flag followed by another flag is a bare flag, not its value', () => {
  assert.deepEqual(parseArgs(['--json', '--all']), { _: [], json: true, all: true });
});

test('options are enumerable own properties and positionals remain mutable', () => {
  const args = parseArgs(['first', '--constructor=old', '--toString=new', '--constructor', 'last']);
  args._.push('second');
  assert.deepEqual(args, { _: ['first', 'second'], constructor: 'last', toString: 'new' });
  assert.deepEqual(Object.keys(args), ['_', 'constructor', 'toString']);
  assert.equal(repeatedFlag(args), 'constructor');
});

test('the first repeated option is retained and each option keeps its last value', () => {
  const args = parseArgs(['--name=one', '--out', 'x', '--out=y', '--name', 'two', '--more', '--out=z']);
  assert.deepEqual(args, { _: [], name: 'two', out: 'z', more: true });
  assert.equal(repeatedFlag(args), 'out');
  assert.equal(repeatedFlag(parseArgs(['--name=one'])), null);
});

test('reserved names are rejected in every flag form', () => {
  for (const key of ['_', '__proto__']) {
    const flag = `--${key}`;
    for (const argv of [[flag], [flag, 'value'], [`${flag}=value`]]) {
      assert.throws(() => parseArgs(['operand', ...argv]), { constructor: ArgsSyntaxError, message: `reserved flag ${flag}` });
    }
  }
  assert.deepEqual(parseArgs(['__proto__', '--name', '_']), { _: ['__proto__'], name: '_' });
});
