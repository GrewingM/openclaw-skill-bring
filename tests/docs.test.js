'use strict';
// The docs must not show the password as a command-line argument again.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DOCS = ['SKILL.md', 'skill-card.md', 'references/api.md'];
const FORBIDDEN = [
  /<password>/i,
  /configure\s+<email>/i,
  /configure\s+\S+@\S+\s+(?!--)[^\s`#]/,  // anything after the email that is not a flag
  /password:\s*'[^']+'/                   // literal password values in examples
];

for (const doc of DOCS) {
  test(`${doc} has no secret-bearing examples`, () => {
    const lines = fs.readFileSync(path.join(ROOT, doc), 'utf8').split('\n');
    const hits = [];
    lines.forEach((line, i) => {
      for (const re of FORBIDDEN) if (re.test(line)) hits.push(`${doc}:${i + 1}: ${line.trim()}`);
    });
    assert.deepStrictEqual(hits, []);
  });
}
