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
  PoolFunctions,
  getPositionKey,
} from './shared/utilities'

const createFixtureLoader = waffle.createFixtureLoader

// Stable-fee fork: numeric (hand-checkable) fee verification at the *pool* level.
//
// Strategy: for every scenario we run the exact same swap against two pools that share price, liquidity and
// positions but differ only in the fee tier:
//   - a fee pool (FeeAmount.MEDIUM = 0.30%)
//   - a 0-fee reference pool
// Because the fork carves the fee from the OUTPUT (SELL) or adds it to the INPUT (BUY) *without* changing the curve
// trajectory, the reference pool's amount equals the fee pool's gross amount. The fee is then the measured
// difference, and we assert it equals the closed-form fee formula exactly.
const Q1E6 = BigNumber.from(1_000_000)

// ceil(a * num / den)
function mulDivRoundingUp(a: BigNumber, num: BigNumber | number, den: BigNumber | number): BigNumber {
  const n = BigNumber.from(num)
  const d = BigNumber.from(den)
  return a.mul(n).add(d).sub(1).div(d)
}

for (const stableIsToken0 of [true, false]) {
  describe(`UniswapV3Pool stable-fee numeric fees (stableIsToken0=${stableIsToken0})`, () => {
    let wallet: Wallet, other: Wallet, trader: Wallet
    let token0: TestERC20
    let token1: TestERC20
    let swapTarget: TestUniswapV3Callee
    let createPool: (
      fee: number,
      tickSpacing: number,
      firstToken?: TestERC20,
      secondToken?: TestERC20,
      stableIsToken0?: boolean
    ) => Promise<MockTimeUniswapV3Pool>

    let loadFixture: ReturnType<typeof createFixtureLoader>

    const tickSpacing = TICK_SPACINGS[FeeAmount.MEDIUM]
    const minTick = getMinTick(tickSpacing)
    const maxTick = getMaxTick(tickSpacing)

    before('fixture loader', async () => {
      ;[wallet, other, trader] = await (ethers as any).getSigners()
      loadFixture = createFixtureLoader([wallet, other, trader])
    })

    beforeEach('deploy fresh tokens + deployer', async () => {
      const fix = await loadFixture(poolFixture)
      token0 = fix.token0
      token1 = fix.token1
      swapTarget = fix.swapTargetCallee
      createPool = fix.createPool
    })

    const stable = () => (stableIsToken0 ? token0 : token1)
    const rwa = () => (stableIsToken0 ? token1 : token0)

    interface Pool {
      pool: MockTimeUniswapV3Pool
      fns: PoolFunctions
    }

    // deploy + initialize + seed the given positions (defaults to a single full-range position)
    async function makePool(
      fee: number,
      price: BigNumber,
      positions: Array<{ tickLower: number; tickUpper: number; liquidity: BigNumber }>
    ): Promise<Pool> {
      const pool = await createPool(fee, tickSpacing, token0, token1, stableIsToken0)
      const fns = createPoolFunctions({ token0, token1, swapTarget, pool })
      await pool.initialize(price)
      for (const p of positions) {
        await fns.mint(wallet.address, p.tickLower, p.tickUpper, p.liquidity)
      }
      return { pool, fns }
    }

    // SELL = RWA in, stable out (exact input). Returns the net stable received by `to`.
    async function sellRwaExactIn(p: Pool, rwaIn: BigNumber, to: Wallet): Promise<BigNumber> {
      const fn = stableIsToken0 ? p.fns.swapExact1For0 : p.fns.swapExact0For1
      const before = await stable().balanceOf(to.address)
      await fn(rwaIn, to)
      return (await stable().balanceOf(to.address)).sub(before)
    }

    // BUY = stable in, RWA out (exact output of `rwaOut`). Returns the stable paid by `wallet`.
    async function buyRwaExactOut(p: Pool, rwaOut: BigNumber, to: Wallet): Promise<BigNumber> {
      const fn = stableIsToken0 ? p.fns.swap0ForExact1 : p.fns.swap1ForExact0
      const before = await stable().balanceOf(wallet.address)
      await fn(rwaOut, to)
      return before.sub(await stable().balanceOf(wallet.address))
    }

    const fullRange = (liquidity: BigNumber) => [{ tickLower: minTick, tickUpper: maxTick, liquidity }]

    describe('price sweep: SELL fee == ceil(gross * feePips / 1e6) exactly', () => {
      const liquidity = expandTo18Decimals(1_000_000)
      const rwaIn = expandTo18Decimals(1)
      const cases: Array<{ label: string; price: BigNumber }> = [
        { label: '0.5', price: encodePriceSqrt(1, 2) },
        { label: '2', price: encodePriceSqrt(2, 1) },
        { label: '1000', price: encodePriceSqrt(1000, 1) },
      ]

      for (const { label, price } of cases) {
        it(`price = ${label}`, async () => {
          const feePool = await makePool(FeeAmount.MEDIUM, price, fullRange(liquidity))
          const refPool = await makePool(0, price, fullRange(liquidity))

          const gross = await sellRwaExactIn(refPool, rwaIn, trader)
          const net = await sellRwaExactIn(feePool, rwaIn, other)

          const fee = gross.sub(net)
          const expectedFee = mulDivRoundingUp(gross, FeeAmount.MEDIUM, Q1E6)

          expect(gross, 'gross output is non-trivial').to.be.gt(0)
          expect(fee, 'fee is non-zero').to.be.gt(0)
          expect(fee, 'fee equals ceil(gross * 0.30%)').to.eq(expectedFee)
          expect(net, 'trader receives gross minus fee').to.eq(gross.sub(expectedFee))
        })
      }
    })

    describe('BUY vs SELL symmetry at price 1', () => {
      const price = encodePriceSqrt(1, 1)
      const liquidity = expandTo18Decimals(1_000_000)
      const rwaAmount = expandTo18Decimals(100)

      it('each direction charges its exact closed-form fee and the two are within 1% of each other', async () => {
        // SELL: fee skimmed from stable output -> ceil(gross * pips / 1e6)
        const sellFee = await makePool(FeeAmount.MEDIUM, price, fullRange(liquidity))
        const sellRef = await makePool(0, price, fullRange(liquidity))
        const grossSell = await sellRwaExactIn(sellRef, rwaAmount, trader)
        const netSell = await sellRwaExactIn(sellFee, rwaAmount, other)
        const feeSell = grossSell.sub(netSell)
        expect(feeSell).to.eq(mulDivRoundingUp(grossSell, FeeAmount.MEDIUM, Q1E6))

        // BUY (exact output): fee added on the stable input -> ceil(grossIn * pips / (1e6 - pips))
        const buyFee = await makePool(FeeAmount.MEDIUM, price, fullRange(liquidity))
        const buyRef = await makePool(0, price, fullRange(liquidity))
        const grossIn = await buyRwaExactOut(buyRef, rwaAmount, other)
        const paid = await buyRwaExactOut(buyFee, rwaAmount, other)
        const feeBuy = paid.sub(grossIn)
        expect(feeBuy).to.eq(mulDivRoundingUp(grossIn, FeeAmount.MEDIUM, Q1E6.sub(FeeAmount.MEDIUM)))

        // both buy 100 RWA worth of fee at ~0.30%; the only differences are the fee convention (on-input grosses up
        // by pips/(1e6-pips)) and tiny price impact, so they agree to within 1%.
        const diff = feeBuy.sub(feeSell).abs()
        expect(diff.mul(100)).to.be.lte(feeSell, 'BUY and SELL stable fees within 1%')
        expect(feeSell).to.be.gt(0)
      })
    })

    describe('multi-tick crossing: fee conservation + attribution across an initialized tick', () => {
      const price = encodePriceSqrt(1, 1) // tick 0
      const wideL = expandTo18Decimals(100)
      const narrowL = expandTo18Decimals(100)
      const narrowLower = -2 * tickSpacing
      const narrowUpper = 2 * tickSpacing
      const rwaIn = expandTo18Decimals(20)

      function positions() {
        return [
          { tickLower: minTick, tickUpper: maxTick, liquidity: wideL }, // P1: always active
          { tickLower: narrowLower, tickUpper: narrowUpper, liquidity: narrowL }, // P2: price exits this range
        ]
      }

      it('sum of LP fees == total stable fee skimmed, and the always-active LP earns more than the exited LP', async () => {
        const feePool = await makePool(FeeAmount.MEDIUM, price, positions())
        const refPool = await makePool(0, price, positions())

        const tickBefore = Number((await feePool.pool.slot0()).tick)

        const gross = await sellRwaExactIn(refPool, rwaIn, trader)
        const net = await sellRwaExactIn(feePool, rwaIn, other)
        const totalFee = gross.sub(net)

        const tickAfter = Number((await feePool.pool.slot0()).tick)

        // the swap must actually leave the narrow position's range (i.e. cross an initialized tick)
        const crossed = tickAfter >= narrowUpper || tickAfter < narrowLower
        expect(crossed, 'swap crossed the narrow position boundary').to.eq(true)

        // poke both positions so accrued fees land in tokensOwed
        await feePool.pool.burn(minTick, maxTick, 0)
        await feePool.pool.burn(narrowLower, narrowUpper, 0)

        const owedStable = async (tl: number, tu: number) => {
          const pos = await feePool.pool.positions(getPositionKey(wallet.address, tl, tu))
          return stableIsToken0 ? pos.tokensOwed0 : pos.tokensOwed1
        }
        const feeWide = await owedStable(minTick, maxTick)
        const feeNarrow = await owedStable(narrowLower, narrowUpper)

        // protocol fee is unset (0), so all skimmed fee is owed to the two LPs (modulo a few wei of floor-division dust)
        const summed = feeWide.add(feeNarrow)
        expect(summed).to.be.lte(totalFee)
        expect(totalFee.sub(summed), 'fee conservation across the cross (dust only)').to.be.lt(100)

        // both LPs earned, and the always-active LP earned strictly more than the one whose range the price exited
        expect(feeNarrow, 'exited LP still earned its in-range share').to.be.gt(0)
        expect(feeWide, 'always-active LP earned more than the exited LP').to.be.gt(feeNarrow)
        expect(tickBefore).to.eq(0)
      })
    })
  })
}
