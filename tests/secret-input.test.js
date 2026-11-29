'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('stream');
const { resolveSecret, SecretInputError } = require('../scripts/secret-input');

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
