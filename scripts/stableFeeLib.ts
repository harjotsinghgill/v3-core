import { BigNumber, BigNumberish, Contract, constants, utils } from 'ethers'
import { ethers, network } from 'hardhat'

export const EIP170_LIMIT = 24576

// ---------------------------------------------------------------------------
// Stable-fee fork shared helpers (deployment + math) used by the deploy/demo
// scripts. The fork: every pool must contain exactly one registered stablecoin
// and one 0-decimal RWA; all swap/flash fees accrue in the stablecoin slot.
// ---------------------------------------------------------------------------

export enum FeeAmount {
  LOW = 500,
  MEDIUM = 3000,
  HIGH = 10000,
}

export const TICK_SPACINGS: { [amount in FeeAmount]: number } = {
  [FeeAmount.LOW]: 10,
  [FeeAmount.MEDIUM]: 60,
  [FeeAmount.HIGH]: 200,
}

export const MIN_SQRT_RATIO = BigNumber.from('4295128739')
export const MAX_SQRT_RATIO = BigNumber.from('1461446703485210103287273052203988822378723970342')

export const getMinTick = (tickSpacing: number) => Math.ceil(-887272 / tickSpacing) * tickSpacing
export const getMaxTick = (tickSpacing: number) => Math.floor(887272 / tickSpacing) * tickSpacing

// integer sqrt for BigNumber (Newton's method)
function isqrt(value: BigNumber): BigNumber {
  if (value.isNegative()) throw new Error('isqrt of negative')
  if (value.lt(2)) return value
  let x = value
  let y = x.add(1).div(2)
  while (y.lt(x)) {
    x = y
    y = x.add(value.div(x)).div(2)
  }
  return x
}

// sqrtPriceX96 = floor(sqrt(reserve1 / reserve0) * 2^96), computed with no external deps
export function encodePriceSqrt(reserve1: BigNumberish, reserve0: BigNumberish): BigNumber {
  const ratioX192 = BigNumber.from(reserve1).shl(192).div(BigNumber.from(reserve0))
  return isqrt(ratioX192)
}

export function getPositionKey(owner: string, tickLower: number, tickUpper: number): string {
  return utils.keccak256(utils.solidityPack(['address', 'int24', 'int24'], [owner, tickLower, tickUpper]))
}

export interface StableFeeSystem {
  poolDeployer: Contract
  factory: Contract
  stable: Contract
  rwa: Contract
  pool: Contract
  callee: Contract
  stableIsToken0: boolean
  token0: string
  token1: string
  fee: FeeAmount
  tickSpacing: number
  minTick: number
  maxTick: number
}

// Deploys the stable-fee core in the mandatory order and wires it:
//   1. UniswapV3PoolDeployer            (holds the pool creation code; owner = deployer EOA)
//   2. UniswapV3Factory(poolDeployer)   (records the deployer address)
//   3. poolDeployer.setFactoryAddress(factory)  (one-time; only then can the factory create pools)
// Guards the EIP-170 size limit: fatal on real networks, a warning on the hardhat network (allowUnlimitedContractSize).
export async function deployCore(log = true): Promise<{ poolDeployer: Contract; factory: Contract }> {
  const say = (m: string) => log && console.log(m)
  const [signer] = await ethers.getSigners()
  say(`deployer EOA: ${signer.address}`)

  const poolDeployer = await (await ethers.getContractFactory('UniswapV3PoolDeployer')).deploy()
  await poolDeployer.deployed()
  const code = await ethers.provider.getCode(poolDeployer.address)
  const size = (code.length - 2) / 2
  say(`UniswapV3PoolDeployer: ${poolDeployer.address} (${size} bytes)`)
  if (size > EIP170_LIMIT) {
    const msg = `pool deployer is ${size} bytes > EIP-170 limit ${EIP170_LIMIT}; recompile with STRIP=1`
    if (network.name === 'hardhat') say(`WARN: ${msg} (tolerated on hardhat: allowUnlimitedContractSize)`)
    else throw new Error(msg)
  }

  const factory = await (await ethers.getContractFactory('UniswapV3Factory')).deploy(poolDeployer.address)
  await factory.deployed()
  say(`UniswapV3Factory:      ${factory.address}`)

  await (await poolDeployer.setFactoryAddress(factory.address)).wait()
  say(`wired poolDeployer -> factory`)

  if ((await factory.poolDeployer()).toLowerCase() !== poolDeployer.address.toLowerCase())
    throw new Error('factory.poolDeployer() mismatch')
  if ((await poolDeployer.factoryAddress()).toLowerCase() !== factory.address.toLowerCase())
    throw new Error('poolDeployer.factoryAddress() mismatch')

  return { poolDeployer, factory }
}

