import { envInt } from './config';
import { log } from './logger';

export class CircuitOpen extends Error {}

/**
 * After enough failures in a row, calls are refused at once for a cool-down, then one probe
 * is let through. A dependency that is down costs microseconds instead of a timeout each.
 */
export class Breaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;

  constructor(
    private readonly name: string,
    private readonly threshold = envInt('BREAKER_FAILURES', 20),
    private readonly coolDownMs = envInt('BREAKER_COOLDOWN_MS', 2000),
  ) {}

  get isOpen(): boolean {
    return this.failures >= this.threshold;
  }

  /** `failed` judges a reply that arrived; a thrown error always counts. */
  async run<T>(call: () => Promise<T>, failed: (reply: T) => boolean = () => false): Promise<T> {
    const tripped = this.failures >= this.threshold;
    if (tripped && (this.probing || Date.now() < this.openUntil)) throw new CircuitOpen(`${this.name} circuit is open`);
    if (tripped) this.probing = true;
    try {
      const reply = await call();
      this.record(!failed(reply));
      return reply;
    } catch (err) {
      this.record(false);
      throw err;
    } finally {
      if (tripped) this.probing = false;
    }
  }

  private record(ok: boolean) {
    if (ok) {
      if (this.failures >= this.threshold) log.info({ dependency: this.name }, 'circuit closed');
      this.failures = 0;
      return;
    }
    this.failures += 1;
    if (this.failures >= this.threshold) {
      if (Date.now() >= this.openUntil) log.warn({ dependency: this.name }, 'circuit open');
      this.openUntil = Date.now() + this.coolDownMs;
    }
  }
}
