'use strict';
// Preloaded with `node --require` in tests: records the file-system calls that set permissions
// (mkdirSync, writeFileSync, chmodSync) on the Bring files, with their modes, to $FS_SPY_FILE.
// Only base names and modes are recorded, never file contents.
const fs = require('fs');
const path = require('path');
const log = (op, p, mode) => {
  const name = path.basename(String(p));
  if (!/^(bring|config\.json|token\.json)$/.test(name)) return;
  fs.appendFileSync(process.env.FS_SPY_FILE, JSON.stringify({ op, name, mode: mode ?? null }) + '\n');
};
for (const op of ['mkdirSync', 'writeFileSync', 'chmodSync']) {
  const orig = fs[op];
  fs[op] = function (p, a, b) {
    const mode = op === 'chmodSync' ? a : op === 'mkdirSync' ? a && a.mode : (b && b.mode);
    log(op, p, mode);
    return orig.apply(this, arguments);
  };
}
