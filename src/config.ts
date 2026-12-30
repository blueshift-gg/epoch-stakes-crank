/**
 * Everything comes from environment variables, so the same code runs from a
 * GitHub Actions cron job, a server's crontab or a terminal.
 *
 * Required:
 *   CRANK_KEYPAIR          the one key for every cluster: pays fees, deploys and
 *                          owns the sigmabuffer, and is its compiled-in authority.
 *                          A Solana CLI keypair file's contents (JSON byte
 *                          array), a path to one, or a base58 secret key.
 *
 * Optional:
 *   CLUSTERS               comma-separated, default "mainnet,devnet,testnet,edgenet".
 *                          Other names work too, given <NAME>_RPC_URL.
 *   <CLUSTER>_RPC_URL      RPC endpoint (default: the public one).
 *   <CLUSTER>_WS_URL       websocket endpoint (default: derived from the RPC URL).
 *   <CLUSTER>_PRIORITY_FEE micro-lamports per CU (falls back to PRIORITY_FEE).
 *   <CLUSTER>_LOW_BALANCE_SOL alert below this balance (falls back to
 *                          LOW_BALANCE_SOL, default 0.5).
 *   TELEGRAM_BOT_TOKEN     bot token from @BotFather.
 *   TELEGRAM_CHAT_ID       chat to message: a user or group id, or @channelname.
 *   STATE_FILE             where alert history is kept between runs
 *                          (default .crank-state.json).
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { type KeyPairSigner, createKeyPairSignerFromBytes, getBase58Encoder } from '@solana/kit';

export type ClusterConfig = {
  /** As written in CLUSTERS, lowercased: "mainnet", "devnet", ... */
  name: string;
  rpcUrl: string;
  wsUrl: string;
  priorityFee?: bigint;
  /** Alert when the crank key holds fewer lamports than this. */
  lowBalance: bigint;
  /** Explorer link for a transaction, if the cluster has a public explorer. */
  explorerTx?: (signature: string) => string;
};

export type TelegramConfig = { token: string; chatId: string; apiUrl: string };

export type Config = {
  signer: KeyPairSigner;
  clusters: ClusterConfig[];
  telegram?: TelegramConfig;
  stateFile: string;
};

const PUBLIC_RPC: Record<string, string> = {
  mainnet: 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
  edgenet: 'https://edgenet.solana.com',
};

const EXPLORER_CLUSTER: Record<string, string> = { mainnet: '', devnet: '?cluster=devnet', testnet: '?cluster=testnet',
  edgenet: '?cluster=custom&customUrl=https%3A%2F%2Fedgenet.solana.com',
};

export const LAMPORTS_PER_SOL = 1_000_000_000n;

type Env = Record<string, string | undefined>;

/** An env var, with unset and empty (how GitHub passes unset variables) both `undefined`. */
function get(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function solToLamports(sol: string, name: string): bigint {
  if (!/^\d+(\.\d{1,9})?$/.test(sol)) throw new Error(`${name} must be a SOL amount like 0.5, not "${sol}"`);
  const [whole, fraction = ''] = sol.split('.');
  return BigInt(whole) * LAMPORTS_PER_SOL + BigInt(fraction.padEnd(9, '0'));
}

/** Default websocket URL: http(s) to ws(s), and a local validator's port 8899 to 8900. */
export function wsUrlFor(rpcUrl: string): string {
  const url = new URL(rpcUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (url.port) url.port = String(Number(url.port) + 1);
  return url.toString();
}

/** The 64 secret-key bytes from a JSON byte array, a file holding one, or base58. */
export function keypairBytes(value: string): Uint8Array {
  let text = value.trim();
  if (!text.startsWith('[') && (text.includes('/') || text.endsWith('.json'))) {
    text = readFileSync(text.replace(/^~(?=\/)/, homedir()), 'utf8').trim();
  }
  const bytes = text.startsWith('[') ? Uint8Array.from(JSON.parse(text) as number[]) : new Uint8Array(getBase58Encoder().encode(text));
  if (bytes.length !== 64) throw new Error(`CRANK_KEYPAIR must be a 64-byte secret key, got ${bytes.length} bytes`);
  return bytes;
}

export function clusterConfig(name: string, env: Env): ClusterConfig {
  const prefix = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const rpcUrl = get(env, `${prefix}_RPC_URL`) ?? PUBLIC_RPC[name];
  if (!rpcUrl) throw new Error(`cluster "${name}" needs ${prefix}_RPC_URL`);
  const fee = get(env, `${prefix}_PRIORITY_FEE`) ?? get(env, 'PRIORITY_FEE');
  if (fee !== undefined && !/^\d+$/.test(fee)) throw new Error(`${prefix}_PRIORITY_FEE must be a whole number of micro-lamports`);
  const lowName = get(env, `${prefix}_LOW_BALANCE_SOL`) ? `${prefix}_LOW_BALANCE_SOL` : 'LOW_BALANCE_SOL';
  const explorer = EXPLORER_CLUSTER[name];
  return {
    name,
    rpcUrl,
    wsUrl: get(env, `${prefix}_WS_URL`) ?? wsUrlFor(rpcUrl),
    priorityFee: fee === undefined ? undefined : BigInt(fee),
    lowBalance: solToLamports(get(env, lowName) ?? '0.5', lowName),
    explorerTx: explorer === undefined ? undefined : (sig) => `https://explorer.solana.com/tx/${sig}${explorer}`,
  };
}

export async function loadConfig(env: Env = process.env): Promise<Config> {
  const keypair = get(env, 'CRANK_KEYPAIR');
  if (!keypair) throw new Error('CRANK_KEYPAIR is not set');
  const signer = await createKeyPairSignerFromBytes(keypairBytes(keypair));

  const names = (get(env, 'CLUSTERS') ?? 'mainnet,devnet,testnet,edgenet')
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
  if (!names.length) throw new Error('CLUSTERS is empty');
  const clusters = [...new Set(names)].map((name) => clusterConfig(name, env));

  const token = get(env, 'TELEGRAM_BOT_TOKEN');
  const chatId = get(env, 'TELEGRAM_CHAT_ID');
  if (!!token !== !!chatId) throw new Error('set both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, or neither');
  const telegram = token && chatId ? { token, chatId, apiUrl: get(env, 'TELEGRAM_API_URL') ?? 'https://api.telegram.org' } : undefined;

  return { signer, clusters, telegram, stateFile: get(env, 'STATE_FILE') ?? '.crank-state.json' };
}
