'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('stream');
const { resolveSecret, SecretInputError, promptHidden } = require('../scripts/secret-input');

const pipe = (text) => { const s = new PassThrough(); s.end(text); return s; };
const base = { envName: 'X_SECRET', promptText: 'p: ', missingHelp: 'set X_SECRET' };

test('environment variable wins over stdin', async () => {
  const r = await resolveSecret({ ...base, env: { X_SECRET: 'from-env' }, useStdin: true, input: pipe('from-stdin\n') });
  assert.deepStrictEqual(r, { value: 'from-env', source: 'env' });
});

test('stdin keeps inner and outer spaces, removes only the line ending', async () => {
  const r = await resolveSecret({ ...base, env: {}, useStdin: true, input: pipe('  a b  \r\n') });
  assert.deepStrictEqual(r, { value: '  a b  ', source: 'stdin' });
});

test('no env, no flag, no TTY: fails fast', async () => {
  await assert.rejects(resolveSecret({ ...base, env: {}, useStdin: false, input: pipe('x\n') }),
    (e) => e instanceof SecretInputError && e.message === 'set X_SECRET');
});

function fakeTty() {
  const s = new PassThrough();
  s.isTTY = true;
  s.rawModes = [];
  s.setRawMode = (on) => { s.rawModes.push(on); return s; };
  return s;
}
const sink = () => { const o = new PassThrough(); o.text = ''; o.on('data', d => { o.text += d; }); return o; };

test('hidden prompt: not echoed, spaces kept, backspace handled, raw mode restored', async () => {
  const input = fakeTty();
  const output = sink();
  const p = promptHidden('Password: ', { input, output });
  input.write(' p w\u007fw \r');
  assert.strictEqual(await p, ' p w ');
  assert.deepStrictEqual(input.rawModes, [true, false]);
  assert.strictEqual(output.text, 'Password: \n');
});

test('hidden prompt: Ctrl+C cancels', async () => {
  const input = fakeTty();
  const p = promptHidden('Password: ', { input, output: sink() });
  input.write('\u0003');
  await assert.rejects(p, SecretInputError);
  assert.deepStrictEqual(input.rawModes, [true, false]);
});
