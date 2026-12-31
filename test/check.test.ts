import { describe, expect, it } from 'vitest';
import { checkCluster, graceMs, outOfSync, readEpoch, slotMsFrom } from '../src/check.js';

const mainnet = { slotsInEpoch: 432_000, slotMs: 400 };
const edgenet = { slotsInEpoch: 9_000, slotMs: 190 };

describe('graceMs', () => {
  it('is 10 minutes for long epochs', () => {
    expect(graceMs(mainnet.slotsInEpoch, mainnet.slotMs)).toBe(600_000);
  });
  it('is a third of the epoch when that is shorter', () => {
    expect(graceMs(edgenet.slotsInEpoch, edgenet.slotMs)).toBe(570_000);
  });
});

describe('outOfSync', () => {
  it('is in sync when current holds the clock epoch', () => {
    expect(outOfSync({ clockEpoch: 900, currentEpoch: 900, slotIndex: 400_000, ...mainnet })).toBe(false);
  });
  it('is in sync when current is ahead (a racing read)', () => {
    expect(outOfSync({ clockEpoch: 900, currentEpoch: 901, slotIndex: 0, ...mainnet })).toBe(false);
  });
  it('is in sync just after the boundary, within the grace', () => {
    // 1,000 slots of 400 ms: 400 s into the epoch, under 600 s.
    expect(outOfSync({ clockEpoch: 900, currentEpoch: 899, slotIndex: 1_000, ...mainnet })).toBe(false);
  });
  it('is out of sync once the grace has passed', () => {
    // 1,600 slots of 400 ms: 640 s into the epoch.
    expect(outOfSync({ clockEpoch: 900, currentEpoch: 899, slotIndex: 1_600, ...mainnet })).toBe(true);
  });
  it('uses the short grace on edgenet', () => {
    // 3,100 slots of 190 ms: 589 s, past edgenet's 570 s.
    expect(outOfSync({ clockEpoch: 372, currentEpoch: 371, slotIndex: 2_900, ...edgenet })).toBe(false);
    expect(outOfSync({ clockEpoch: 372, currentEpoch: 371, slotIndex: 3_100, ...edgenet })).toBe(true);
  });
  it('is out of sync when current is several epochs behind, whatever the slot', () => {
    expect(outOfSync({ clockEpoch: 372, currentEpoch: 369, slotIndex: 0, ...edgenet })).toBe(true);
  });
});

describe('slotMsFrom', () => {
  it('averages the samples, clamped to 100..1000 ms', () => {
    expect(slotMsFrom([{ numSlots: 150, samplePeriodSecs: 60 }, { numSlots: 150, samplePeriodSecs: 60 }])).toBe(400);
    expect(slotMsFrom([{ numSlots: 6000, samplePeriodSecs: 60 }])).toBe(100);
    expect(slotMsFrom([{ numSlots: 10, samplePeriodSecs: 60 }])).toBe(1000);
  });
  it('is 400 ms without samples', () => {
    expect(slotMsFrom([])).toBe(400);
    expect(slotMsFrom([{ numSlots: 0, samplePeriodSecs: 60 }])).toBe(400);
  });
});

describe('readEpoch', () => {
  it('reads the first 8 bytes as a little-endian u64', () => {
    const data = new Uint8Array(24);
    data[0] = 0x74;
    data[1] = 0x01; // 372
    expect(readEpoch(Buffer.from(data).toString('base64'))).toBe(372n);
  });
  it('refuses data shorter than 8 bytes', () => {
    expect(() => readEpoch(Buffer.from([1, 2, 3]).toString('base64'))).toThrow(/8 bytes/);
  });
});

describe('checkCluster', () => {
  it('never reports the RPC URL, even a malformed one (it may carry an API key)', async () => {
    const r = await checkCluster('mainnet', 'not a url?api-key=SECRET123');
    expect(r.ok).toBe(false);
    expect(r.line).toContain('mainnet');
    expect(r.line).not.toContain('SECRET123');
  });
});
