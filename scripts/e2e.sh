#!/usr/bin/env bash
# End-to-end test against a local validator with short epochs. The epoch
# stakes program is cloned from devnet; Telegram is a local mock.
#
#   run 1 (epoch E):   deploys the sigmabuffer, rolls E, alerts deploy + roll
#                      + low balance (the threshold is set above the balance)
#   (a leftover buffer is planted, as a crashed run would leave)
#   run 2 (epoch E+1): closes the leftover, rolls E+1 with E rotated into
#                      `previous`; the low balance is not alerted again
#   run 3 (same epoch): nothing to do, no alerts
set -euo pipefail
cd "$(dirname "$0")/.."

WORK=$(mktemp -d)
RPC_PORT=${E2E_RPC_PORT:-18899}
TG_PORT=$((RPC_PORT + 50))
export CLUSTERS=localnet LOCALNET_RPC_URL=http://127.0.0.1:$RPC_PORT
export CRANK_KEYPAIR="$WORK/crank.json" STATE_FILE="$WORK/state.json"
export TELEGRAM_BOT_TOKEN=test TELEGRAM_CHAT_ID=@test TELEGRAM_API_URL=http://127.0.0.1:$TG_PORT
export LOCALNET_LOW_BALANCE_SOL=1000
MESSAGES="$WORK/messages.jsonl"
touch "$MESSAGES"

if curl -s -o /dev/null "$LOCALNET_RPC_URL"; then
  echo "port $RPC_PORT is already in use; set E2E_RPC_PORT" >&2
  exit 1
fi
solana-keygen new --no-bip39-passphrase -s -o "$CRANK_KEYPAIR" >/dev/null
CRANK=$(solana-keygen pubkey "$CRANK_KEYPAIR")

solana-test-validator --reset --quiet --ledger "$WORK/ledger" --slots-per-epoch 64 \
  --rpc-port "$RPC_PORT" --faucet-port $((RPC_PORT + 2)) --gossip-port $((RPC_PORT + 3)) \
  --dynamic-port-range $((RPC_PORT + 10))-$((RPC_PORT + 40)) \
  --url https://api.devnet.solana.com --clone-upgradeable-program Stakes3chUwJJn6hX3Ts5oBP9nJCjd6HRRLyFa1mzYH \
  >"$WORK/validator.log" 2>&1 &
VALIDATOR=$!
node scripts/telegram-mock.mjs "$MESSAGES" "$TG_PORT" &
MOCK=$!
cleanup() {
  local status=$?
  kill "$VALIDATOR" "$MOCK" 2>/dev/null
  wait "$VALIDATOR" "$MOCK" 2>/dev/null || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

for _ in $(seq 60); do solana -u "$LOCALNET_RPC_URL" cluster-version >/dev/null 2>&1 && break; sleep 1; done
solana -u "$LOCALNET_RPC_URL" airdrop 100 "$CRANK" >/dev/null

epoch() { solana -u "$LOCALNET_RPC_URL" epoch-info --output json | python3 -c 'import json,sys; print(json.load(sys.stdin)["epoch"])'; }
next_epoch() { local e; e=$(epoch); while [ "$(epoch)" -le "$e" ]; do sleep 2; done; sleep 2; }
crank() { npx -s tsx src/main.ts; }
# Each alert's first line, without Telegram's HTML tags.
messages() { python3 -c 'import json,re,sys; [print(re.sub("<[^>]+>", "", json.loads(l)["text"]).split("\n")[0]) for l in open(sys.argv[1])]' "$MESSAGES"; }
expect_messages() {  # expect_messages <count> <pattern>...
  local count=$1; shift
  [ "$(wc -l <"$MESSAGES" | tr -d ' ')" = "$count" ] || { echo "expected $count alerts, got:"; messages; exit 1; }
  for pattern in "$@"; do messages | grep -q "$pattern" || { echo "no alert matching '$pattern' in:"; messages; exit 1; }; done
}

next_epoch
E=$(epoch)
echo "== run 1, epoch $E"
crank
expect_messages 3 "deployed the crank's sigmabuffer" "rolled epoch stakes to epoch $E" "crank balance is low"

echo "== plant a leftover buffer"
LEFTOVER=$(npx -s tsx scripts/leave-buffer.ts)
solana -u "$LOCALNET_RPC_URL" account "$LEFTOVER" >/dev/null

next_epoch
E2=$(epoch)
echo "== run 2, epoch $E2"
crank | tee "$WORK/run2.log"
grep -q "closed 1 leftover buffer" "$WORK/run2.log"
if solana -u "$LOCALNET_RPC_URL" account "$LEFTOVER" >/dev/null 2>&1; then echo "leftover buffer still open"; exit 1; fi
expect_messages 4 "rolled epoch stakes to epoch $E2"

echo "== run 3, epoch $(epoch)"
crank | tee "$WORK/run3.log"
grep -q "up to date" "$WORK/run3.log"
expect_messages 4

echo "== check state accounts"
(cd "$WORK" && solana -u "$LOCALNET_RPC_URL" account 9rWmn3hLqDRk1o336UPsqCi7hsBys2mAdRcDtMPWDQVa --output-file cur.bin >/dev/null \
  && solana -u "$LOCALNET_RPC_URL" account 526DWBGBhZJDnsXDNJGHsroXbtQ9TN82WCNLZN4efk7Y --output-file prev.bin >/dev/null)
python3 - "$WORK/cur.bin" "$WORK/prev.bin" "$E" "$E2" <<'PY'
import struct, sys
cur, prev = open(sys.argv[1], "rb").read(), open(sys.argv[2], "rb").read()
e, e2 = int(sys.argv[3]), int(sys.argv[4])
ce, ct, cn = struct.unpack_from("<QQH", cur)
pe, pt, pn = struct.unpack_from("<QQH", prev)
assert ce == e2 and cn >= 1, (ce, cn)
assert sum(struct.unpack_from(f"<{cn}Q", cur, 24)) == ct
if e2 == e + 1:
    assert pe == e and pn >= 1, (pe, pn)
print(f"current epoch {ce} ({cn} entries), previous epoch {pe}")
PY
echo "== all alerts"
messages
echo "== e2e passed"
