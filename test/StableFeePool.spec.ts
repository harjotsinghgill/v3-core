import { ethers, waffle } from 'hardhat'
import { BigNumber, Wallet } from 'ethers'
import { TestERC20 } from '../typechain/TestERC20'
import { MockTimeUniswapV3Pool } from '../typechain/MockTimeUniswapV3Pool'
import { TestUniswapV3Callee } from '../typechain/TestUniswapV3Callee'
import { expect } from './shared/expect'
import { poolFixture } from './shared/fixtures'
import {
  expandTo18Decimals,
  FeeAmount,
  getMaxTick,
  getMinTick,
  encodePriceSqrt,
  TICK_SPACINGS,
  createPoolFunctions,
  MintFunction,
  SwapFunction,
  MAX_SQRT_RATIO,
  MIN_SQRT_RATIO,
  getPositionKey,
} from './shared/utilities'

const createFixtureLoader = waffle.createFixtureLoader

// Stable-fee fork: fees are always denominated in the stablecoin, which occupies whichever slot (token0 or token1)
// it sorted into. Every test runs twice: Case A (stableIsToken0 = true) and Case B (stableIsToken0 = false).
for (const stableIsToken0 of [true, false]) {
  describe(`UniswapV3Pool (stable-fee accounting, stableIsToken0=${stableIsToken0})`, () => {
    let wallet: Wallet, other: Wallet
    let token0: TestERC20
    let token1: TestERC20
    let pool: MockTimeUniswapV3Pool
    let swapTarget: TestUniswapV3Callee

    let mint: MintFunction
    let swapExact0For1: SwapFunction
    let swapExact1For0: SwapFunction

    let minTick: number
    let maxTick: number

    let loadFixture: ReturnType<typeof createFixtureLoader>

    // role-aware helpers derived from the stable-slot tag
    let stableToken: () => TestERC20
    let swapBuyRwa: SwapFunction // stable -> rwa
    let swapSellRwa: SwapFunction // rwa -> stable
    let stableFeeGrowth: () => Promise<BigNumber>
    let rwaFeeGrowth: () => Promise<BigNumber>

    before('fixture loader', async () => {
      ;[wallet, other] = await (ethers as any).getSigners()
      loadFixture = createFixtureLoader([wallet, other])
    })

    beforeEach('deploy pool at price 1 with full-range liquidity', async () => {
      const fix = await loadFixture(poolFixture)
      token0 = fix.token0
      token1 = fix.token1
      swapTarget = fix.swapTargetCallee
      pool = await fix.createPool(FeeAmount.MEDIUM, TICK_SPACINGS[FeeAmount.MEDIUM], token0, token1, stableIsToken0)
      ;({ mint, swapExact0For1, swapExact1For0 } = createPoolFunctions({ token0, token1, swapTarget, pool }))
      minTick = getMinTick(TICK_SPACINGS[FeeAmount.MEDIUM])
      maxTick = getMaxTick(TICK_SPACINGS[FeeAmount.MEDIUM])
      await pool.initialize(encodePriceSqrt(1, 1))
      await mint(wallet.address, minTick, maxTick, expandTo18Decimals(1000))

      stableToken = () => (stableIsToken0 ? token0 : token1)
      // BUY (stable->rwa): token0->token1 when stable is token0, else token1->token0
      swapBuyRwa = stableIsToken0 ? swapExact0For1 : swapExact1For0
      swapSellRwa = stableIsToken0 ? swapExact1For0 : swapExact0For1
      stableFeeGrowth = () => (stableIsToken0 ? pool.feeGrowthGlobal0X128() : pool.feeGrowthGlobal1X128())
      rwaFeeGrowth = () => (stableIsToken0 ? pool.feeGrowthGlobal1X128() : pool.feeGrowthGlobal0X128())
    })

    it('exposes the stable-slot tag and role getters', async () => {
      expect(await pool.stableIsToken0()).to.eq(stableIsToken0)
      expect(await pool.stable()).to.eq(stableToken().address)
    })

    it('BUY (stable in, rwa out) accrues fees in the stable slot only', async () => {
      expect(await stableFeeGrowth()).to.eq(0)
      await swapBuyRwa(expandTo18Decimals(1), wallet.address)
      expect(await stableFeeGrowth()).to.be.gt(0)
      expect(await rwaFeeGrowth()).to.eq(0)
    })

    it('SELL (rwa in, stable out) accrues fees in the stable slot only', async () => {
      expect(await stableFeeGrowth()).to.eq(0)
      await swapSellRwa(expandTo18Decimals(1), wallet.address)
      // fee skimmed from stable output still lands in the stable accumulator
      expect(await stableFeeGrowth()).to.be.gt(0)
      expect(await rwaFeeGrowth()).to.eq(0)
    })

    it('stable accumulator is monotonically non-decreasing across mixed BUY/SELL; rwa slot stays zero', async () => {
      const f0 = await stableFeeGrowth()
      await swapBuyRwa(expandTo18Decimals(1), wallet.address)
      const f1 = await stableFeeGrowth()
      await swapSellRwa(expandTo18Decimals(1), wallet.address)
      const f2 = await stableFeeGrowth()
      expect(f1).to.be.gte(f0)
      expect(f2).to.be.gte(f1)
      expect(f2).to.be.gt(0)
      expect(await rwaFeeGrowth()).to.eq(0)
    })

    it('setFeeProtocol rejects a non-zero protocol fee on the RWA slot', async () => {
      // stable nibble set, rwa nibble 0 -> allowed
      await pool.setFeeProtocol(stableIsToken0 ? 4 : 0, stableIsToken0 ? 0 : 4)
      // any non-zero rwa nibble -> rejected
      await expect(pool.setFeeProtocol(stableIsToken0 ? 4 : 5, stableIsToken0 ? 5 : 4)).to.be.revertedWith('RWA_PF')
    })

    it('SELL so tiny the fee would consume 100% of the gross output reverts (ZNO)', async () => {
      // 1 wei of RWA at price 1:1 yields ~1 wei gross stable; the rounded-up fee eats all of it -> net == 0.
      // The pool must revert rather than take the trader's RWA for 0 stable out.
      await expect(swapSellRwa(BigNumber.from(1), wallet.address)).to.be.revertedWith('ZNO')
    })

    it('protocol fees accrue in the stable slot only; rwa-slot protocol fee always 0', async () => {
      // stable-fee fork: only the stable nibble may carry a protocol fee
      await pool.setFeeProtocol(stableIsToken0 ? 4 : 0, stableIsToken0 ? 0 : 4)
      await swapBuyRwa(expandTo18Decimals(1), wallet.address)
      await swapSellRwa(expandTo18Decimals(1), wallet.address)
      const { token0: pf0, token1: pf1 } = await pool.protocolFees()
      const stablePF = stableIsToken0 ? pf0 : pf1
      const rwaPF = stableIsToken0 ? pf1 : pf0
      expect(stablePF).to.be.gt(0)
      expect(rwaPF).to.eq(0)
    })

    it('LP collects accrued swap fees in the stable token only', async () => {
      await swapBuyRwa(expandTo18Decimals(2), wallet.address)
      await swapSellRwa(expandTo18Decimals(2), wallet.address)
      await pool.burn(minTick, maxTick, 0)
      const key = getPositionKey(wallet.address, minTick, maxTick)
      const position = await pool.positions(key)
      const owedStable = stableIsToken0 ? position.tokensOwed0 : position.tokensOwed1
      const owedRwa = stableIsToken0 ? position.tokensOwed1 : position.tokensOwed0
      expect(owedStable).to.be.gt(0)
      expect(owedRwa).to.eq(0)

      const before = await stableToken().balanceOf(other.address)
      await pool.collect(other.address, minTick, maxTick, position.tokensOwed0, position.tokensOwed1)
      expect((await stableToken().balanceOf(other.address)).sub(before)).to.be.gt(0)
    })
  })
}
