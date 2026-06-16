import { ethers, network } from 'hardhat'
import { BigNumber, constants } from 'ethers'
import { promises as fs } from 'fs'
import path from 'path'
import { deployCore, encodePriceSqrt, FeeAmount, getMinTick, getMaxTick, TICK_SPACINGS } from './stableFeeLib'

// Deploys the stable-fee core (standalone UniswapV3PoolDeployer + UniswapV3Factory, wired) and creates one
// stable/RWA pool. Idempotent on the pool steps (skips registration / creation / initialization if already done).
// Writes the resulting addresses to deployments/<network>.json.
//
// PRODUCTION (mainnet) - deploy the STRIP=1 build with a real RBNT-funded signer (see PRIVATE_KEY below):
//   STRIP=1 npx hardhat compile
//   STABLE_ADDRESS=0x... RWA_ADDRESS=0x... FEE=3000 INIT_PRICE_STABLE_PER_RWA=1000000 \
//     STRIP=1 PRIVATE_KEY=0x... npx hardhat run scripts/deploy.ts --network redbelly
//
// LOCAL / TESTNET sanity (no token addresses -> deploys demo TestERC20Decimals tokens):
//   npx hardhat run scripts/deploy.ts
//
// Env:
//   STABLE_ADDRESS / RWA_ADDRESS   existing token addresses (RWA must report decimals() == 0). If omitted, demo
//                                  tokens are deployed (only sensible on hardhat/testnet).
//   FEE                            pool fee tier (500 | 3000 | 10000), default 3000.
//   INIT_PRICE_STABLE_PER_RWA      initial price as raw stable-units per 1 whole RWA, default 1.
//   SKIP_POOL=1                    deploy core only; do not register/create/initialize a pool.
const ERC20_META_ABI = ['function decimals() view returns (uint8)', 'function symbol() view returns (string)']

async function main() {
  const fee = Number(process.env.FEE ?? FeeAmount.MEDIUM)
  const tickSpacing = (TICK_SPACINGS as Record<number, number>)[fee]
  if (!tickSpacing) throw new Error(`unsupported FEE ${fee}; use 500, 3000 or 10000`)

  const [signer] = await ethers.getSigners()
  const balance = await signer.getBalance()
  console.log(`network: ${network.name} (chainId ${network.config.chainId ?? 'n/a'})`)
  console.log(`signer:  ${signer.address}  balance: ${ethers.utils.formatEther(balance)} (native gas token)`)
  if (balance.isZero() && network.name !== 'hardhat') {
    throw new Error('signer has 0 balance; fund it with the native gas token (RBNT on Redbelly) before deploying')
  }

  // 1. core
  const { poolDeployer, factory } = await deployCore()

  const out: Record<string, unknown> = {
    network: network.name,
    chainId: network.config.chainId ?? null,
    poolDeployer: poolDeployer.address,
    factory: factory.address,
    fee,
    tickSpacing,
  }

  if (process.env.SKIP_POOL === '1') {
    console.log('SKIP_POOL=1 -> core only, no pool created')
  } else {
    // 2. tokens: reuse existing addresses, or deploy demo tokens off-chain networks only
    let stableAddr = process.env.STABLE_ADDRESS
    let rwaAddr = process.env.RWA_ADDRESS
    if (stableAddr && rwaAddr) {
      if (!ethers.utils.isAddress(stableAddr) || !ethers.utils.isAddress(rwaAddr))
        throw new Error('STABLE_ADDRESS / RWA_ADDRESS invalid')
      console.log(`using existing tokens stable=${stableAddr} rwa=${rwaAddr}`)
    } else {
      const devNet = ['hardhat', 'localhost'].includes(network.name) || network.name.toLowerCase().includes('test')
      if (!devNet) {
        throw new Error('refusing to deploy demo tokens on a non-test network; set STABLE_ADDRESS and RWA_ADDRESS')
      }
      const Token = await ethers.getContractFactory('TestERC20Decimals')
      const stable = await (await Token.deploy(constants.MaxUint256.div(2), 6)).deployed()
      const rwa = await (await Token.deploy(BigNumber.from(10).pow(12), 0)).deployed()
      stableAddr = stable.address
      rwaAddr = rwaAddr ?? rwa.address
      console.log(`deployed demo tokens stable(6dp)=${stableAddr} rwa(0dp)=${rwaAddr}`)
    }

    // 3. register stablecoin (owner-only; the deploying EOA is the factory owner)
    if (!(await factory.isStablecoin(stableAddr))) {
      await (await factory.setStablecoin(stableAddr, true)).wait()
      console.log(`registered stablecoin ${stableAddr}`)
    } else {
      console.log(`stablecoin ${stableAddr} already registered`)
    }

    // 4. create pool (factory enforces exactly-one-stable + RWA decimals()==0)
    let poolAddr = await factory.getPool(stableAddr, rwaAddr, fee)
    if (poolAddr === constants.AddressZero) {
      await (await factory.createPool(stableAddr, rwaAddr, fee)).wait()
      poolAddr = await factory.getPool(stableAddr, rwaAddr, fee)
      console.log(`created pool ${poolAddr}`)
    } else {
      console.log(`pool already exists ${poolAddr}`)
    }
    const pool = await ethers.getContractAt('UniswapV3Pool', poolAddr)

    const token0: string = await pool.token0()
    const stableIsToken0 = token0.toLowerCase() === stableAddr.toLowerCase()

    // 5. initialize price if not yet initialized
    const slot0 = await pool.slot0()
    if (slot0.sqrtPriceX96.isZero()) {
      const price = BigNumber.from(process.env.INIT_PRICE_STABLE_PER_RWA ?? '1')
      const [reserve1, reserve0] = stableIsToken0 ? [BigNumber.from(1), price] : [price, BigNumber.from(1)]
      await (await pool.initialize(encodePriceSqrt(reserve1, reserve0))).wait()
      console.log(`initialized price (stablePerRwa=${price.toString()}, stableIsToken0=${stableIsToken0})`)
    } else {
      console.log('pool already initialized')
    }

    Object.assign(out, {
      stable: stableAddr,
      rwa: rwaAddr,
      pool: poolAddr,
      token0,
      token1: await pool.token1(),
      stableIsToken0,
      minTick: getMinTick(tickSpacing),
      maxTick: getMaxTick(tickSpacing),
    })

    // best-effort token metadata for the record
    try {
      const meta = new ethers.Contract(stableAddr, ERC20_META_ABI, signer)
      out.stableDecimals = await meta.decimals()
    } catch {
      /* token may not expose symbol/decimals; ignore */
    }
  }

  const dir = path.join(__dirname, '..', 'deployments')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `${network.name}.json`)
  await fs.writeFile(file, JSON.stringify(out, null, 2))
  console.log(`\ndeployment written to ${file}`)
  console.log(JSON.stringify(out, null, 2))
  console.log(
    '\nNext: set v3-periphery PoolAddress.POOL_INIT_CODE_HASH to keccak256 of this build\u2019s UniswapV3Pool creation code,'
  )
  console.log('and point periphery (SwapRouter / NonfungiblePositionManager / Quoter) at the factory above.')
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
