const { existsSync, readFileSync, writeFileSync, appendFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');

const fill = (text) => text.replace(/=change-me$/gm, () => `=${randomBytes(24).toString('hex')}`);
const example = readFileSync('.env.example', 'utf8');

if (!existsSync('.env')) {
  writeFileSync('.env', fill(example));
  console.log('.env created with random secrets');
  process.exit(0);
}
// Existing values are never touched; only settings added since are appended.
const have = new Set(readFileSync('.env', 'utf8').match(/^[A-Z_]+(?==)/gm));
const missing = example.split(/\r?\n/).filter((line) => /^[A-Z_]+=/.test(line) && !have.has(line.split('=')[0]));
if (missing.length) appendFileSync('.env', `\n${fill(missing.join('\n'))}\n`);
console.log(missing.length ? `.env: added ${missing.map((l) => l.split('=')[0]).join(', ')}` : '.env is up to date');
