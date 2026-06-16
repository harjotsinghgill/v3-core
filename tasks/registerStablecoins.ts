import { task } from 'hardhat/config'

// One-time migration: register the known Redbelly stablecoins in the stable-fee UniswapV3Factory.
//
// The four production stablecoin addresses (AUDD, AUDM, AUDF, AUDX) are supplied via env vars so this script
// carries no hardcoded production addresses. Set them before running, e.g.:
//
//   STABLE_AUDD=0x... STABLE_AUDM=0x... STABLE_AUDF=0x... STABLE_AUDX=0x... \
//     npx hardhat register-stablecoins --factory 0x<factory> --network <net>
//
// Idempotent: tokens already registered are skipped.
const KNOWN_STABLES = ['AUDD', 'AUDM', 'AUDF', 'AUDX'] as const

task('register-stablecoins', 'Registers the known Redbelly stablecoins in a stable-fee UniswapV3Factory')
  .addParam('factory', 'Address of the deployed UniswapV3Factory')
  .setAction(async (args, hre) => {
    const { ethers } = hre
    const [signer] = await ethers.getSigners()
    const factory = await ethers.getContractAt('UniswapV3Factory', args.factory, signer)

    const owner: string = await factory.owner()
    if (owner.toLowerCase() !== (await signer.getAddress()).toLowerCase()) {
      throw new Error(`signer ${await signer.getAddress()} is not factory owner ${owner}`)
    }

    for (const symbol of KNOWN_STABLES) {
      const addr = process.env[`STABLE_${symbol}`]
      if (!addr) {
        console.warn(`skip ${symbol}: env STABLE_${symbol} not set`)
        continue
      }
      if (!ethers.utils.isAddress(addr)) {
        throw new Error(`${symbol}: invalid address ${addr}`)
      }
      if (await factory.isStablecoin(addr)) {
        console.log(`skip ${symbol} (${addr}): already registered`)
        continue
      }
      const tx = await factory.setStablecoin(addr, true)
      console.log(`register ${symbol} (${addr}) -> tx ${tx.hash}`)
      await tx.wait()
    }
    console.log('done')
  })
