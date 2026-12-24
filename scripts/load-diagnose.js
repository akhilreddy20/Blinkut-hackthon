// Runs one load test and records, while it runs, what each container and Postgres are doing.
// Usage: npm run load:diagnose [profile]. Everything lands in load/results/diagnose-<time>/.
const { spawn, execFile } = require('node:child_process');
const { mkdirSync, appendFileSync, createWriteStream, writeFileSync } = require('node:fs');
const { promisify } = require('node:util');
const os = require('node:os');
const path = require('node:path');

const run = promisify(execFile);
const dir = path.join('load', 'results', `diagnose-${Date.now()}`);
mkdirSync(dir, { recursive: true });
const WAITS = `SELECT usename, state, COALESCE(wait_event_type || ':' || wait_event, 'running') AS wait, count(*)
  FROM pg_stat_activity WHERE datname = 'blinkut' AND pid <> pg_backend_pid() AND state <> 'idle'
  GROUP BY 1, 2, 3 ORDER BY 4 DESC`;

// The clock as a share of the CPU's base speed, and how busy the whole PC is, other programs included.
const WINDOWS_CPU = ['% Processor Performance', '% Processor Utility'].map((name) => `\\Processor Information(_Total)\\${name}`);

const sample = async (file, args, command = 'docker') => {
  const stamp = `--- ${new Date().toISOString()}\n`;
  try {
    appendFileSync(path.join(dir, file), stamp + (await run(command, args)).stdout);
  } catch (err) {
    appendFileSync(path.join(dir, file), `${stamp}${err.message}\n`);
  }
};

const child = (command, args, file) =>
  new Promise((done) => {
    const out = createWriteStream(path.join(dir, file));
    const proc = spawn(command, args);
    proc.stdout.pipe(out, { end: false });
    proc.stderr.pipe(out, { end: false });
    proc.on('close', (code) => out.end(() => done(code)));
  });

(async () => {
  const since = new Date().toISOString();
  const ask = async (command, args) => (await run(command, args).catch((err) => ({ stdout: err.message }))).stdout.trim();
  writeFileSync(
    path.join(dir, 'machine.txt'),
    [
      `commit ${await ask('git', ['--no-optional-locks', 'log', '-1', '--format=%h %s'])}`,
      `cpu ${os.cpus()[0]?.model}, ${os.cpus().length} logical, ${Math.round(os.totalmem() / 2 ** 30)} GiB memory, ${os.platform()} ${os.release()}`,
      `docker ${await ask('docker', ['info', '--format', '{{.NCPU}} CPUs, {{.MemTotal}} bytes'])}`,
      await ask('docker', ['compose', 'ps', '--format', '{{.Name}}\t{{.Status}}']),
    ].join('\n') + '\n',
  );
  let running = true;
  const sampling = (async () => {
    while (running) {
      await Promise.all([
        sample('stats.txt', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}']),
        os.platform() === 'win32' && sample('windows-cpu.txt', [...WINDOWS_CPU, '-sc', '1'], 'typeperf'),
        sample('postgres-waits.txt', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'blinkut', '-At', '-F', ' | ', '-c', WAITS]),
      ]);
      await new Promise((done) => setTimeout(done, 3000));
    }
  })();
  console.log(`Running the load test; about two minutes. Recording to ${dir}`);
  const load = await child(process.execPath, ['scripts/load.js', process.argv[2] ?? 'review'], 'k6.txt');
  running = false;
  await sampling;
  console.log('Saving logs and checking stock');
  await child('docker', ['compose', 'logs', '--no-color', '--since', since, 'gateway', 'checkout', 'inventory', 'payment-mock', 'postgres'], 'services.log');
  await child(process.execPath, ['scripts/load-verify.js'], 'verify.txt');
  console.log(`Done (k6 exit ${load}). Files are in ${dir}`);
})();
