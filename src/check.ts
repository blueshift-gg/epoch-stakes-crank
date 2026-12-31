/**
 * Proves no network's epoch-stakes set is out of sync, holding no key.
 *
 * For each cluster: the clock epoch (`getEpochInfo`) against the epoch in
 * `current` (its first 8 bytes). Behind is fine for a grace period after the
 * boundary, while the cranks (epoch-stakes-service, one per network) publish:
 * the smaller of 10 minutes and a third of the epoch. Past it, or with an
 * RPC that cannot answer, the run fails and, with Telegram configured, alerts.
 *
 * Environment (all optional): CLUSTERS (default "mainnet,devnet,testnet,edgenet"),
 * <CLUSTER>_RPC_URL (default: the public one), TELEGRAM_BOT_TOKEN and
 * TELEGRAM_CHAT_ID (both or neither).
 */
import { pathToFileURL } from 'node:url';

/** `current`, the PDA ["stake", "current"] of the epoch-stakes program. */
export const CURRENT = '9rWmn3hLqDRk1o336UPsqCi7hsBys2mAdRcDtMPWDQVa';

const PUBLIC_RPC: Record<string, string> = {
  mainnet: 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
  edgenet: 'https://edgenet.solana.com',
};

const MAX_GRACE_MS = 10 * 60 * 1000;

/** How long `current` may lag after a boundary: min(10 minutes, a third of the epoch). */
export function graceMs(slotsInEpoch: number, slotMs: number): number {
  return Math.min(MAX_GRACE_MS, Math.floor((slotsInEpoch * slotMs) / 3));
}

export type Observation = {
  clockEpoch: number;
  currentEpoch: number;
  /** Slots since the clock epoch began. */
  slotIndex: number;
  slotsInEpoch: number;
  slotMs: number;
};

export function outOfSync(o: Observation): boolean {
  if (o.currentEpoch >= o.clockEpoch) return false;
  // More than one epoch behind: a boundary was missed entirely.
  if (o.currentEpoch < o.clockEpoch - 1) return true;
  return o.slotIndex * o.slotMs > graceMs(o.slotsInEpoch, o.slotMs);
}

export type PerformanceSample = { numSlots: number; samplePeriodSecs: number };

/** Mean slot time of the samples, clamped to 100..1000 ms; 400 ms without any. */
export function slotMsFrom(samples: PerformanceSample[]): number {
  const slots = samples.reduce((n, s) => n + s.numSlots, 0);
  const secs = samples.reduce((n, s) => n + s.samplePeriodSecs, 0);
  if (slots <= 0 || secs <= 0) return 400;
  return Math.min(1000, Math.max(100, Math.round((secs * 1000) / slots)));
}

/** The epoch in `current`'s data (base64): its first 8 bytes, little-endian. */
export function readEpoch(base64: string): bigint {
  const data = Buffer.from(base64, 'base64');
  if (data.length < 8) throw new Error(`current holds ${data.length} bytes, fewer than 8 bytes`);
  return data.readBigUInt64LE(0);
}

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
      const body = (await res.json()) as { result?: T; error?: { message: string } };
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result as T;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  throw last;
}

export type Report = { cluster: string; ok: boolean; line: string };

export async function checkCluster(cluster: string, url: string): Promise<Report> {
  // A URL that can't parse would end up in fetch's error message, API key and all.
  try {
    new URL(url);
  } catch {
    return { cluster, ok: false, line: `${cluster}: could not check: invalid RPC URL` };
  }
  try {
    const info = await rpc<{ epoch: number; slotIndex: number; slotsInEpoch: number }>(url, 'getEpochInfo', [
      { commitment: 'confirmed' },
    ]);
    const account = await rpc<{ value: { data: [string, string] } | null }>(url, 'getAccountInfo', [
      CURRENT,
      { encoding: 'base64', commitment: 'confirmed' },
    ]);
    if (!account.value) return { cluster, ok: false, line: `${cluster}: current does not exist` };
    const currentEpoch = Number(readEpoch(account.value.data[0]));
    let samples: PerformanceSample[] = [];
    try {
      samples = await rpc<PerformanceSample[]>(url, 'getRecentPerformanceSamples', [5]);
    } catch {
      // Some RPCs refuse it: the default slot time stands.
    }
    const o: Observation = {
      clockEpoch: info.epoch,
      currentEpoch,
      slotIndex: info.slotIndex,
      slotsInEpoch: info.slotsInEpoch,
      slotMs: slotMsFrom(samples),
    };
    const into = Math.round((o.slotIndex * o.slotMs) / 1000);
    const bad = outOfSync(o);
    const state = currentEpoch >= info.epoch ? 'in sync' : bad ? 'OUT OF SYNC' : 'behind, within the grace';
    return {
      cluster,
      ok: !bad,
      line: `${cluster}: epoch ${info.epoch} (${into}s in), current ${currentEpoch}: ${state}`,
    };
  } catch (e) {
    // Never the URL: it may carry an API key.
    const message = (e instanceof Error ? e.message : String(e)).split(url).join('<rpc>');
    return { cluster, ok: false, line: `${cluster}: could not check: ${message}` };
  }
}

async function telegram(token: string, chatId: string, text: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Telegram: HTTP ${res.status}`);
}

function get(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export async function main(): Promise<number> {
  const clusters = (get('CLUSTERS') ?? 'mainnet,devnet,testnet,edgenet')
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  const reports = await Promise.all(
    clusters.map((c) => {
      const url = get(`${c.toUpperCase()}_RPC_URL`) ?? PUBLIC_RPC[c];
      return url
        ? checkCluster(c, url)
        : Promise.resolve({ cluster: c, ok: false, line: `${c}: no ${c.toUpperCase()}_RPC_URL` });
    }),
  );
  for (const r of reports) console.log(r.line);
  const failed = reports.filter((r) => !r.ok);
  if (failed.length === 0) return 0;
  const token = get('TELEGRAM_BOT_TOKEN');
  const chat = get('TELEGRAM_CHAT_ID');
  if (token && chat) {
    const text = `❌ epoch stakes out of sync\n${failed.map((r) => r.line).join('\n')}`;
    await telegram(token, chat, text).catch((e) => console.error(String(e)));
  }
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
