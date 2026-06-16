# Security model & trust assumptions — stable-fee fork (v3-core)

This fork changes Uniswap V3 so that 100% of swap, protocol, and flash fees accrue in the pool's stablecoin, for
stable/RWA pools on the Redbelly Network. Token ordering stays **vanilla** (address-sorted `token0`/`token1`); the
pool records which slot holds the stablecoin via the immutable `stableIsToken0` and routes all fee accounting into
that slot. The other slot's fee accumulators never grow from fees. All other AMM mechanics (concentrated
liquidity, ticks, oracle observations, the swap-callback ABI, the public `positions()`/`ticks()`/`setFeeProtocol`
ABIs) are preserved, so stock periphery stays ABI-compatible. This document records the trust assumptions and the
security review checklist applied to the diff against vanilla Uniswap V3.

## Trust assumptions

### Stablecoins — §6.1
- Stablecoins are **governance-registered** via `UniswapV3Factory.setStablecoin` (factory owner only) and are
  assumed non-malicious. The factory requires exactly one of a pool's two tokens to be a registered stablecoin and
  records its slot in `stableIsToken0`.
- A registered stablecoin **must not** perform callbacks in `transfer`/`transferFrom` (no ERC-777-style hooks).
  The `lock` reentrancy guard protects pool state, but registering a callback-on-transfer token as a stablecoin is
  out of the supported model and must be rejected by governance.
- The stablecoin is assumed non-rebasing. Excess balance sent directly to the pool does **not** create fee growth;
  `skim` sweeps it (see Donation/Inflation below).

### RWA tokens — §6.8
- RWA tokens are assumed non-malicious and non-rebasing.
- `decimals() == 0` is enforced at pool creation (`createPool` reverts otherwise). Amounts are whole units.
- ERC-777-style transfer hooks are **not supported**; the `lock` guard protects pool state if one is encountered.
- Tokens that revert on zero-amount transfers are tolerated: the pool guards transfers with `if (amount > 0)`.

### Governance
- The factory owner controls the stablecoin registry, fee-tier enablement, and per-pool protocol fee. The factory
  may be made upgradeable by governance; **pools are immutable**.

## Security checklist (diff vs vanilla V3)

### Reentrancy (§6.1)
- `lock` present on `mint`, `burn`, `collect`, `flash`, `collectProtocol`; `swap` uses the same
  unlock-at-start/relock-at-end pattern as vanilla. No new external calls were added between state mutation and
  lock release; the only external calls remain the existing mint/swap/flash callbacks.

### Integer overflow / underflow (§6.2)
- All fee math uses `FullMath.mulDiv` / `mulDivRoundingUp` (512-bit intermediates).
- `amountOut -= feeAmount` (SELL) is safe because `feeAmount <= amountOut` by construction.
- Solidity 0.7.6 checked arithmetic and `LowGasSafeMath`/`SafeCast` usage are unchanged.

### Rounding direction (§6.3)
- Fees always round **up** (favor LPs): BUY via `mulDivRoundingUp(amountIn, feePips, 1e6 - feePips)`; SELL via
  `mulDivRoundingUp(grossOut, feePips, 1e6)`. Exact-output gross-up rounds up. Curve rounding is unchanged.
- See `docs/SWAP_MATH.md` for the full derivation and rounding table.

### Donation / inflation (§6.4)
- Transferring stable directly to the pool does not update `feeGrowthGlobal0X128`. `skim` still sweeps any balance
  in excess of the curve reserves to the recipient, preventing internal-balance skew.

### Tick boundary fee attribution (§6.5)
- Both `feeGrowthOutside{0,1}X128` mirrors are retained (vanilla `Tick`/`Position`). Only the stable slot ever grows
  from fees; the RWA slot stays zero and contributes zero to `getFeeGrowthInside`, so the algebra is unchanged.
  Tick-crossing fee attribution is unit-tested across both `stableIsToken0` cases.

### Protocol fee (§6.6)
- `setFeeProtocol(uint8,uint8)` is vanilla (two nibbles, each 0 or in `[4,10]`). The swap applies the **stable
  slot's** nibble (`stableIsToken0 ? feeProtocol%16 : feeProtocol>>4`) to the stable-denominated fee in both
  directions. The non-stable `protocolFees` side is never written and is invariant-zero.

### Front-running / MEV (§6.7)
- The RWA-denominated BUY (exactOutput) / SELL (exactInput) shapes expose no new MEV surface. Fee-on-output does
  not change the curve's price trajectory, only the user's net receive. No oracle ⇒ no oracle attack surface.

### Initialization (§6.9)
- `initialize` is unchanged; the `slot0.sqrtPriceX96 == 0` guard still enforces single initialization.

### Flash loans
- Flash charges and accrues fees only on the **stablecoin** side. **No fee is charged or accrued on the RWA** —
  RWA flash borrowers repay principal only (the RWA fee is set to 0, so `paid == 0` and no RWA accumulator is
  written). This is a deliberate divergence required by the single-token (stable) fee model and the invariant that
  no fee state ever accrues in the RWA.

## Out of scope
No oracle integration, no third-token fee denomination, no multi-hop logic, no cross-chain bridging, no pool
upgradeability. See the engineering spec §8.
