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
// Temp homes hold fake credentials only, but are removed anyway so test runs leave nothing behind.
test.afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const configFile = () => path.join(home, '.openclaw', 'bring', 'config.json');
const readConfig = () => JSON.parse(fs.readFileSync(configFile(), 'utf8'));

function run(args, { env = {}, stdin = null, preload = null } = {}) {
  const stubFile = path.join(home, 'stub.jsonl');
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home, NODE_PATH: STUBS, BRING_STUB_FILE: stubFile };
  delete childEnv.BRING_EMAIL;
  delete childEnv.BRING_PASSWORD;
  Object.assign(childEnv, env);
  fs.rmSync(`${stubFile}.login`, { force: true }); // loginCalls covers this run only
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [...(preload ? ['--require', preload] : []), CLI, ...args], { env: childEnv });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += d; });
    p.stderr.on('data', d => { stderr += d; });
    p.stdin.end(stdin === null ? undefined : stdin);
    p.on('close', (code) => {
      const readLines = (f) => (fs.existsSync(f)
        ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
      resolve({ code, stdout, stderr, logins: readLines(stubFile), loginCalls: readLines(`${stubFile}.login`) });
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
  assert.match(r.stderr, /Password options are not supported/);
  assert.ok(!r.stderr.includes('--password='), 'the typed flag is not repeated');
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

const tokenFile = () => path.join(home, '.openclaw', 'bring', 'token.json');
function writeTokenCache(extra) {
  fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
  fs.writeFileSync(tokenFile(), JSON.stringify({
    uuid: 'cached-uuid', bearerToken: 'cached-bearer', refreshToken: 'cached-refresh', savedAt: Date.now(), ...extra
  }));
}
const readTokenCache = () => JSON.parse(fs.readFileSync(tokenFile(), 'utf8'));

test('token cache is bound to the effective account email', async () => {
  const env = { BRING_PASSWORD: 'pw-SENTINEL' };
  // cache for another account: log in again and overwrite the cache
  writeTokenCache({ email: 'a@example.com' });
  let r = await run(['lists'], { env: { ...env, BRING_EMAIL: 'b@example.com' } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.loginCalls, [{ mail: 'b@example.com' }]);
  assert.strictEqual(readTokenCache().email, 'b@example.com');
  assert.strictEqual(readTokenCache().bearerToken, 'bearer');
  assert.ok(!fs.readFileSync(tokenFile(), 'utf8').includes('SENTINEL'), 'nothing password-derived in the cache');

  // same account (email compared case-insensitively): the cache is reused
  writeTokenCache({ email: 'b@example.com' });
  r = await run(['lists'], { env: { ...env, BRING_EMAIL: 'B@Example.com' } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.loginCalls, []);

  // old cache without an email: log in again
  writeTokenCache({});
  r = await run(['lists'], { env: { ...env, BRING_EMAIL: 'b@example.com' } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.loginCalls, [{ mail: 'b@example.com' }]);
  assert.strictEqual(readTokenCache().email, 'b@example.com');
});

test('token cache email falls back to the stored config when BRING_EMAIL is unset', async () => {
  let r = await run(['configure', 'Stored@example.com', '--password-stdin'], { stdin: 'pw\n' });
  assert.strictEqual(r.code, 0, r.stderr);
  writeTokenCache({ email: 'stored@example.com' });
  r = await run(['lists']);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.loginCalls, []);
});

test('--password-stdin=VALUE is refused (exact flag only) and the value is not echoed', async () => {
  const r = await run(['configure', EMAIL, `--password-stdin=${SENTINEL}`], { stdin: 'pw\n' });
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /--password-stdin takes no value/);
  assertNotEchoed(r);
  assert.ok(!fs.existsSync(configFile()));
  assert.strictEqual(r.logins.length, 0);
});

test('blank BRING_EMAIL / BRING_PASSWORD at runtime count as unset', async () => {
  // nothing stored: the usual not-configured error
  let r = await run(['lists'], { env: { BRING_EMAIL: '  ', BRING_PASSWORD: ' \t ' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /Not configured/);
  assert.strictEqual(r.logins.length, 0);
  // stored credentials: blank variables fall back to them
  r = await run(['configure', EMAIL, '--password-stdin'], { stdin: `${SENTINEL}\n` });
  assert.strictEqual(r.code, 0, r.stderr);
  r = await run(['lists'], { env: { BRING_EMAIL: '  ', BRING_PASSWORD: '   ' } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(r.logins.at(-1), { mail: EMAIL, password: SENTINEL });
});

test('configure: a blank BRING_EMAIL counts as unset (no terminal: missing-email error)', async () => {
  const r = await run(['configure', '--password-stdin'], { env: { BRING_EMAIL: '   ' }, stdin: 'pw\n' });
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /No Bring email/);
  assert.ok(!fs.existsSync(configFile()), 'nothing stored');
  assert.strictEqual(r.logins.length, 0);
});

test('configure: the email shape is checked before saving, with a fixed message', async () => {
  const sentinel = 'SENTINELmailQ3';
  for (const [args, env] of [
    [['configure', `${sentinel}`, '--password-stdin'], {}],
    [['configure', `a@b/${sentinel}`, '--password-stdin'], {}],
    [['configure', '--password-stdin'], { BRING_EMAIL: `x ${sentinel}@example.com` }]
  ]) {
    const r = await run(args, { env, stdin: 'pw\n' });
    assert.strictEqual(r.code, 2, args.join(' '));
    assert.match(r.stderr, /That is not a valid email address\./);
    assert.ok(!(r.stdout + r.stderr).includes(sentinel));
    assert.ok(!fs.existsSync(configFile()), 'nothing stored');
    assert.strictEqual(r.logins.length, 0);
  }
});

test('option and command errors never repeat what was typed', async () => {
  const sentinel = 'SENTINELoptQ2';
  let r = await run(['configure', EMAIL, `--bogus${sentinel}`]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /Unknown option\. Usage: configure/);
  assert.ok(!r.stderr.includes(sentinel) && !r.stderr.includes('--bogus'));
  r = await run(['configure', EMAIL, `--passw${sentinel}`]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /Password options are not supported/);
  assert.ok(!r.stderr.includes(sentinel));
  r = await run([`cmd-${sentinel}`], { env: { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /Unknown command\. Run without arguments for usage\./);
  assert.ok(!(r.stdout + r.stderr).includes(sentinel));
});

test('list commands check UUID, locale and item shapes before logging in', async () => {
  const sentinel = 'SENTINELlistQ1';
  const uuid = '9b3ba561-02ad-4744-a737-c43a8f20ba5e';
  const env = { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' };
  for (const [args, msg] of [
    [['items', `../${sentinel}`], /<listUuid> must be a list UUID/],
    [['add', `${uuid}/../x`, 'Milk'], /<listUuid> must be a list UUID/],
    [['add', uuid, `Milk&remove=${sentinel}`], /<item> and \[note\] must be/],
    [['smartadd', uuid, `Milk&remove=${sentinel}`], /<item> and \[note\] must be/],
    [['smartadd', uuid, 'Milk', 'de-DE', `n=${sentinel}`], /<item> and \[note\] must be/],
    [['add', uuid, 'Milk', `note%26${sentinel}`], /<item> and \[note\] must be/],
    [['remove', uuid, `a\n${sentinel}`], /<item> and \[note\] must be/],
    [['catalog', `de-DE/${sentinel}`], /<locale> must look like/],
    [['setlang', uuid, `xx${sentinel}`], /<locale> must look like/],
    [['setdefault', sentinel], /<listUuid> must be a list UUID/],
    [['findlist-nope-' + sentinel], /Unknown command/]
  ]) {
    const r = await run(args, { env });
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.stderr, msg, args.join(' '));
    assert.ok(!(r.stdout + r.stderr).includes(sentinel), args.join(' '));
    if (!/Unknown command/.test(String(msg))) assert.strictEqual(r.loginCalls.length, 0, 'no login before the check');
  }
  assert.ok(!fs.existsSync(configFile()), 'setdefault/setlang stored nothing');
  // a stored defaultListUuid with the wrong shape is refused too
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify({ email: EMAIL, password: 'pw', defaultListUuid: `x/${sentinel}` }));
  const r = await run(['items']);
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /defaultListUuid in config\.json is not a list UUID/);
  assert.ok(!(r.stdout + r.stderr).includes(sentinel));
  // valid values pass the check (the stub accepts them)
  const ok = await run(['add', uuid, 'Milk', 'low fat'], { env });
  assert.strictEqual(ok.code, 0, ok.stderr);
});

test('configure keeps the stored config unchanged when the test login fails', async () => {
  let r = await run(['configure', EMAIL, '--password-stdin'], { stdin: `${SENTINEL}\n` });
  assert.strictEqual(r.code, 0, r.stderr);
  const before = fs.readFileSync(configFile(), 'utf8');
  // a wrong BRING_PASSWORD (the stub rejects 'wrong') must not replace the stored password with null
  r = await run(['configure', 'other@example.com'], { env: { BRING_PASSWORD: 'wrong' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /Login failed.*not changed/);
  assert.strictEqual(fs.readFileSync(configFile(), 'utf8'), before);
  // nothing stored at all when the very first configure fails
  fs.rmSync(configFile());
  r = await run(['configure', EMAIL, '--password-stdin'], { stdin: 'wrong\n' });
  assert.strictEqual(r.code, 1);
  assert.ok(!fs.existsSync(configFile()));
});

test('lists and findlist print only UUID, name and theme, from the real { lists } shape', async () => {
  const env = { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' };
  let r = await run(['lists'], { env });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { lists: [
    { listUuid: 'list-1', name: 'Groceries', theme: 'home' },
    { listUuid: 'list-2', name: 'Hardware', theme: 'diy' }
  ] });
  assert.ok(!r.stdout.includes('member-sentinel'), 'list member data printed');

  // findlist used to call .filter() on the { lists } object and crash on a real account
  r = await run(['findlist', 'groc'], { env });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), [{ listUuid: 'list-1', name: 'Groceries', theme: 'home' }]);
  assert.ok(!r.stdout.includes('member-sentinel'));

  r = await run(['findlist', 'nothing-like-this'], { env });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /No lists found/);
});

test('the CLI never calls the list-members or invitations APIs', async () => {
  const env = { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' };
  for (const args of [['lists'], ['findlist', 'groc'], ['items', '9b3ba561-02ad-4744-a737-c43e7e5b93ec'], ['details', '9b3ba561-02ad-4744-a737-c43e7e5b93ec']]) {
    const r = await run(args, { env });
    assert.strictEqual(r.code, 0, `${args[0]}: ${r.stderr}`);
  }
  assert.ok(!fs.existsSync(path.join(home, 'stub.jsonl.forbidden')), 'members/invitations API called');
});

test('library errors are printed as fixed text, without the item, note or list UUID', async () => {
  const env = { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' };
  const list = '9b3ba561-02ad-4744-a737-c43e7e5b93ec';
  const r = await run(['add', list, 'FailItemSentinel', 'NoteSentinel'], { env });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /the Bring request for "add" failed/);
  for (const s of ['FailItemSentinel', 'NoteSentinel', list]) assert.ok(!r.stderr.includes(s), `${s} in stderr`);
});

test('a failed login prints fixed text, not the library message', async () => {
  const r = await run(['lists'], { env: { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'wrong' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /Login failed \(wrong email or password/);
  assert.ok(!r.stderr.includes('login failed'), 'library message printed');
});

test('local file errors are reported as such, not as login or network failures', async () => {
  const env = { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' };
  const dir = path.join(home, '.openclaw', 'bring');
  fs.mkdirSync(path.join(dir, 'token.json'), { recursive: true }); // a directory: every write fails
  // the session cannot be cached, but the command still runs
  let r = await run(['lists'], { env });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stderr, /session could not be cached/);
  // renew must write the cache: a local error, not "the Bring request failed"
  r = await run(['renew'], { env });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /could not read or write the local Bring files/);
  assert.ok(!/Bring request|Login failed/.test(r.stderr), r.stderr);
  // an unreadable config.json
  fs.rmSync(path.join(dir, 'token.json'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config.json'));
  r = await run(['lists'], { env });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /could not read or write the local Bring files/);
});

test('a config folder that cannot be created gets the fixed local-file message', async () => {
  fs.writeFileSync(path.join(home, '.openclaw'), 'not a directory');
  const r = await run(['lists'], { env: { BRING_EMAIL: EMAIL, BRING_PASSWORD: 'pw' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /could not read or write the local Bring files/);
  assert.ok(!r.stderr.includes(home), 'absolute path printed');
});

test('config.json and token.json are written owner-only (0600) in a 0700 folder, existing files tightened first', async () => {
  const spyFile = path.join(home, 'fs-spy.jsonl');
  const preload = path.join(__dirname, 'helpers-fs-spy.js');
  const env = { FS_SPY_FILE: spyFile };
  const calls = () => fs.readFileSync(spyFile, 'utf8').trim().split('\n').map(JSON.parse);

  let r = await run(['configure', EMAIL, '--password-stdin'], { stdin: `${SENTINEL}\n`, env, preload });
  assert.strictEqual(r.code, 0, r.stderr);
  r = await run(['lists'], { env, preload }); // logs in and writes the session cache
  assert.strictEqual(r.code, 0, r.stderr);
  let c = calls();
  assert.ok(c.some(x => x.op === 'mkdirSync' && x.name === 'bring' && x.mode === 0o700), 'folder created 0700');
  for (const name of ['config.json', 'token.json']) {
    const writes = c.filter(x => x.name === name && x.op === 'writeFileSync');
    assert.ok(writes.length > 0, `${name} written`);
    assert.ok(writes.every(x => x.mode === 0o600), `${name} created with mode 0600`);
    const lastWrite = c.lastIndexOf(writes.at(-1));
    assert.ok(c.slice(lastWrite + 1).some(x => x.name === name && x.op === 'chmodSync' && x.mode === 0o600),
      `${name} chmod 0600 after writing`);
  }

  // an existing config.json with looser permissions is tightened before it is read or rewritten
  fs.rmSync(spyFile);
  fs.chmodSync(path.join(home, '.openclaw', 'bring', 'config.json'), 0o644);
  r = await run(['setdefault', '9b3ba561-02ad-4744-a737-c43e7e5b93ec'], { env: { ...env, BRING_PASSWORD: 'pw' }, preload });
  assert.strictEqual(r.code, 0, r.stderr);
  c = calls();
  const firstChmod = c.findIndex(x => x.name === 'config.json' && x.op === 'chmodSync' && x.mode === 0o600);
  const firstWrite = c.findIndex(x => x.name === 'config.json' && x.op === 'writeFileSync');
  assert.ok(firstChmod >= 0 && firstChmod < firstWrite, 'tightened before the rewrite');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(path.join(home, '.openclaw', 'bring', 'config.json')).mode & 0o777, 0o600);
  }
});

test('a read-only run repairs loose permissions on the folder and both files without rewriting them', async () => {
  const spyFile = path.join(home, 'fs-spy.jsonl');
  const preload = path.join(__dirname, 'helpers-fs-spy.js');
  const env = { FS_SPY_FILE: spyFile, BRING_PASSWORD: 'pw' };
  let r = await run(['configure', EMAIL, '--password-stdin'], { stdin: 'pw\n' });
  assert.strictEqual(r.code, 0, r.stderr);
  r = await run(['lists'], { env: { BRING_PASSWORD: 'pw' } }); // creates the session cache
  assert.strictEqual(r.code, 0, r.stderr);
  const dir = path.join(home, '.openclaw', 'bring');
  fs.chmodSync(dir, 0o755);
  fs.chmodSync(path.join(dir, 'config.json'), 0o644);
  fs.chmodSync(path.join(dir, 'token.json'), 0o644);

  r = await run(['lists'], { env, preload }); // cached session: nothing needs writing
  assert.strictEqual(r.code, 0, r.stderr);
  const calls = fs.readFileSync(spyFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepStrictEqual(calls.filter(c => c.op === 'writeFileSync'), [], 'no secret file rewritten');
  assert.ok(calls.some(c => c.op === 'chmodSync' && c.name === 'bring' && c.mode === 0o700), 'folder repaired');
  for (const name of ['config.json', 'token.json']) {
    assert.ok(calls.some(c => c.op === 'chmodSync' && c.name === name && c.mode === 0o600), `${name} repaired`);
  }
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    for (const name of ['config.json', 'token.json']) {
      assert.strictEqual(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
    }
  }
});
