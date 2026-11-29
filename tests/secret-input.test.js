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

// Writes each chunk as its own 'data' event, the way a terminal can split a key sequence.
async function typeChunks(input, chunks) {
  for (const c of chunks) {
    input.write(c);
    await new Promise(r => setImmediate(r));
  }
}

test('hidden prompt: arrow keys split across chunks are ignored (CSI and SS3)', async () => {
  for (const chunks of [['ab\u001b', '[Dcd\r'], ['ab\u001b[', 'Dcd\r'], ['ab\u001bO', 'Acd\r'], ['ab\u001b[1;5', 'Ccd\r']]) {
    const input = fakeTty();
    const p = promptHidden('Secret: ', { input, output: sink() });
    await typeChunks(input, chunks);
    assert.strictEqual(await p, 'abcd', JSON.stringify(chunks));
  }
});

test('hidden prompt: bracketed paste keeps the content and drops the markers', async () => {
  const cases = [
    ['\u001b[200~ pa ss \u001b[201~\r'],                          // one chunk
    ['\u001b[20', '0~ pa', ' ss \u001b', '[201', '~\r'],           // split everywhere
    ['x\u001b[200~ pa ss \n\u001b[201~y\r']                       // copied newline inside the paste
  ];
  const expected = [' pa ss ', ' pa ss ', 'x pa ss y'];
  for (let i = 0; i < cases.length; i++) {
    const input = fakeTty();
    const p = promptHidden('Secret: ', { input, output: sink() });
    await typeChunks(input, cases[i]);
    assert.strictEqual(await p, expected[i], JSON.stringify(cases[i]));
  }
});

test('blank values from env, stdin or prompt count as missing', async () => {
  const missing = (e) => e instanceof SecretInputError && e.message === 'set X_SECRET';
  await assert.rejects(resolveSecret({ ...base, env: { X_SECRET: '   ' }, useStdin: false, input: pipe('') }), missing);
  await assert.rejects(resolveSecret({ ...base, env: {}, useStdin: true, input: pipe('  \n') }), missing);
  const input = fakeTty();
  const p = resolveSecret({ ...base, env: {}, useStdin: false, input, output: sink() });
  input.write('   \r');
  await assert.rejects(p, missing);
  // a blank env var falls through to the next source
  const r = await resolveSecret({ ...base, env: { X_SECRET: ' \t' }, useStdin: true, input: pipe(' pw \n') });
  assert.deepStrictEqual(r, { value: ' pw ', source: 'stdin' });
});
