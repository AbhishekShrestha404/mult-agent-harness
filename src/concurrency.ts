export class Semaphore {
  readonly capacity: number;
  private available: number;
  private waiters: ((release: () => void) => void)[] = [];
  active = 0;
  maxActive = 0;
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Concurrency limit must be a positive integer.');
    this.capacity = capacity;
    this.available = capacity;
  }
  acquire(): Promise<() => void> {
    if (this.available > 0) { this.available--; this.active++; this.maxActive = Math.max(this.maxActive, this.active); return Promise.resolve(this.release()); }
    return new Promise(resolve => this.waiters.push(resolve));
  }
  private release() {
    let used = false;
    return () => {
      if (used) return; used = true;
      this.active--;
      const next = this.waiters.shift();
      if (next) { this.active++; this.maxActive = Math.max(this.maxActive, this.active); next(this.release()); }
      else this.available++;
    };
  }
}
export class RequestGate {
  private slots: Semaphore;
  private startLock = new Semaphore(1);
  private nextStart = 0;
  private pauseUntil = 0;
  private minIntervalMs: number;
  private delay: (ms: number) => Promise<unknown>;
  constructor(maxConcurrent: number, minIntervalMs = 0, delay: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    this.slots = new Semaphore(maxConcurrent);
    if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0) throw new Error('Request interval must be a nonnegative integer.');
    this.minIntervalMs = minIntervalMs; this.delay = delay;
  }
  get active() { return this.slots.active; }
  get maxActive() { return this.slots.maxActive; }
  defer(ms: number) { if (Number.isFinite(ms) && ms > 0) this.pauseUntil = Math.max(this.pauseUntil, Date.now() + ms); }
  async acquire() {
    const release = await this.slots.acquire();
    const releaseStart = await this.startLock.acquire();
    try {
      while (true) {
        const wait = Math.max(this.nextStart, this.pauseUntil) - Date.now();
        if (wait <= 0) break;
        await this.delay(wait);
      }
      this.nextStart = Date.now() + this.minIntervalMs;
      return release;
    }
    catch (error) { release(); throw error; }
    finally { releaseStart(); }
  }
}
