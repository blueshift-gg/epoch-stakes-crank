/**
 * An RPC client that rides out rate limits. Building the list fires many
 * quote simulations at once, which free and shared endpoints answer with
 * HTTP 429; this waits and retries instead of failing the run.
 */
import {
  type RpcTransport,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  isSolanaError,
} from '@solana/kit';

/** Attempts per request, with exponential backoff from `BASE_DELAY_MS`. */
const ATTEMPTS = 6;
const BASE_DELAY_MS = 500;
/** Statuses worth retrying: rate limited, or the provider briefly unavailable. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export function retryStatus(e: unknown): number | undefined {
  if (!isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return undefined;
  return RETRY_STATUSES.has(e.context.statusCode) ? e.context.statusCode : undefined;
}

/** Wraps `transport` to retry rate limits and gateway errors with backoff, honouring Retry-After. */
export function withRetries(transport: RpcTransport, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): RpcTransport {
  return (async (request) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transport(request);
      } catch (e) {
        if (attempt >= ATTEMPTS || retryStatus(e) === undefined) throw e;
        const retryAfter = Number((e as { context: { headers?: Headers } }).context.headers?.get('retry-after'));
        const backoff = BASE_DELAY_MS * 2 ** (attempt - 1) * (1 + Math.random() / 2);
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : backoff);
      }
    }
  }) as RpcTransport;
}

export function createRetryingRpc(url: string) {
  return createSolanaRpcFromTransport(withRetries(createDefaultRpcTransport({ url })));
}
