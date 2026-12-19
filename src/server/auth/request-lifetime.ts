import { AsyncLocalStorage } from 'node:async_hooks';

// A legacy SDK server is shared by concurrent HTTP requests and may outlive
// every credential used to create it. Never keep the latest JWT on that
// server/session or carry raw credentials into task continuations.
const expiry = new AsyncLocalStorage<number>();

export function withOAuthRequestExpiry<T>(expiresAtMs: number, run: () => T): T {
  return expiry.run(expiresAtMs, run);
}

export function oauthRequestExpiry(): number | undefined {
  return expiry.getStore();
}
