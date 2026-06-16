# Changelog — stable-fee fork (v3-core)

Divergences from upstream Uniswap V3 core. Branch: `feature/stable-fee`.

Design: **vanilla address-sort token ordering + stable-slot tag.** Token0/token1 keep vanilla address ordering; the
pool records which slot holds the stablecoin via the immutable `stableIsToken0` and routes all fee accounting into
that slot. This keeps the public pool ABI (`positions()`, `ticks()`, `setFeeProtocol`, `feeGrowthGlobal1X128`) and
periphery `PoolAddress` ordering vanilla, so stock periphery stays compatible.

## Fee accounting → single token (the stablecoin slot)
- All swap, protocol, and flash fees accrue in the stablecoin's slot (`feeGrowthGlobal0X128`/`protocolFees.token0`
  when `stableIsToken0`, else the `...1` counterparts). The non-stable slot's fee accumulators never grow from fees.
- `UniswapV3Pool.swap`: the live fee accumulator and the protocol-fee nibble are selected by `stableIsToken0`;
  `feeOnOutput = (zeroForOne != stableIsToken0)` selects fee-on-input (BUY) vs fee-on-output (SELL). Tick-cross and
  write-back target the stable slot.
- `UniswapV3Pool.flash`: only the stablecoin side is charged a fee; the RWA side is principal-only.
- `Position.sol`, `Tick.sol`, `slot0` packing, `setFeeProtocol(uint8,uint8)`, `SetFeeProtocol`, `IUniswapV3PoolState`
  are **unchanged from vanilla**.

## SwapMath: fee-on-output mode
- `SwapMath.computeSwapStep` gains a `bool feeOnOutput` parameter.
  - `feeOnOutput == false` (BUY): byte-for-byte equivalent to vanilla (fee on input).
  - `feeOnOutput == true` (SELL): full input enters the curve; the fee is skimmed from the stable output.
    `amountOut` is returned net of fee; `feeAmount` is in output-token (stable) units. Exact-output grosses up the
    curve target so the user receives exactly the requested net.
- See `docs/SWAP_MATH.md` for the derivation and rounding analysis.

## Factory: stable/RWA topology + stablecoin registry
- `createPool(tokenA, tokenB, fee)` — **vanilla signature and `PoolCreated` event** (address-sorted token0/token1).
  Reverts unless exactly one token is a registered stablecoin and the other (RWA) has `decimals() == 0`, plus the
  vanilla checks (distinct, non-zero, fee enabled, pool not existing). Records `stableIsToken0` on the pool.
- New `setStablecoin(address,bool)` (owner-only), `isStablecoin(address)` getter, and `StablecoinSet` event.
- Added `IERC20Metadata` interface for the `decimals()` check. Two short revert strings (`STABLE`, `RWA_DEC`).

## Pool immutables
- Added `stableIsToken0()`, `stable()`, `rwa()` views (`IUniswapV3PoolImmutables`).
- `UniswapV3PoolDeployer.parameters()` / `deploy()` thread a trailing `bool stableIsToken0`.

## Tooling / tests
- Hardhat test network uses `allowUnlimitedContractSize: true` (factory is slightly over EIP-170; see
  `docs/STORAGE_LAYOUT.md`).
- `MockTimeUniswapV3PoolDeployer.deploy` + the shared `createPool` fixture thread `stableIsToken0` (default true).
- New/updated specs: `SwapMath.spec.ts` (+ fee-on-output & differential), `StableFeeFactory.spec.ts`,
  `StableFeePool.spec.ts` (runs both `stableIsToken0` cases). Added `tasks/registerStablecoins.ts`.

## Init code hash
- Pool init code hash changes to
  `0xfffc20bb141344f556fc18ad5136159170880e023e120c15f4d4134040ef1d1d` (update periphery `PoolAddress`).
