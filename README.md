# Epoch stakes crank (retired)

[Afterglow](https://github.com/blueshift-gg/afterglow) now publishes epoch
stakes for each configured network. The GitHub Actions publisher has been
removed. The TypeScript implementation remains here for reference.

At cutover, check the last Actions run has finished and the old payer has
reclaimed its outstanding buffers. Remove unused Actions secrets. Monitor
each server listener for stale epoch data, publication errors and low payer
balance. The Telegram alerts from this workflow end with it.

## Development

```sh
npm test            # unit tests: config parsing, alert de-duplication
npm run typecheck
npm run e2e         # local validator (program cloned from devnet), mock Telegram:
                    # deploy, roll, leftover cleanup, rotation, alert counts
```

`src/epoch-stakes/` is a copy of the epoch stakes TypeScript SDK; see the README there.
