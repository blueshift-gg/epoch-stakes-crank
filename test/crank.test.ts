import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBase58Decoder } from '@solana/kit';
import { clusterConfig, keypairBytes, loadConfig, solToLamports, wsUrlFor } from '../src/config.js';
import { ERROR_REPEAT_MS, LOW_BALANCE_REPEAT_MS, Notifier, escapeHtml } from '../src/notify.js';
import { sigmabufferAddress } from '../src/sigmabuffer.js';

const SECRET = Array.from({ length: 64 }, (_, i) => i); // not a valid ed25519 pair: parsing only

async function realKeypairJson(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return JSON.stringify([...pkcs8.slice(-32), ...pub]);
}

describe('config', () => {
  it('parses SOL amounts exactly', () => {
    expect(solToLamports('0.5', 'X')).toBe(500_000_000n);
    expect(solToLamports('2', 'X')).toBe(2_000_000_000n);
    expect(solToLamports('0.000000001', 'X')).toBe(1n);
    expect(() => solToLamports('1e3', 'X')).toThrow();
    expect(() => solToLamports('0.0000000001', 'X')).toThrow();
  });

  it('derives websocket URLs', () => {
    expect(wsUrlFor('https://api.devnet.solana.com')).toBe('wss://api.devnet.solana.com/');
    expect(wsUrlFor('http://127.0.0.1:8899')).toBe('ws://127.0.0.1:8900/');
  });

  it('accepts a JSON byte array or base58', () => {
    expect([...keypairBytes(JSON.stringify(SECRET))]).toEqual(SECRET);
    const b58 = getBase58Decoder().decode(Uint8Array.from(SECRET));
    expect([...keypairBytes(b58)]).toEqual(SECRET);
    expect(() => keypairBytes('[1,2,3]')).toThrow(/64-byte/);
  });

  it('defaults clusters to public RPCs and per-cluster overrides', () => {
    const env = { DEVNET_RPC_URL: 'https://my.rpc', PRIORITY_FEE: '5', MAINNET_PRIORITY_FEE: '1000', LOW_BALANCE_SOL: '2' };
    const mainnet = clusterConfig('mainnet', env);
    expect(mainnet.rpcUrl).toBe('https://api.mainnet-beta.solana.com');
    expect(mainnet.priorityFee).toBe(1000n);
    expect(mainnet.lowBalance).toBe(2_000_000_000n);
    expect(mainnet.explorerTx?.('sig')).toBe('https://explorer.solana.com/tx/sig');
    const devnet = clusterConfig('devnet', env);
    expect(devnet.rpcUrl).toBe('https://my.rpc');
    expect(devnet.priorityFee).toBe(5n);
    expect(devnet.explorerTx?.('sig')).toBe('https://explorer.solana.com/tx/sig?cluster=devnet');
    expect(() => clusterConfig('localnet', {})).toThrow(/LOCALNET_RPC_URL/);
    expect(clusterConfig('localnet', { LOCALNET_RPC_URL: 'http://127.0.0.1:8899' }).explorerTx).toBeUndefined();
  });

  it('treats empty variables as unset and requires both Telegram settings', async () => {
    const keypair = await realKeypairJson();
    const config = await loadConfig({ CRANK_KEYPAIR: keypair, CLUSTERS: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' });
    expect(config.clusters.map((c) => c.name)).toEqual(['mainnet', 'devnet', 'testnet', 'edgenet']);
    expect(config.clusters[3].rpcUrl).toBe('https://edgenet.solana.com');
    expect(config.telegram).toBeUndefined();
    await expect(loadConfig({ CRANK_KEYPAIR: keypair, TELEGRAM_BOT_TOKEN: 'x' })).rejects.toThrow(/both/);
    await expect(loadConfig({})).rejects.toThrow(/CRANK_KEYPAIR/);
  });
});

describe('notifier', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const sent: { url: string; body: { chat_id: string; text: string } }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response('{}');
    });
    let now = 1_000_000;
    const notifier = new Notifier({ token: 'T', chatId: '@chan', apiUrl: 'https://tg' }, {}, () => now);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    return { sent, notifier, advance: (ms: number) => (now += ms) };
  }

  it('posts to the bot API', async () => {
    const { sent, notifier } = setup();
    await notifier.send('hi');
    expect(sent).toEqual([{ url: 'https://tg/botT/sendMessage', body: expect.objectContaining({ chat_id: '@chan', text: 'hi' }) }]);
  });

  it('alerts an error once, again when it changes or after the repeat interval, and on recovery', async () => {
    const { sent, notifier, advance } = setup();
    await notifier.error('devnet', 'boom');
    await notifier.error('devnet', 'boom');
    expect(sent).toHaveLength(1);
    await notifier.error('devnet', 'other');
    expect(sent).toHaveLength(2);
    advance(ERROR_REPEAT_MS);
    await notifier.error('devnet', 'other');
    expect(sent).toHaveLength(3);
    await notifier.ok('devnet');
    expect(sent.at(-1)!.body.text).toContain('recovered');
    await notifier.ok('devnet');
    expect(sent).toHaveLength(4);
  });

  it('alerts a low balance at most once a day, and at once after a top-up', async () => {
    const { sent, notifier, advance } = setup();
    await notifier.lowBalance('mainnet', 'low');
    advance(LOW_BALANCE_REPEAT_MS - 1);
    await notifier.lowBalance('mainnet', 'low');
    expect(sent).toHaveLength(1);
    advance(1);
    await notifier.lowBalance('mainnet', 'low');
    expect(sent).toHaveLength(2);
    notifier.balanceOk('mainnet');
    await notifier.lowBalance('mainnet', 'low');
    expect(sent).toHaveLength(3);
  });

  it('keeps clusters apart', async () => {
    const { sent, notifier } = setup();
    await notifier.error('devnet', 'boom');
    await notifier.error('testnet', 'boom');
    expect(sent).toHaveLength(2);
  });

  it('survives a Telegram failure', async () => {
    const { notifier } = setup();
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    await expect(notifier.send('hi')).resolves.toBeUndefined();
  });

  it('escapes HTML', () => {
    expect(escapeHtml('a<b>&c')).toBe('a&lt;b&gt;&amp;c');
  });
});

