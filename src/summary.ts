import { type StakeList, type Threshold, meetsThreshold } from './epoch-stakes/index.js';

/**
 * How many top validators reach `threshold`: the program's stored index plus
 * one, computed with the same integer math from a list it accepted.
 */
export function topCount(list: StakeList, threshold: Threshold): number {
  let sum = 0n;
  for (let i = 0; i < list.entries.length; i++) {
    sum += list.entries[i].stake;
    if (meetsThreshold(threshold, sum, list.totalStake)) return i + 1;
  }
  return list.entries.length;
}
