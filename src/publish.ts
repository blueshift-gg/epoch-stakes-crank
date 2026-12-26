/**
 * Publish this epoch's stake set: upload the address list to a sigmabuffer
 * buffer, then `update` from it and close it in one transaction.
 *
 * The upload goes through the sigmabuffer SDK, which is built for flaky,
 * load-balanced RPCs: the first chunk rides in the transaction that creates
 * the buffer, and afterwards it reads the buffer back and resends whatever
 * hasn't landed. A node a slot or two behind can't sink the run.
 */
import { SigmaBuffer } from '@blueshift-gg/sigmabuffer';
import { type Address, type KeyPairSigner, type Signature, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, isSolanaError } from '@solana/kit';
import { getSetComputeUnitLimitInstruction } from '@solana-program/compute-budget';
import {
  EPOCH_STAKES_PROGRAM_ERROR__ALREADY_UPDATED,
  type EpochStakesClient,
  type StakeList,
  encodeAddresses,
  getUpdateInstruction,
  updateComputeUnits,
} from './epoch-stakes/index.js';

/** Tries at the update: a lagging node can briefly see the buffer incomplete. */
const UPDATE_ATTEMPTS = 4;
const UPDATE_RETRY_MS = 3_000;

export type PublishOutcome = { kind: 'updated'; signature: Signature } | { kind: 'upToDate' };

/** The buffer for `epoch`'s list. A run that died midway leaves it where the next run carries on. */
export function bufferSeed(epoch: bigint): string {
  return `epoch-stakes-${epoch}`;
}

export async function publish(
  client: EpochStakesClient,
  signer: KeyPairSigner,
  program: Address,
  list: StakeList,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
): Promise<PublishOutcome> {
  const sigma = new SigmaBuffer(program, { rpc: client.rpc, version: 1 });
  const buffer = await sigma.write(encodeAddresses(list.entries), { seed: bufferSeed(list.epoch) }).send([signer]);

  // `update` and the close in one transaction: the set lands and the rent
  // comes back together, or neither happens and the buffer waits for a retry.
  const instructions = [
    getSetComputeUnitLimitInstruction({ units: updateComputeUnits(list.entries.length) + 5_000 }),
    getUpdateInstruction({ addressList: buffer.address, offset: 0 }),
    ...sigma.close(buffer.address).instructions([signer]),
  ];
  for (let attempt = 1; ; attempt++) {
    try {
      return { kind: 'updated', signature: await client.send(instructions) };
    } catch (e) {
      if (hasCustomError(e, EPOCH_STAKES_PROGRAM_ERROR__ALREADY_UPDATED)) {
        // Someone else rolled it first: just take the deposit back.
        await client.send(sigma.close(buffer.address).instructions([signer]));
        return { kind: 'upToDate' };
      }
      if (attempt >= UPDATE_ATTEMPTS) throw e;
      await sleep(UPDATE_RETRY_MS);
    }
  }
}

/** Whether `e` or any of its causes is custom program error `code`. */
export function hasCustomError(e: unknown, code: number): boolean {
  for (let cause: unknown = e, depth = 0; cause && depth < 10; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (isSolanaError(cause, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM) && cause.context.code === code) return true;
  }
  return false;
}
