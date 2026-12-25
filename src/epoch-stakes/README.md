# Vendored epoch stakes SDK

A copy of `sdk/ts/src` from
[blueshift-gg/epoch-stakes-program](https://github.com/blueshift-gg/epoch-stakes-program)
(private, so it can't be installed in CI), without the `bin` crank. The only
local change: `EpochStakesClient.send` is public, so the crank can send its
own transactions (deploying the sigmabuffer, closing leftover buffers).

Refresh it by copying `sdk/ts/src` again and reapplying that change.
