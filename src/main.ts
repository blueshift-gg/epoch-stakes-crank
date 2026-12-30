/**
 * One pass over every configured cluster:
 *
 * 1. skip the cluster if the epoch stakes program isn't deployed there;
 * 2. find the crank's sigmabuffer, deploying it the first time;
 * 3. close any buffers a crashed run left behind, refunding their rent;
 * 4. if `current` is behind the clock epoch: quote this epoch's stakes, grow
 *    the state accounts if needed, upload the list to a sigmabuffer buffer,
 *    `update` from it and close the buffer;
 * 5. alert on Telegram when the set rolls, when the balance runs low, or
 *    when anything fails.
 *
 * Exits non-zero if any cluster failed, so the GitHub Actions run shows red.
 */
import { type Address, createSolanaRpcSubscriptions, type KeyPairSigner } from '@solana/kit';
import { type ClusterConfig, LAMPORTS_PER_SOL, loadConfig } from './config.js';
import { EpochStakesClient, PROGRAM_ADDRESS, type StakeList, Threshold } from './epoch-stakes/index.js';
import { Notifier, escapeHtml, loadState, saveState } from './notify.js';
import { publish } from './publish.js';
import { createRetryingRpc } from './rpc.js';
import { topCount } from './summary.js';
import { closeLeftoverBuffers, ensureSigmabuffer } from './sigmabuffer.js';

/** Lamports as SOL, to 4 decimals. */
export function sol(lamports: bigint): string {
  return (Number(lamports) / Number(LAMPORTS_PER_SOL)).toFixed(4);
}

/** Whole SOL with thousands separators. */
function wholeSol(lamports: bigint): string {
  return (lamports / LAMPORTS_PER_SOL).toLocaleString('en-US');
}

/** An error's message and its causes, which carry the RPC or program error. */
export function describe(e: unknown): string {
  const parts: string[] = [];
  for (let cause: unknown = e, depth = 0; cause !== undefined && depth < 5; depth++) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (!parts.includes(message)) parts.push(message);
    const logs = (cause as { context?: { logs?: string[] } })?.context?.logs;
    if (logs?.length) parts.push(...logs.slice(-8));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return parts.join('\n').slice(0, 3000);
}

type RollOutcome = { kind: 'upToDate'; epoch: bigint } | { kind: 'updated'; list: StakeList; signature: string };

/** Roll `current` to the clock epoch if it's behind: build the list, grow the accounts if needed, publish. */
async function rollIfBehind(client: EpochStakesClient, signer: KeyPairSigner, program: Address): Promise<RollOutcome> {
  const { epoch } = await client.rpc.getEpochInfo({ commitment: 'confirmed' }).send();
  const { current } = await client.fetch();
  if (current && current.epoch >= epoch) return { kind: 'upToDate', epoch: current.epoch };
  const list = await client.buildList();
  await client.ensureCapacity(list.entries.length);
  const result = await publish(client, signer, program, list);
  return result.kind === 'updated'
    ? { kind: 'updated', list, signature: result.signature }
    : { kind: 'upToDate', epoch: list.epoch };
}

async function crankCluster(cluster: ClusterConfig, signer: KeyPairSigner, notifier: Notifier): Promise<void> {
  const name = escapeHtml(cluster.name);
  const client = new EpochStakesClient({
    rpc: createRetryingRpc(cluster.rpcUrl),
    rpcSubscriptions: createSolanaRpcSubscriptions(cluster.wsUrl),
    payer: signer,
    priorityFee: cluster.priorityFee,
  });
  const link = (signature: string) => (cluster.explorerTx ? `<a href="${cluster.explorerTx(signature)}">tx</a>` : `<code>${signature}</code>`);
  const balance = async () => (await client.rpc.getBalance(signer.address, { commitment: 'confirmed' }).send()).value;

  const { value: programAccount } = await client.rpc.getAccountInfo(PROGRAM_ADDRESS, { encoding: 'base64' }).send();
  if (!programAccount) {
    console.log(`${cluster.name}: the epoch stakes program isn't deployed here; skipping`);
    return;
  }

  try {
    const sigma = await ensureSigmabuffer(client, signer);
    if (sigma.deployed) {
      await notifier.send(`🛠 <b>${name}</b>: deployed the crank's sigmabuffer <code>${sigma.program}</code> (${link(sigma.deployed)})`);
    }

    const leftovers = await closeLeftoverBuffers(client, signer, sigma.program);
    if (leftovers.skipped) console.log(`${cluster.name}: RPC has no getProgramAccounts; skipped leftover-buffer cleanup`);
    if (leftovers.closed) console.log(`${cluster.name}: closed ${leftovers.closed} leftover buffer(s), refunding ${sol(leftovers.lamports)} SOL`);

    const outcome = await rollIfBehind(client, signer, sigma.program);
    if (outcome.kind === 'upToDate') {
      console.log(`${cluster.name}: up to date at epoch ${outcome.epoch}`);
    } else {
      // From the list just published, which the program checked exactly: reading
      // the account back could hit a node that hasn't seen the update yet.
      const { list } = outcome;
      const top = (t: Threshold) => `top ${topCount(list, t)}`;
      await notifier.send(
        `🔄 <b>${name}</b>: rolled epoch stakes to epoch <b>${list.epoch}</b> (${link(outcome.signature)})\n` +
          `${list.entries.length} validators, ${wholeSol(list.totalStake)} SOL staked\n` +
          `>2/3: ${top(Threshold.Supermajority)} · 60%: ${top(Threshold.AlpenglowSlow)} · 80%: ${top(Threshold.AlpenglowFast)}`,
      );
    }
  } finally {
    // Checked after the work, failed or not, since that is what spends SOL.
    const lamports = await balance().catch(() => undefined);
    if (lamports !== undefined && lamports < cluster.lowBalance) {
      await notifier.lowBalance(
        cluster.name,
        `⚠️ <b>${name}</b>: crank balance is low: <b>${sol(lamports)} SOL</b> (alert below ${sol(cluster.lowBalance)})\n` +
          `Top up <code>${signer.address}</code>`,
      );
    } else if (lamports !== undefined) {
      notifier.balanceOk(cluster.name);
    }
  }
}

async function main(): Promise<number> {
  const config = await loadConfig();
  const notifier = new Notifier(config.telegram, loadState(config.stateFile));
  console.log(`crank ${config.signer.address} on ${config.clusters.map((c) => c.name).join(', ')}`);
  if (!config.telegram) console.log('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set: alerts go to the log only');

  let failed = false;
  for (const cluster of config.clusters) {
    try {
      await crankCluster(cluster, config.signer, notifier);
      await notifier.ok(cluster.name);
    } catch (e) {
      failed = true;
      await notifier.error(cluster.name, describe(e));
    }
  }
  saveState(config.stateFile, notifier.state);
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    // Bad configuration: nothing ran, so there is no cluster to alert for.
    console.error(describe(e));
    process.exit(1);
  },
);
