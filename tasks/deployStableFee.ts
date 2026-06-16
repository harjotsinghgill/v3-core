import { task } from 'hardhat/config'

// Deploys the stable-fee Uniswap V3 core: the standalone pool deployer, the factory bound to it, and wires the two.
// Optionally registers the known Redbelly stablecoins (same env vars as register-stablecoins).
//
// IMPORTANT: deploy the PRODUCTION build so the pool deployer is within the EIP-170 24576-byte limit:
//
//   STRIP=1 npx hardhat compile
//   STRIP=1 npx hardhat deploy-stable-fee --network <net>
//
// The deploy order is mandatory and enforced on-chain:
//   1. deploy UniswapV3PoolDeployer            (holds the pool creation code; owner = deployer EOA)
//   2. deploy UniswapV3Factory(poolDeployer)   (records the deployer; owner = deployer EOA)
//   3. poolDeployer.setFactoryAddress(factory) (one-time; only then can the factory create pools)
const KNOWN_STABLES = ['AUDD', 'AUDM', 'AUDF', 'AUDX'] as const

task('deploy-stable-fee', 'Deploys the stable-fee pool deployer + factory, wires them, and (optionally) registers stables')
  .addFlag('registerStables', 'Also register the known stablecoins from STABLE_<SYMBOL> env vars')
  .setAction(async (args, hre) => {
    const { ethers } = hre
    const [signer] = await ethers.getSigners()
    const from = await signer.getAddress()
    console.log(`deployer EOA: ${from}`)

    const EIP170 = 24576

    const poolDeployer = await (await ethers.getContractFactory('UniswapV3PoolDeployer')).deploy()
    await poolDeployer.deployed()
    const deployerCode = await ethers.provider.getCode(poolDeployer.address)
    const deployerSize = (deployerCode.length - 2) / 2
    console.log(`UniswapV3PoolDeployer: ${poolDeployer.address} (${deployerSize} bytes)`)
    if (deployerSize > EIP170) {
      throw new Error(
        `pool deployer is ${deployerSize} bytes > EIP-170 limit ${EIP170}. Recompile with STRIP=1 before deploying.`
      )
    }

    const factory = await (await ethers.getContractFactory('UniswapV3Factory')).deploy(poolDeployer.address)
    await factory.deployed()
    console.log(`UniswapV3Factory:      ${factory.address}`)

    const wireTx = await poolDeployer.setFactoryAddress(factory.address)
    await wireTx.wait()
    console.log(`wired poolDeployer -> factory (tx ${wireTx.hash})`)

    // sanity check the wiring
    if ((await factory.poolDeployer()).toLowerCase() !== poolDeployer.address.toLowerCase())
      throw new Error('factory.poolDeployer() mismatch')
    if ((await poolDeployer.factoryAddress()).toLowerCase() !== factory.address.toLowerCase())
      throw new Error('poolDeployer.factoryAddress() mismatch')

    if (args.registerStables) {
      for (const symbol of KNOWN_STABLES) {
        const addr = process.env[`STABLE_${symbol}`]
        if (!addr) {
          console.warn(`skip ${symbol}: env STABLE_${symbol} not set`)
          continue
        }
        if (!ethers.utils.isAddress(addr)) throw new Error(`${symbol}: invalid address ${addr}`)
        const tx = await factory.setStablecoin(addr, true)
        await tx.wait()
        console.log(`registered ${symbol} (${addr}) -> tx ${tx.hash}`)
      }
    }

    console.log('\nDONE. Summary:')
    console.log(`  poolDeployer = ${poolDeployer.address}`)
    console.log(`  factory      = ${factory.address}`)
    console.log('Set v3-periphery PoolAddress.POOL_INIT_CODE_HASH to the keccak256 of this build’s pool creation code,')
    console.log('and deploy periphery (SwapRouter/NonfungiblePositionManager/Quoter) pointing at the factory above.')
  })
