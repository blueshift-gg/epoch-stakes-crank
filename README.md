# Epoch stakes crank

Keeps the [epoch stakes program](https://github.com/blueshift-gg/epoch-stakes-program)
(`Stakes3chUwJJn6hX3Ts5oBP9nJCjd6HRRLyFa1mzYH`) current. You configure one keypair, and the crank
pings Telegram when it rolls a stake set, when its balance runs low, and when anything fails.

**In production the sets are published by epoch-stakes-service**, one pod per network in the
cluster (see the program repo's `docs/service-setup.md`). This repo's GitHub Actions job no longer
cranks: `check.yml` runs every 10 minutes, holds no key, and proves every network is in sync. For
each cluster it compares the clock epoch with `current`'s; behind is fine for min(10 minutes, a
third of the epoch) after a boundary. Past that, or when a cluster can't be checked, the run fails
(GitHub emails on a failed scheduled run) and, with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`
set, alerts. Its other secrets are the optional `<CLUSTER>_RPC_URL`s. Run it locally with
`npm run -s check`. GitHub pauses schedules in a public repo after 60 days without activity; a
keepalive job in the same workflow re-enables it daily, which resets that clock.

The crank below still runs from a terminal or a crontab, for example to set up a key's
sigmabuffer (`ensureSigmabuffer`) before a service uses it.

## What each run does

For each cluster, in turn:

1. **Skips the cluster** if the epoch stakes program isn't deployed there.
2. **Finds the crank's sigmabuffer.** This is a tiny buffer program
   ([sigmabuffer](https://www.npmjs.com/package/@blueshift-gg/sigmabuffer)) with the crank key
   compiled in as its only writer. It lives at an address derived from the crank key (seed
   `epoch-stakes-sigmabuffer`), so the first run deploys it and later runs find it. That
   deploy is one transaction costing about 0.006 SOL. The crank key stays its upgrade
   authority, so it can close the program later to get the deposit back.
3. **Closes leftover buffers** from runs that died midway, refunding their rent.
4. **Rolls the stake set if `current` is behind the clock epoch.** It quotes every staked vote
   account's exact epoch stake from the program, grows the state accounts if the set has grown,
   uploads the ordered address list to a sigmabuffer buffer, calls `update`, and closes the
   buffer to refund its rent. Otherwise it only reads.
5. **Alerts on Telegram:**
   - 🔄 a stake set rolled: epoch, validator count, total stake, and how many top validators
     reach >2/3, 60% and 80%;
   - 🛠 the sigmabuffer was deployed;
   - ⚠️ the crank's balance is below the threshold: at most once a day per cluster, and at
     once again after a top-up and a new drop;
   - ❌ a run failed: when the error first appears or changes, then every 6 hours while it
     persists, followed by ✅ when the cluster recovers.

The alert history is kept in `.crank-state.json`, which the workflow carries between runs in
the Actions cache. If any cluster fails, the run exits non-zero, so the run shows red in
Actions.

## Setup

1. **Create the crank key.** It only needs to hold SOL; nothing else depends on it.

   ```sh
   solana-keygen new -o crank.json
   ```

2. **Fund it on each cluster.** About 1 SOL each is plenty. The first mainnet run needs
   roughly:
   - 0.4 SOL for the two state accounts, if nobody has created them yet;
   - 0.15 SOL for the upload buffer, refunded in the same run;
   - 0.006 SOL for the sigmabuffer.

   After that, each epoch costs well under 0.001 SOL in fees.

3. **Create a Telegram bot.** Message [@BotFather](https://t.me/BotFather), send `/newbot`, and
   keep the token. Then pick where alerts go:
   - **Yourself:** send your bot any message, then open
     `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `message.chat.id`.
   - **A group:** add the bot to the group, send a message there, and copy the (negative)
     `chat.id` from the same page.
   - **A channel:** add the bot as an admin, and use `@channelname`.

4. **Give it the key and secrets** as environment variables (below):

   | Secret | |
   |---|---|
   | `CRANK_KEYPAIR` | required: the contents of `crank.json` (a JSON byte array) |
   | `TELEGRAM_BOT_TOKEN` | the bot token |
   | `TELEGRAM_CHAT_ID` | the chat id or `@channelname` |
   | `MAINNET_RPC_URL`, `DEVNET_RPC_URL`, `TESTNET_RPC_URL` | optional private RPCs; the public ones work, but a paid mainnet RPC is more reliable |

   Optional variables, on the Variables tab:

   | Variable | Default | |
   |---|---|---|
   | `CLUSTERS` | `mainnet,devnet,testnet,edgenet` | which clusters to crank |
   | `LOW_BALANCE_SOL`, `MAINNET_LOW_BALANCE_SOL`, ... | `0.5` | alert below this balance |
   | `PRIORITY_FEE`, `MAINNET_PRIORITY_FEE`, ... | none | micro-lamports per compute unit; transactions are v1, so each pays this times its compute unit limit, as a flat fee |

5. **Run it** with `npm run -s crank`, or from a crontab. Never alongside
   epoch-stakes-service with the same key on the same network: two cranks would share the
   sigmabuffer.

## Run it anywhere else

The same code runs from any crontab or terminal:

```sh
npm ci
CRANK_KEYPAIR=~/crank.json TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... npm run crank
```

`CRANK_KEYPAIR` takes a keypair file's path, its contents, or a base58 secret key. Any other
cluster name in `CLUSTERS` works if you give it `<NAME>_RPC_URL`, as the e2e test does with
`localnet`.

## Security

The crank key only holds SOL. If it leaked, the worst anyone could do is take that SOL, and
upgrade or close the crank's own sigmabuffer. The epoch stakes program checks every update
against the runtime's own stake data, so nobody can publish a wrong stake set with it, or
with any other key. The workflow pins every action to a commit SHA, so a moved tag can't run
new code that has the key.

## Development

```sh
npm test            # unit tests: config parsing, alert de-duplication
npm run typecheck
npm run e2e         # local validator (program cloned from devnet), mock Telegram:
                    # deploy, roll, leftover cleanup, rotation, alert counts
```

`src/epoch-stakes/` is a copy of the epoch stakes TypeScript SDK; see the README there.
