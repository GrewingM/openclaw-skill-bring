'use strict';
// Code layout: every published script stays small enough to be inspected in full by scanners,
// and the modules under scripts/lib do nothing when they are required.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const LIB = path.join(SCRIPTS, 'lib');
const STUBS = path.join(__dirname, 'stubs');
const MAX_BYTES = 10 * 1024;

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(p) : [p];
  });
}

test('every file under scripts/ is smaller than 10 KB', () => {
  const files = filesUnder(SCRIPTS);
  assert.ok(files.length > 2, 'scripts/ and scripts/lib/ are found');
  const tooBig = files
    .map((f) => ({ file: path.relative(SCRIPTS, f), bytes: fs.statSync(f).size }))
    .filter((x) => x.bytes >= MAX_BYTES);
  assert.deepStrictEqual(tooBig, []);
});

test('requiring each scripts/lib module has no side effects (no files created, no output)', () => {
  const modules = fs.readdirSync(LIB).filter((n) => n.endsWith('.js'));
  assert.ok(modules.length > 0);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bring-lib-'));
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bring-stub-'));
  const stubFile = path.join(stubDir, 'calls');
  for (const name of modules) {
    const r = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', path.join(LIB, name)], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, NODE_PATH: STUBS, BRING_STUB_FILE: stubFile },
      encoding: 'utf8'
    });
    assert.strictEqual(r.status, 0, `${name} loads: ${r.stderr}`);
    assert.strictEqual(r.stdout + r.stderr, '', `${name} prints nothing`);
    assert.deepStrictEqual(fs.readdirSync(home), [], `${name} creates nothing in the home folder`);
    assert.deepStrictEqual(fs.readdirSync(stubDir), [], `${name} does not construct a Bring client`);
  }
});
