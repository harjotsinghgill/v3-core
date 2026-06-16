import { ethers } from 'hardhat'
import { BigNumber, Contract } from 'ethers'
import {
  deployStableFeeSystem,
  FeeAmount,
  getPositionKey,
  swapLimit,
  StableFeeSystem,
} from './stableFeeLib'

// End-to-end stable-fee lifecycle on a fresh deployment (LOCAL/TESTNET SMOKE TEST ONLY - it deploys the standalone
// pool deployer + factory, demo TestERC20Decimals tokens, and a TestUniswapV3Callee router). Do NOT run on mainnet;
// for mainnet deploy core + create the pool with scripts/deploy.ts and trade through the v3-periphery SwapRouter.
//   1. LP adds full-range liquidity
//   2. Trader BUYs RWA (stable in, RWA out)   -> fee taken on the stable INPUT
//   3. Trader SELLs RWA (RWA in, stable out)  -> fee skimmed from the stable OUTPUT
//   4. LP collects accrued fees -> paid in the stablecoin only (RWA fee owed == 0)
//
//   npx hardhat run scripts/demo.ts                          (in-memory hardhat network)
//   npx hardhat run scripts/demo.ts --network redbellyTestnet
const MaxUint128 = BigNumber.from(2).pow(128).sub(1)

