/**
 * Telegram alerts, de-duplicated across runs.
 *
 * A cron job runs every half hour, so the same error or low balance would
 * otherwise page every half hour. Alert history lives in a small JSON file
 * (restored between GitHub Actions runs by the cache step):
 *
 * - an error alerts when it first appears, when its message changes, and
 *   again every `ERROR_REPEAT_MS` while it persists; the first good run after
 *   it says the cluster recovered;
 * - a low balance alerts at most once per `LOW_BALANCE_REPEAT_MS`.
 *
 * Rolls and deploys always alert: they happen once per epoch at most.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { TelegramConfig } from './config.js';

export const ERROR_REPEAT_MS = 6 * 60 * 60 * 1000;
export const LOW_BALANCE_REPEAT_MS = 24 * 60 * 60 * 1000;

type ClusterState = {
  /** The last error alerted, and when. Cleared by a good run. */
  error?: { message: string; at: number };
  /** When the last low-balance alert went out. */
  lowBalanceAt?: number;
};

export type AlertState = Record<string, ClusterState>;

export function loadState(path: string): AlertState {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as AlertState;
  } catch {
    return {};
  }
}

export function saveState(path: string, state: AlertState): void {
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
}

/** Escape text for Telegram's HTML parse mode. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class Notifier {
  constructor(
    private readonly telegram: TelegramConfig | undefined,
    readonly state: AlertState,
    private readonly now: () => number = Date.now,
  ) {}

  private cluster(name: string): ClusterState {
    return (this.state[name] ??= {});
  }

  /** Always sends. `html` is Telegram HTML: escape anything that isn't markup. */
  async send(html: string): Promise<void> {
    console.log(html.replace(/<[^>]+>/g, ''));
    if (!this.telegram) return;
    const { token, chatId, apiUrl } = this.telegram;
    try {
      const response = await fetch(`${apiUrl}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }),
      });
      if (!response.ok) console.error(`telegram: ${response.status} ${await response.text()}`);
    } catch (e) {
      // A Telegram outage must not fail the crank.
      console.error('telegram:', e);
    }
  }

  async error(cluster: string, message: string): Promise<void> {
    const state = this.cluster(cluster);
    const now = this.now();
    if (state.error && state.error.message === message && now - state.error.at < ERROR_REPEAT_MS) {
      console.error(`${cluster}: ${message} (already alerted)`);
      return;
    }
    state.error = { message, at: now };
    await this.send(`❌ <b>${escapeHtml(cluster)}</b>: epoch stakes crank failed\n<pre>${escapeHtml(message)}</pre>`);
  }

  /** A run finished without error: clears the error, saying so if one was alerted. */
  async ok(cluster: string): Promise<void> {
    const state = this.cluster(cluster);
    if (!state.error) return;
    delete state.error;
    await this.send(`✅ <b>${escapeHtml(cluster)}</b>: epoch stakes crank recovered`);
  }

  async lowBalance(cluster: string, html: string): Promise<void> {
    const state = this.cluster(cluster);
    const now = this.now();
    if (state.lowBalanceAt !== undefined && now - state.lowBalanceAt < LOW_BALANCE_REPEAT_MS) {
      console.log(`${cluster}: balance still low (already alerted)`);
      return;
    }
    state.lowBalanceAt = now;
    await this.send(html);
  }

  /** The balance is back above the threshold: the next drop alerts at once. */
  balanceOk(cluster: string): void {
    delete this.cluster(cluster).lowBalanceAt;
  }
}
