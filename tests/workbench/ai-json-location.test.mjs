import assert from 'node:assert/strict';
import test from 'node:test';
import { readCircuitInput } from '../../apps/workbench/dist/network-ai-json.mjs';

test('manual JSON pinpoints the offending character, including tokens absent from V8 offsets', () => {
  for (const [prefix, token, suffix] of [
    ['', 'x', ''],
    ['{"commands":[{"label":"x,]} \\"ok\\""},', ']', '}'],
    ['{"commands":[{"label":"x",', '}', ']}'],
    ['{"commands" ', '[', ']}'],
    ['{"commands": [null ', '0', ']}'],
    ['{"commands": [tr', 'X', 'e]}'],
    ['{"commands": ["\\', 'q', '"]}'],
    ['{"commands": ["\\u123', 'x', '"]}'],
    ['{"commands": [0.', ']', '}'],
    ['{"commands": [1.25e-', '+', '1]}'],
    ['{"commands": [-0', '1', ']}'],
    ['{"commands": []} ', '{', '}'],
    ['{"commands": [', '😀', ']}'],
    ['{"commands": [{"label": "阀😀"}', '', ''],
    ['[["\\u0000",true,false,null,-0.5e+02],{}', '', ''],
  ]) {
    const result = readCircuitInput(prefix + token + suffix);
    assert.equal(result.ok, false, prefix);
    assert.deepEqual(
      result.location,
      {
        line: 1,
        column: [...prefix].length + 1,
        start: prefix.length,
        end: prefix.length + token.length,
      },
      prefix,
    );
  }
});

test('CRLF, tabs, non-BMP text, an unfinished line and deep malformed input retain useful positions', () => {
  for (const newline of ['\n', '\r', '\r\n']) {
    const prefix = '{' + newline + '\t"阀😀": ';
    assert.deepEqual(readCircuitInput(prefix + '?}').location, {
      line: 2,
      column: 8,
      start: prefix.length,
      end: prefix.length + 1,
    });
    const end = prefix + '[' + newline;
    assert.deepEqual(readCircuitInput(end).location, { line: 3, column: 1, start: end.length, end: end.length });
  }
  const deep = '['.repeat(50000);
  assert.equal(readCircuitInput(deep + '@').location.start, deep.length);
});

test('the input boundary preserves the size limit and accepts only a commands array wrapper', () => {
  const example = '{"commands":[{"label":"a\\nb"}]}';
  assert.deepEqual(readCircuitInput(example.padEnd(1048576)), { ok: true, commands: [{ label: 'a\nb' }] });
  assert.match(readCircuitInput(example.padEnd(1048577)).message, /1 MB/);
  for (const bad of ['null', '[]', '1', '""', 'false']) assert.match(readCircuitInput(bad).message, /根节点/);
  for (const bad of ['{}', '{"commands":null}', '{"commands":true}'])
    assert.match(readCircuitInput(bad).message, /\/commands/);
  assert.match(readCircuitInput('{"commands":[],"a~/b":2}').message, /\/a~0~1b/);
  assert.match(readCircuitInput('{"commands":[],"__proto__":{}}').message, /\/__proto__/);
});
