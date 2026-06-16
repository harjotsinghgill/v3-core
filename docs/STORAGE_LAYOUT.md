# Storage layout: stable-fee fork vs vanilla Uniswap V3

This is a **fresh deployment**, not an upgrade. The stable-fee fork deliberately keeps the vanilla Uniswap V3
storage layout almost entirely intact; the only additions are an immutable flag and a factory registry mapping.

> Note: this repo uses Hardhat (no Foundry), so `forge inspect ... storageLayout` is not available. The layout
> below is derived from the contract source. To regenerate machine-readable layout, add `storageLayout` to the
> solc `outputSelection` in `hardhat.config.ts` and read it from the build-info JSON.

## Design summary

- Token ordering is **vanilla**: `token0 = min(stable, rwa)`, `token1 = max(stable, rwa)` by address sort.
- The pool stores a single immutable `bool stableIsToken0` (set at deploy from the factory) recording which slot
  holds the stablecoin.
- 100% of swap, protocol, and flash fees accrue in the **stablecoin slot** (`feeGrowthGlobal0X128` /
  `protocolFees.token0` when `stableIsToken0`, otherwise the `...1` counterparts). The non-stable slot's fee
  accumulators (`feeGrowthGlobal`, `feeGrowthOutside`, `feeGrowthInside`, `tokensOwed` from fees) **never grow from
  fees** — they contribute zero and the `getFeeGrowthInside` algebra still holds.

## `UniswapV3Pool` — storage diff vs vanilla

| Item | Vanilla | Fork | Change |
|------|---------|------|--------|
| `slot0` (packing, two-nibble `feeProtocol`) | ✓ | ✓ | unchanged |
| `feeGrowthGlobal0X128`, `feeGrowthGlobal1X128` | ✓ | ✓ | unchanged (one stays at the fee-bearing value, the other permanently 0) |
| `protocolFees {token0, token1}` | ✓ | ✓ | unchanged (non-stable side permanently 0) |
| `liquidity`, `ticks`, `tickBitmap`, `positions`, `observations` | ✓ | ✓ | unchanged |
| `bool immutable stableIsToken0` | — | **added** | immutable (lives in code, not a storage slot) |

`Position.Info` and `Tick.Info` are **identical to vanilla** (both `feeGrowthInside{0,1}LastX128`,
`feeGrowthOutside{0,1}X128`, `tokensOwed0/1` retained). No storage slot shifts.

Because `stableIsToken0` is `immutable`, it is embedded in the deployed bytecode (not a storage slot), so the
mutable storage layout is byte-for-byte vanilla. Periphery that decodes `positions()`/`ticks()` (NPM,
`PositionValue`, `TickLens`) needs **no changes** for arity.

## `UniswapV3Factory` — storage diff vs vanilla

| Item | Vanilla | Fork | Change |
|------|---------|------|--------|
| `owner`, `feeAmountTickSpacing`, `getPool` | ✓ | ✓ | unchanged |
| `mapping(address => bool) isStablecoin` | — | **added** | new registry slot |

`UniswapV3PoolDeployer.Parameters` gains a `bool stableIsToken0` field (threaded to the pool constructor).

## ABI changes (downstream impact)

- `IUniswapV3Factory`: adds `isStablecoin(address)`, `setStablecoin(address,bool)`, `StablecoinSet` event.
  `createPool(tokenA, tokenB, fee)` signature and `PoolCreated` event are **unchanged** (vanilla order); the factory
  determines the stable leg via the registry and records `stableIsToken0` in the pool.
- `IUniswapV3PoolImmutables`: adds `stableIsToken0()`, `stable()`, `rwa()` views.
- `IUniswapV3PoolDeployer.parameters()`: adds a trailing `bool stableIsToken0`.
- Everything else (`IUniswapV3PoolState`, `positions()`, `ticks()`, `setFeeProtocol(uint8,uint8)`, `SetFeeProtocol`,
  `IUniswapV3SwapCallback`) is **unchanged vs vanilla** — stock periphery remains ABI-compatible.

## Pool init code hash

The pool bytecode changes (added `stableIsToken0` immutable + `stable()`/`rwa()` views + branched fee logic), so
the CREATE2 init code hash changes (solc 0.7.6, optimizer runs 800, `bytecodeHash: none`):

```
POOL_INIT_CODE_HASH = 0xfffc20bb141344f556fc18ad5136159170880e023e120c15f4d4134040ef1d1d
```

`v3-periphery/contracts/libraries/PoolAddress.sol#POOL_INIT_CODE_HASH` must be updated to this value. Because token
ordering stays vanilla (address-sorted), the rest of `PoolAddress` (sorting `getPoolKey`, the `token0 < token1`
salt) is unchanged. Recompute the hash after any change to `UniswapV3Pool.sol` or its compilation settings.

## Known deployment consideration: factory EIP-170 size

The stable-fee `UniswapV3Factory` adds the registry + an `IERC20Metadata.decimals()` check on top of the already
near-limit vanilla factory, leaving its deployed bytecode slightly over the 24576-byte EIP-170 limit (the factory
embeds the pool creation code). Mitigations for an EIP-170-enforcing chain:

1. Extract `UniswapV3PoolDeployer` into a standalone deployed contract so the pool creation code lives there
   instead of in the factory runtime. Periphery `PoolAddress`/`CallbackValidation` would then derive pool addresses
   from the deployer address rather than the factory.
2. Deploy on a network whose effective code-size limit is higher/absent.

Confirm Redbelly Network's effective limit before mainnet. The Hardhat test network sets
`allowUnlimitedContractSize: true` so the suite runs.
