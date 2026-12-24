// Runs the k6 load test in Docker, so nothing needs installing and it works the same on Windows.
//   node scripts/load.js <smoke|review|ramp>
// BASE_URL targets a deployed site; without it the test goes to the local Compose stack.
const { spawnSync } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

const profile = process.argv[2] ?? 'smoke';
const folder = path.resolve(__dirname, '..', 'load');
mkdirSync(path.join(folder, 'results'), { recursive: true });

const args = ['run', '--rm', '-i', '-v', `${folder}:/load`];
// On Linux the container must write results as you, not as its own user.
if (process.platform === 'linux') args.push('--user', `${process.getuid()}:${process.getgid()}`);
if (!process.env.BASE_URL) args.push('--network', 'blinkut_default');

const settings = {
  BASE_URL: process.env.BASE_URL ?? 'http://gateway:3000',
  PROFILE: profile,
  RESULTS_DIR: '/load/results',
};
for (const name of ['STEPS', 'STEP_SECONDS', 'USERS', 'STOCK', 'PRODUCTS', 'BROWSE_SHARE', 'CHECKOUT_RATIO', 'MAX_VUS', 'STORE_ID', 'INSECURE']) {
  if (process.env[name]) settings[name] = process.env[name];
}
for (const [name, value] of Object.entries(settings)) args.push('-e', `${name}=${value}`);
args.push('grafana/k6:2.3.0', 'run', '/load/flash-sale.js');

const run = spawnSync('docker', args, { stdio: 'inherit' });
if (run.error) console.error(`could not start docker: ${run.error.message}`);
process.exit(run.status ?? 1);
