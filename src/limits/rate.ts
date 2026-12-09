/** In-memory rate limit per key. One process, so a Map is enough; the limit resets on deploy. */
const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimitPerMinute(): number {
  const value = Number(process.env.RATE_LIMIT_PER_MINUTE || '600');
  return Number.isFinite(value) && value > 0 ? value : 600;
}

export function checkRate(key: string, now = Date.now()): { ok: boolean; retryAfterSeconds: number } {
  const limit = rateLimitPerMinute();
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return { ok: true, retryAfterSeconds: 0 };
  }
  bucket.count += 1;
  if (bucket.count > limit) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  return { ok: true, retryAfterSeconds: 0 };
}

export function clearRateLimits(): void { buckets.clear(); }
const sensitive = new Map<string, { count: number; resetAt: number }>();
export function sensitiveLimitPerMinute(): number { const v = Number(process.env.RATE_LIMIT_SENSITIVE_PER_MINUTE || '30'); return Number.isFinite(v) && v > 0 ? v : 30; }
export function checkSensitiveRate(key: string, now = Date.now()): { ok: boolean; retryAfterSeconds: number } {
  const limit = sensitiveLimitPerMinute();
  const bucket = sensitive.get(key);
  if (!bucket || bucket.resetAt <= now) { sensitive.set(key, { count: 1, resetAt: now + 60_000 }); return { ok: true, retryAfterSeconds: 0 }; }
  bucket.count += 1;
  if (bucket.count > limit) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  return { ok: true, retryAfterSeconds: 0 };
}
export function clearSensitiveRateLimits(): void { sensitive.clear(); }
