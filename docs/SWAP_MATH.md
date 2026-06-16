# Stable-fee SwapMath: fee-on-output derivation

This document derives the SELL-direction (fee-on-output) math added to `SwapMath.computeSwapStep` and analyzes its
rounding. The BUY direction is unchanged from vanilla Uniswap V3 (fee-on-input) and is reproduced verbatim, so it is
not re-derived here.

## Conventions

- Token ordering is vanilla (address-sorted). The pool records which slot is the stablecoin via the immutable
  `stableIsToken0`. Let `stable` be that token and `rwa` the other.
- `BUY`  = buying RWA (stable in, RWA out). Fee on **input** (stable). `feeOnOutput == false`.
- `SELL` = selling RWA (RWA in, stable out). Fee on **output** (stable). `feeOnOutput == true`.
- In curve terms the pool computes `buyingRWA = (zeroForOne == stableIsToken0)` and `feeOnOutput = !buyingRWA`.
- `f = feePips / 1e6` is the fee rate (e.g. `3000 pips = 0.30%`).
- All amounts are non-negative integers. `ceil(x)` denotes integer ceiling division.

In both directions the fee is denominated in the stablecoin. In BUY the stable is the input, so the vanilla
input-side fee is already stable. In SELL the stable is the output, so we move the fee carve to the output. The
resulting fee always accrues into the stablecoin's `feeGrowthGlobal` slot; the RWA slot never grows.

## SELL, exact input (`amountRemaining = A` RWA, `A > 0`)

1. The **full** RWA input enters the curve (no fee carved from the input). The curve consumes `amountIn` RWA and
   produces a gross stable amount `g = amountOut_gross` via the standard constant-product step.
2. The fee is skimmed from the gross output:

   ```
   feeAmount = ceil(g * feePips / 1e6)          // round UP, favors LPs
   amountOut = g - feeAmount                      // exact subtraction, feeAmount <= g
   ```

3. `amountIn` is the RWA consumed by the curve (unchanged; no fee on the RWA side).

Effective rate to the user: `amountOut / g = 1 - ceil(g*f)/g ≈ 1 - f`, matching the intended fee rate on the
stable leg.

### Partial fill

If the price target is not reached, the entire input is consumed (`amountIn == A`) and `g` is whatever the curve
produced for that input. The fee is still `ceil(g*f)` on that gross `g`. The pool loop then terminates because the
input is exhausted.

## SELL, exact output (`amountRemaining = -N`, net stable `N` desired, `N > 0`)

The user wants to *receive* exactly `N` net stable. The curve must therefore produce a grossed-up output so that,
after the fee carve, exactly `N` remains:

```
grossOut = ceil(N * 1e6 / (1e6 - feePips))      // round UP
```

The curve targets `grossOut` as the output. After the curve resolves the next price and the gross output `g`:

```
if (g > grossOut) g = grossOut                    // never over-produce
feeAmount = ceil(g * feePips / 1e6)
amountOut = g - feeAmount                          // == N when fully served
```

### Why `amountOut == N` when fully served

With `M = 1e6`:

```
grossOut = ceil(N*M / (M - f))                  >= N*M/(M-f)
amountOut = grossOut - ceil(grossOut*f/M) = floor(grossOut*(M-f)/M)
```

Because `grossOut >= N*M/(M-f)`, we have `grossOut*(M-f)/M >= N`, and the construction guarantees the floor lands
exactly on `N` (verified numerically across the unit-test matrix, e.g. `N=100, f=3000 → grossOut=101, fee=1,
net=100`; `N=1e8, f=3000 → grossOut=100300903, fee=300903, net=1e8`). Equivalently `feeAmount == grossOut - N`,
which matches the spec's `fee = grossOut - requestedOutput`.

### Partial fill

If the curve hits the price target before producing `grossOut`, `g < grossOut`. We do **not** cap to `grossOut`
in that case (the `if (g > grossOut)` guard is a no-op), the fee is `ceil(g*f)` on the actual gross, and the pool
loop continues to the next tick with the remaining (still negative) output budget.

## Rounding analysis

| Quantity                | Direction | Justification                                                        |
|-------------------------|-----------|---------------------------------------------------------------------|
| `feeAmount` (BUY)       | up        | vanilla `mulDivRoundingUp(amountIn, feePips, 1e6 - feePips)`         |
| `feeAmount` (SELL)      | up        | `mulDivRoundingUp(g, feePips, 1e6)` — favors LPs                     |
| `grossOut` (SELL exact-out) | up    | `mulDivRoundingUp(N, 1e6, 1e6 - feePips)` — ensures user gets ≥ `N`  |
| `amountOut = g - fee`   | exact     | integer subtraction, `fee <= g` by construction                     |
| curve `amountIn/Out`    | vanilla   | `SqrtPriceMath` rounding is unchanged from upstream                  |

All fee multiplications/divisions use `FullMath.mulDiv` / `mulDivRoundingUp` (512-bit intermediates), so there is
no overflow for any `uint256` inputs.

## Edge cases (all unit-tested)

- `amountOut == 0` (zero-liquidity step or rounding to zero) ⇒ `feeAmount = 0`.
- `liquidity == 0` ⇒ `amountIn = amountOut = feeAmount = 0`.
- `feePips == 0` ⇒ `feeAmount = 0`, `amountOut == g`.
- Price-target-capped partial fills in both exact-in and exact-out.

## Solvency note

On a SELL the pool retains `feeAmount` stable beyond what the curve "spent" (the user receives `net = g - fee`,
not `g`). That retained stable is exactly the LP/protocol fee and is distributed via `feeGrowthGlobal0X128` /
`protocolFees.token0`. The pool's stable balance therefore always covers the curve reserve plus accrued fees,
preserving the `tokensOwed0` solvency invariant.
