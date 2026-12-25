/** Allows short bursts, then a steady rate. */
export class TokenBucket {
  private tokens: number;
  private updatedAt = Date.now();

  constructor(private readonly burst: number, private readonly perSecond: number) {
    this.tokens = burst;
  }

  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.updatedAt) / 1000) * this.perSecond);
    this.updatedAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Counts events per key in one-minute windows, in this process only. */
export class MinuteCounter {
  private counts = new Map<string, number>();
  private readonly timer = setInterval(() => this.counts.clear(), 60_000).unref();

  constructor(private readonly perMinute: number) {}

  take(key: string): boolean {
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count <= this.perMinute;
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