function banner(title: string) {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`)
}

async function main() {
  const [lp, trader] = await ethers.getSigners()

  banner('1. DEPLOY + CREATE POOL')
  const sys = await deployStableFeeSystem({ fee: FeeAmount.MEDIUM })
  const { pool, callee, stable, rwa, stableIsToken0, minTick, maxTick } = sys
  const stableDecimals: number = await stable.decimals()
  const fmtS = (v: BigNumber) => `${ethers.utils.formatUnits(v, stableDecimals)} STABLE`
  const fmtR = (v: BigNumber) => `${v.toString()} RWA`

  // role-aware swap helpers (direction depends on which slot the stablecoin sorted into)
  const buyRwa = (signer: typeof trader, amountStableIn: BigNumber, to: string) => {
    const c = callee.connect(signer)
    return stableIsToken0
      ? c.swapExact0For1(pool.address, amountStableIn, to, swapLimit(true))
      : c.swapExact1For0(pool.address, amountStableIn, to, swapLimit(false))
  }
  const sellRwa = (signer: typeof trader, amountRwaIn: BigNumber, to: string) => {
    const c = callee.connect(signer)
    return stableIsToken0
      ? c.swapExact1For0(pool.address, amountRwaIn, to, swapLimit(false))
      : c.swapExact0For1(pool.address, amountRwaIn, to, swapLimit(true))
  }
  const stableFeeGrowth = (): Promise<BigNumber> =>
    stableIsToken0 ? pool.feeGrowthGlobal0X128() : pool.feeGrowthGlobal1X128()
  const rwaFeeGrowth = (): Promise<BigNumber> =>
    stableIsToken0 ? pool.feeGrowthGlobal1X128() : pool.feeGrowthGlobal0X128()

  // ---------------------------------------------------------------------------
  banner('2. LIQUIDITY PROVIDER ADDS LIQUIDITY')
  const liquidity = BigNumber.from(10).pow(9) // ~1e9 of each token at price 1:1, full range
  await (await stable.connect(lp).approve(callee.address, ethers.constants.MaxUint256)).wait()
  await (await rwa.connect(lp).approve(callee.address, ethers.constants.MaxUint256)).wait()
  await (await callee.connect(lp).mint(pool.address, lp.address, minTick, maxTick, liquidity)).wait()
  console.log(`LP ${lp.address} minted L=${liquidity.toString()} over full range [${minTick}, ${maxTick}]`)
  console.log(`pool reserves -> stable: ${fmtS(await stable.balanceOf(pool.address))}, rwa: ${fmtR(
    await rwa.balanceOf(pool.address)
  )}`)

  // ---------------------------------------------------------------------------
  banner('3. FUND TRADER')
  const traderStable = BigNumber.from(10).pow(8)
  const traderRwa = BigNumber.from(10).pow(8)
  await (await stable.connect(lp).transfer(trader.address, traderStable)).wait()
  await (await rwa.connect(lp).transfer(trader.address, traderRwa)).wait()
  await (await stable.connect(trader).approve(callee.address, ethers.constants.MaxUint256)).wait()
  await (await rwa.connect(trader).approve(callee.address, ethers.constants.MaxUint256)).wait()
  console.log(`trader ${trader.address} funded: ${fmtS(traderStable)}, ${fmtR(traderRwa)}`)

  // ---------------------------------------------------------------------------
  banner('4. SWAP - BUY RWA (stable in -> rwa out, fee on stable input)')
  {
    const buyIn = BigNumber.from(2_000_000)
    const sBefore = await stable.balanceOf(trader.address)
    const rBefore = await rwa.balanceOf(trader.address)
    const fgBefore = await stableFeeGrowth()
    await (await buyRwa(trader, buyIn, trader.address)).wait()
    const stableSpent = sBefore.sub(await stable.balanceOf(trader.address))
    const rwaBought = (await rwa.balanceOf(trader.address)).sub(rBefore)
    console.log(`spent ${fmtS(stableSpent)} -> bought ${fmtR(rwaBought)}`)
    console.log(`stable feeGrowth +${(await stableFeeGrowth()).sub(fgBefore).toString()}  (rwa feeGrowth: ${(
      await rwaFeeGrowth()
    ).toString()})`)
  }

  // ---------------------------------------------------------------------------
  banner('5. SWAP - SELL RWA (rwa in -> stable out, fee skimmed from stable output)')
  {
    const sellIn = BigNumber.from(2_000_000)
    const sBefore = await stable.balanceOf(trader.address)
    const rBefore = await rwa.balanceOf(trader.address)
    const fgBefore = await stableFeeGrowth()
    await (await sellRwa(trader, sellIn, trader.address)).wait()
    const rwaSold = rBefore.sub(await rwa.balanceOf(trader.address))
    const stableGot = (await stable.balanceOf(trader.address)).sub(sBefore)
    console.log(`sold ${fmtR(rwaSold)} -> received ${fmtS(stableGot)}`)
    console.log(`stable feeGrowth +${(await stableFeeGrowth()).sub(fgBefore).toString()}  (rwa feeGrowth: ${(
      await rwaFeeGrowth()
    ).toString()})`)
  }

  // ---------------------------------------------------------------------------
  banner('6. LIQUIDITY PROVIDER COLLECTS FEES (paid in stablecoin only)')
  {
    // poke the position (burn 0) so accrued fees move into tokensOwed
    await (await pool.connect(lp).burn(minTick, maxTick, 0)).wait()
    const key = getPositionKey(lp.address, minTick, maxTick)
    const pos = await pool.positions(key)
    const owedStable: BigNumber = stableIsToken0 ? pos.tokensOwed0 : pos.tokensOwed1
    const owedRwa: BigNumber = stableIsToken0 ? pos.tokensOwed1 : pos.tokensOwed0
    console.log(`fees owed -> stable: ${fmtS(owedStable)}, rwa: ${fmtR(owedRwa)}`)

    const before = await stable.balanceOf(lp.address)
    await (await pool
      .connect(lp)
      .collect(lp.address, minTick, maxTick, MaxUint128, MaxUint128)).wait()
    const collected = (await stable.balanceOf(lp.address)).sub(before)
    console.log(`LP collected ${fmtS(collected)} (rwa fees: ${fmtR(owedRwa)} -> must be 0)`)
    if (!owedRwa.isZero()) throw new Error('invariant violated: RWA fees should always be 0')
    if (collected.isZero()) throw new Error('expected non-zero stable fees collected')
  }

  banner('DONE - stable-fee lifecycle verified')
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
