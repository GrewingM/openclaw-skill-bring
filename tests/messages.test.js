'use strict';
// The entry point's error messages moved to scripts/lib/messages.js: same text as before.
const test = require('node:test');
const assert = require('node:assert');
const messages = require('../scripts/lib/messages');

test('messages keep their exact wording', () => {
  assert.strictEqual(messages.notConfigured('BRING_EMAIL', 'BRING_PASSWORD'),
    'Error: Not configured. Set BRING_EMAIL/BRING_PASSWORD, or run configure yourself in a terminal: '
    + 'node bring-cli.js configure you@example.com');
  assert.strictEqual(messages.invalidEmail('BRING_EMAIL'),
    'Error: the Bring email (BRING_EMAIL or config.json) is not a valid email address.');
  assert.strictEqual(messages.requestFailed('add'),
    'Error: the Bring request for "add" failed (unknown list, network error, or the session expired: try renew).');
});
