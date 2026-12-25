// e2e helper: leave an open buffer in the crank's sigmabuffer, as a run that died midway would.
import { SigmaBuffer } from '@blueshift-gg/sigmabuffer';
import { createSolanaRpc } from '@solana/kit';
import { loadConfig } from '../src/config.js';
import { sigmabufferAddress } from '../src/sigmabuffer.js';

const config = await loadConfig();
const cluster = config.clusters[0]!;
const sigma = new SigmaBuffer(await sigmabufferAddress(config.signer.address), { rpc: createSolanaRpc(cluster.rpcUrl), version: 0 });
const buffer = await sigma.write(new Uint8Array(3000).fill(7), { seed: 'epoch-stakes-leftover' }).send([config.signer]);
console.log(buffer.address);
