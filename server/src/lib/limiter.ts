import type { RateLimitRule } from '../config.ts';

/** Small fixed-window counter, used for limits outside Fastify's request pipeline (WS upgrades). */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private lastCleanup = 0;

  constructor(
    private readonly rule: RateLimitRule,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a hit; returns false when the key is over its limit. */
  hit(key: string): boolean {
    const now = this.now();
    this.cleanup(now);
    const window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + this.rule.windowMs });
      return true;
    }
    window.count += 1;
    return window.count <= this.rule.max;
  }

  private cleanup(now: number): void {
    if (now - this.lastCleanup < this.rule.windowMs) return;
    this.lastCleanup = now;
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
  }
}
