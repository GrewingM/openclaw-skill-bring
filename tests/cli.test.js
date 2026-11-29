'use strict';
// Checks that the Bring password never comes from argv, is never echoed, and is not written to
// config.json when it comes from BRING_PASSWORD. Uses a stub bring-shopping module: no network.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, '..', 'scripts', 'bring-cli.js');
const STUBS = path.join(__dirname, 'stubs');
const SENTINEL = ' SENTINEL pa$$ word ';  // leading/trailing spaces must survive
const EMAIL = 'user@example.com';

let home;
test.beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'bring-test-')); });

const configFile = () => path.join(home, '.openclaw', 'bring', 'config.json');
const readConfig = () => JSON.parse(fs.readFileSync(configFile(), 'utf8'));

function run(args, { env = {}, stdin = null } = {}) {
  const stubFile = path.join(home, 'stub.jsonl');
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home, NODE_PATH: STUBS, BRING_STUB_FILE: stubFile };
  delete childEnv.BRING_EMAIL;
  delete childEnv.BRING_PASSWORD;
  Object.assign(childEnv, env);
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: childEnv });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += d; });
    p.stderr.on('data', d => { stderr += d; });
    p.stdin.end(stdin === null ? undefined : stdin);
    p.on('close', (code) => {
      const logins = fs.existsSync(stubFile)
        ? fs.readFileSync(stubFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
      resolve({ code, stdout, stderr, logins });
    });
  });
}

function assertNotEchoed(r, secret = SENTINEL) {
  assert.ok(!r.stdout.includes(secret.trim()), 'password in stdout');
  assert.ok(!r.stderr.includes(secret.trim()), 'password in stderr');
}

test('legacy `configure <email> <password>` is refused, not echoed, nothing stored', async () => {
  const r = await run(['configure', EMAIL, SENTINEL]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /no longer accepted as an argument/);
  assertNotEchoed(r);
  assert.ok(!r.stderr.includes(EMAIL), 'email echoed');
  assert.ok(!fs.existsSync(configFile()));
  assert.strictEqual(r.logins.length, 0);
});

test('password-like flags are refused without echoing the value', async () => {
  const r = await run(['configure', EMAIL, `--password=${SENTINEL}`]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /--password is not supported/);
  assertNotEchoed(r);
});

test('no env, no --password-stdin, no terminal: fails fast with guidance', async () => {
  const r = await run(['configure', EMAIL]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /BRING_PASSWORD/);
  assert.ok(!fs.existsSync(configFile()));
});

test('BRING_PASSWORD is used for login but not written to config.json', async () => {
  const r = await run(['configure', EMAIL], { env: { BRING_PASSWORD: SENTINEL } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.logins, [{ mail: EMAIL, password: SENTINEL }]);
  const cfg = readConfig();
  assert.strictEqual(cfg.email, EMAIL);
  assert.strictEqual(cfg.password, null);
  assert.ok(!fs.readFileSync(configFile(), 'utf8').includes(SENTINEL.trim()));
  assert.match(r.stderr, /not stored/);
  assertNotEchoed(r);
});

test('BRING_EMAIL works when no email argument is given', async () => {
  const r = await run(['configure'], { env: { BRING_EMAIL: EMAIL, BRING_PASSWORD: SENTINEL } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(readConfig().email, EMAIL);
});

test('--password-stdin keeps spaces, strips CRLF, and stores the password as before', async () => {
  const r = await run(['configure', EMAIL, '--password-stdin'], { stdin: `${SENTINEL}\r\n` });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.logins, [{ mail: EMAIL, password: SENTINEL }]);
  assert.strictEqual(readConfig().password, SENTINEL);
  assertNotEchoed(r);
});

test('runtime: stored password is used; BRING_PASSWORD overrides it', async () => {
  await run(['configure', EMAIL, '--password-stdin'], { stdin: SENTINEL });

  let r = await run(['lists']);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.logins.at(-1).password, SENTINEL);
  assertNotEchoed(r);

  fs.rmSync(path.join(home, '.openclaw', 'bring', 'token.json'), { force: true });
  const other = 'OTHER-env-password';
  r = await run(['lists'], { env: { BRING_PASSWORD: other } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.logins.at(-1).password, other);
  assertNotEchoed(r, other);
});

test('runtime without any password explains what to set', async () => {
  const r = await run(['lists']);
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /BRING_PASSWORD/);
});
