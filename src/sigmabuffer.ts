/**
 * The crank's own sigmabuffer: a tiny buffer program with the crank key
 * compiled in as its only writer, at an address derived from that key. Every
 * run finds it there, or deploys it the first time, so there is nothing to
 * configure per cluster.
 */
import { SigmaBuffer, getProgramDataAddress } from '@blueshift-gg/sigmabuffer';
import { type Address, type Instruction, type KeyPairSigner, createAddressWithSeed } from '@solana/kit';
import {
  LOADER_V3_PROGRAM_ADDRESS,
  getDeployWithMaxDataLenInstruction,
  getInitializeBufferInstruction,
  getWriteInstruction,
} from '@solana-program/loader-v3';
import { getCreateAccountWithSeedInstruction } from '@solana-program/system';
import type { EpochStakesClient } from './epoch-stakes/index.js';

/** Seed of the program's address, from the crank key and the loader. */
export const SIGMABUFFER_PROGRAM_SEED = 'epoch-stakes-sigmabuffer';
/** Loader-v3 layout sizes. */
const LOADER_BUFFER_HEADER = 37;
const LOADER_PROGRAM_SIZE = 36;
/** Buffer closes per transaction. */
const CLOSES_PER_TX = 10;

export function sigmabufferAddress(authority: Address): Promise<Address> {
  return createAddressWithSeed({ baseAddress: authority, programAddress: LOADER_V3_PROGRAM_ADDRESS, seed: SIGMABUFFER_PROGRAM_SEED });
}

export type SigmabufferStatus = { program: Address; deployed?: string };

/**
 * The crank's sigmabuffer on this cluster, deploying it first if it isn't
 * there. Refuses to use whatever else might sit at the address.
 */
export async function ensureSigmabuffer(client: EpochStakesClient, signer: KeyPairSigner): Promise<SigmabufferStatus> {
  const program = await sigmabufferAddress(signer.address);
  const programData = await getProgramDataAddress(program);
  const [programAccount, dataAccount] = await fetchMany(client, [program, programData]);

  if (!programAccount) {
    const signature = await client.send(await deployInstructions(client, signer, program, programData));
    return { program, deployed: signature };
  }
  if (!dataAccount || SigmaBuffer.authority(dataAccount) !== signer.address) {
    throw new Error(`${program} is not a sigmabuffer with ${signer.address} as its authority`);
  }
  return { program };
}

/** Create the loader's buffer, write the bytecode, create the program account and deploy, in one transaction. */
async function deployInstructions(client: EpochStakesClient, signer: KeyPairSigner, program: Address, programData: Address): Promise<Instruction[]> {
  const elf = SigmaBuffer.bytecode(signer.address);
  const bufferSeed = `deploy-${Date.now().toString(36)}`;
  const buffer = await createAddressWithSeed({ baseAddress: signer.address, programAddress: LOADER_V3_PROGRAM_ADDRESS, seed: bufferSeed });
  const rent = (space: number) => client.rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
  const create = async (address: Address, seed: string, space: number) =>
    getCreateAccountWithSeedInstruction({
      payer: signer,
      newAccount: address,
      base: signer.address,
      seed,
      amount: await rent(space),
      space: BigInt(space),
      programAddress: LOADER_V3_PROGRAM_ADDRESS,
    });

  return [
    await create(buffer, bufferSeed, LOADER_BUFFER_HEADER + elf.length),
    getInitializeBufferInstruction({ sourceAccount: buffer, bufferAuthority: signer.address }),
    getWriteInstruction({ bufferAccount: buffer, bufferAuthority: signer, offset: 0, bytes: elf }),
    await create(program, SIGMABUFFER_PROGRAM_SEED, LOADER_PROGRAM_SIZE),
    // The crank key keeps the upgrade authority, so it can close the program
    // later and take back the deposit.
    getDeployWithMaxDataLenInstruction({
      payerAccount: signer,
      programDataAccount: programData,
      programAccount: program,
      bufferAccount: buffer,
      authority: signer,
      maxDataLen: BigInt(elf.length),
    }),
  ];
}

/**
 * Close every account the sigmabuffer owns: buffers left by runs that died
 * midway. Their rent goes back to the crank key. Returns how many were closed
 * and the lamports they held.
 */
export async function closeLeftoverBuffers(
  client: EpochStakesClient,
  signer: KeyPairSigner,
  program: Address,
): Promise<{ closed: number; lamports: bigint; skipped?: boolean }> {
  const sigma = new SigmaBuffer(program, { rpc: client.rpc });
  let leftovers: Awaited<ReturnType<SigmaBuffer['list']>>;
  try {
    leftovers = await sigma.list(signer.address);
  } catch (err) {
    // Listing scans with getProgramAccounts, which some RPCs (edgenet's public
    // one) don't serve. Cleanup is housekeeping: skip it rather than fail.
    if (isMethodNotFound(err)) return { closed: 0, lamports: 0n, skipped: true };
    throw err;
  }
  for (let i = 0; i < leftovers.length; i += CLOSES_PER_TX) {
    const batch = leftovers.slice(i, i + CLOSES_PER_TX).map((b) => b.address);
    await client.send(sigma.close(...batch).instructions([signer]));
  }
  return { closed: leftovers.length, lamports: leftovers.reduce((sum, b) => sum + b.deposit, 0n) };
}

async function fetchMany(client: EpochStakesClient, addresses: Address[]): Promise<(Uint8Array | null)[]> {
  const { value } = await client.rpc.getMultipleAccounts(addresses, { encoding: 'base64', commitment: 'confirmed' }).send();
  return value.map((account) => (account ? new Uint8Array(Buffer.from(account.data[0], 'base64')) : null));
}

/** JSON-RPC -32601: the node doesn't offer this method. */
export function isMethodNotFound(err: unknown): boolean {
  const e = err as { context?: { __code?: number }; code?: number; message?: string } | undefined;
  return e?.context?.__code === -32601 || e?.code === -32601 || /method not found|method does not exist/i.test(String(e?.message ?? err));
}