describe('sigmabuffer address', () => {
  it('is fixed per key', async () => {
    const a = await sigmabufferAddress('21VbD6sGvLyuvkwLZMTXnuYJmPiAWUBDkdeH68q2sPyT' as never);
    expect(a).toBe(await sigmabufferAddress('21VbD6sGvLyuvkwLZMTXnuYJmPiAWUBDkdeH68q2sPyT' as never));
    expect(a).not.toBe(await sigmabufferAddress('b1ueHzJnyya1EKZmCD33cSw3L5KZLNp177hJEmUS4oc' as never));
  });
});

describe('retrying RPC transport', async () => {
  const { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } = await import('@solana/kit');
  const { withRetries } = await import('../src/rpc.js');
  const httpError = (statusCode: number, headers = new Headers()) =>
    new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers, message: 'x', statusCode });

  it('retries 429s with backoff, honouring Retry-After, then succeeds', async () => {
    const waits: number[] = [];
    let calls = 0;
    const transport = withRetries((async () => {
      calls++;
      if (calls === 1) throw httpError(429, new Headers({ 'retry-after': '2' }));
      if (calls === 2) throw httpError(503);
      return 'ok';
    }) as never, async (ms) => void waits.push(ms));
    await expect(transport({ payload: {} } as never)).resolves.toBe('ok');
    expect(calls).toBe(3);
    expect(waits[0]).toBe(2000);
    expect(waits[1]).toBeGreaterThanOrEqual(1000);
  });

  it('gives up after a few attempts, and never retries other errors', async () => {
    let calls = 0;
    const always429 = withRetries((async () => {
      calls++;
      throw httpError(429);
    }) as never, async () => {});
    await expect(always429({ payload: {} } as never)).rejects.toThrow();
    expect(calls).toBe(6);

    calls = 0;
    const badRequest = withRetries((async () => {
      calls++;
      throw httpError(400);
    }) as never, async () => {});
    await expect(badRequest({ payload: {} } as never)).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe('roll summary', async () => {
  const { readFileSync } = await import('node:fs');
  const { Threshold, decodeStakeSet, stakeSetEntries, thresholdIndex } = await import('../src/epoch-stakes/index.js');
  const { topCount } = await import('../src/summary.js');

  it('matches the indices the program stored for mainnet epoch 1125', () => {
    const set = decodeStakeSet(new Uint8Array(readFileSync(new URL('./fixtures/mainnet-1125.bin', import.meta.url))))!;
    const list = { epoch: set.epoch, totalStake: set.totalStake, entries: stakeSetEntries(set) };
    expect(set.epoch).toBe(1125n);
    for (const t of [Threshold.Supermajority, Threshold.AlpenglowSlow, Threshold.AlpenglowFast]) {
      expect(topCount(list, t)).toBe(thresholdIndex(set, t) + 1);
    }
    expect([Threshold.Supermajority, Threshold.AlpenglowSlow, Threshold.AlpenglowFast].map((t) => topCount(list, t))).toEqual([74, 58, 131]);
  });
});

describe('isMethodNotFound', () => {
  it('recognizes JSON-RPC -32601 in the forms RPC clients throw', async () => {
    const { isMethodNotFound } = await import('../src/sigmabuffer.js');
    expect(isMethodNotFound(new Error('JSON-RPC error: The method does not exist / is not available (Method not found)'))).toBe(true);
    expect(isMethodNotFound({ context: { __code: -32601 } })).toBe(true);
    expect(isMethodNotFound(new Error('Transaction simulation failed'))).toBe(false);
  });
});