export interface DeployOpts {
  fee?: FeeAmount
  stableDecimals?: number
  // initial price expressed as stable-units per 1 RWA (raw units, defaults to 1:1)
  priceStablePerRwa?: BigNumberish
  // initial supplies minted to the deployer
  rwaSupply?: BigNumberish
  stableSupply?: BigNumberish
  log?: boolean
}

// Deploys factory + stable + 0-decimal RWA, registers the stablecoin, creates the pool, initializes the price,
// and deploys the TestUniswapV3Callee used to route mint/swap callbacks. Returns every handle the flow needs.
export async function deployStableFeeSystem(opts: DeployOpts = {}): Promise<StableFeeSystem> {
  const fee = opts.fee ?? FeeAmount.MEDIUM
  const tickSpacing = TICK_SPACINGS[fee]
  const stableDecimals = opts.stableDecimals ?? 6
  const rwaSupply = opts.rwaSupply ?? BigNumber.from(10).pow(12) // 1e12 whole RWA units
  const stableSupply = opts.stableSupply ?? constants.MaxUint256.div(2)
  const log = opts.log ?? true
  const say = (m: string) => log && console.log(m)

  // core: standalone pool deployer + factory bound to it (deployer EOA becomes factory owner -> may register stables)
  const { poolDeployer, factory } = await deployCore(log)

  // tokens: RWA must report decimals() == 0; stable can use any decimals
  const Token = await ethers.getContractFactory('TestERC20Decimals')
  const stable = await Token.deploy(stableSupply, stableDecimals)
  await stable.deployed()
  const rwa = await Token.deploy(rwaSupply, 0)
  await rwa.deployed()
  say(`STABLE (${stableDecimals} dp): ${stable.address}`)
  say(`RWA    (0 dp): ${rwa.address}`)

  // governance registers the stablecoin (owner-only)
  await (await factory.setStablecoin(stable.address, true)).wait()
  say(`registered stablecoin ${stable.address}`)

  // create the pool (factory enforces: exactly one registered stablecoin + RWA decimals() == 0)
  await (await factory.createPool(stable.address, rwa.address, fee)).wait()
  const poolAddress = await factory.getPool(stable.address, rwa.address, fee)
  const pool = await ethers.getContractAt('UniswapV3Pool', poolAddress)
  say(`pool: ${poolAddress}`)

  const token0 = await pool.token0()
  const token1 = await pool.token1()
  const stableIsToken0 = token0.toLowerCase() === stable.address.toLowerCase()

  // initialize the price. price = token1/token0 in raw units. We want `priceStablePerRwa` stable-units per RWA.
  const priceStablePerRwa = opts.priceStablePerRwa ?? 1
  const [reserve1, reserve0] = stableIsToken0
    ? [BigNumber.from(1), BigNumber.from(priceStablePerRwa)] // token0=stable, token1=rwa
    : [BigNumber.from(priceStablePerRwa), BigNumber.from(1)] // token0=rwa, token1=stable
  await (await pool.initialize(encodePriceSqrt(reserve1, reserve0))).wait()
  say(`pool initialized (stableIsToken0=${stableIsToken0})`)

  // mint/swap router that implements the V3 callbacks
  const Callee = await ethers.getContractFactory('TestUniswapV3Callee')
  const callee = await Callee.deploy()
  await callee.deployed()
  say(`TestUniswapV3Callee: ${callee.address}`)

  return {
    poolDeployer,
    factory,
    stable,
    rwa,
    pool,
    callee,
    stableIsToken0,
    token0,
    token1,
    fee,
    tickSpacing,
    minTick: getMinTick(tickSpacing),
    maxTick: getMaxTick(tickSpacing),
  }
}

// price limit for a swap given direction (zeroForOne moves price down)
export const swapLimit = (zeroForOne: boolean) => (zeroForOne ? MIN_SQRT_RATIO.add(1) : MAX_SQRT_RATIO.sub(1))
