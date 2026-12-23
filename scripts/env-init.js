const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');

if (existsSync('.env')) {
  console.log('.env already exists, left unchanged');
  process.exit(0);
}
const content = readFileSync('.env.example', 'utf8').replace(/=change-me$/gm, () => `=${randomBytes(24).toString('hex')}`);
writeFileSync('.env', content);
console.log('.env created with random secrets');
