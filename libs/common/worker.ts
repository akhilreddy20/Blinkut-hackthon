import { log } from './logger';

/** Runs `task` again `interval` ms after it finishes, never twice at once. 0 disables it. */
export function startWorker(name: string, interval: number, task: () => Promise<unknown>): () => Promise<void> {
  if (interval <= 0) return async () => {};
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout;
  const schedule = () => {
    timer = setTimeout(() => {
      running = task()
        .catch((err) => log.error({ err, worker: name }, 'worker failed'))
        .finally(() => {
          if (!stopped) schedule();
        });
    }, interval);
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
