import { ethers, waffle } from 'hardhat'
import { BigNumber, Wallet, constants, utils } from 'ethers'
import { expect } from './shared/expect'
import { UniswapV3Factory } from '../typechain/UniswapV3Factory'
import { UniswapV3PoolDeployer } from '../typechain/UniswapV3PoolDeployer'
import { TestERC20 } from '../typechain/TestERC20'
import { TestERC20Decimals } from '../typechain/TestERC20Decimals'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const POOL_CREATION_CODE: string = require('../artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json').bytecode
// eslint-disable-next-line @typescript-eslint/no-var-requires
const DEPLOYER_RUNTIME: string = require('../artifacts/contracts/UniswapV3PoolDeployer.sol/UniswapV3PoolDeployer.json')
  .deployedBytecode

const FEE = 3000
const EIP170_LIMIT = 24576

// Stable-fee fork: the pool creation code lives in a standalone UniswapV3PoolDeployer so the factory stays well under
// EIP-170. These tests cover the deployer/factory wiring, its access control, CREATE2 address parity, and (under the
// production STRIP=1 build) the deployer's deployed-bytecode size.
describe('UniswapV3PoolDeployer (stable-fee extraction)', () => {
  let wallet: Wallet, other: Wallet

  let deployer: UniswapV3PoolDeployer
  let factory: UniswapV3Factory
  let stable: TestERC20
  let rwa: TestERC20Decimals

  before('signers', async () => {
    ;[wallet, other] = await (ethers as any).getSigners()
  })

  beforeEach('deploy + wire deployer/factory', async () => {
    deployer = (await (await ethers.getContractFactory('UniswapV3PoolDeployer')).deploy()) as UniswapV3PoolDeployer
    factory = (await (await ethers.getContractFactory('UniswapV3Factory')).deploy(
      deployer.address
    )) as UniswapV3Factory
    await deployer.setFactoryAddress(factory.address)

    stable = (await (await ethers.getContractFactory('TestERC20')).deploy(BigNumber.from(2).pow(255))) as TestERC20
    rwa = (await (await ethers.getContractFactory('TestERC20Decimals')).deploy(
      BigNumber.from(1_000_000),
      0
    )) as TestERC20Decimals
    await factory.setStablecoin(stable.address, true)
  })

  it('wires factory <-> deployer and exposes the deployer from the factory', async () => {
    expect(await factory.poolDeployer()).to.eq(deployer.address)
    expect(await deployer.factoryAddress()).to.eq(factory.address)
    expect(await deployer.owner()).to.eq(wallet.address)
  })

  describe('#setFactoryAddress', () => {
    it('cannot be called by a non-owner', async () => {
      const fresh = (await (await ethers.getContractFactory('UniswapV3PoolDeployer')).deploy()) as UniswapV3PoolDeployer
      await expect(fresh.connect(other).setFactoryAddress(other.address)).to.be.reverted
    })

    it('cannot be set twice', async () => {
      await expect(deployer.setFactoryAddress(other.address)).to.be.reverted
    })

    it('cannot be set to the zero address', async () => {
      const fresh = (await (await ethers.getContractFactory('UniswapV3PoolDeployer')).deploy()) as UniswapV3PoolDeployer
      await expect(fresh.setFactoryAddress(constants.AddressZero)).to.be.reverted
    })
  })

  describe('#deploy', () => {
    it('reverts when called by anyone other than the bound factory', async () => {
      await expect(
        deployer.deploy(factory.address, stable.address, rwa.address, FEE, 60, true)
      ).to.be.reverted
    })

    it('createPool through the factory deploys a pool at the CREATE2 address derived from the DEPLOYER', async () => {
      await factory.createPool(stable.address, rwa.address, FEE)
      const pool = await factory.getPool(stable.address, rwa.address, FEE)
      expect(pool).to.not.eq(constants.AddressZero)

      // address must be derived from the deployer (not the factory): keccak256(0xff ++ deployer ++ salt ++ initHash)
      const [token0, token1] =
        stable.address.toLowerCase() < rwa.address.toLowerCase()
          ? [stable.address, rwa.address]
          : [rwa.address, stable.address]
      const salt = utils.keccak256(utils.defaultAbiCoder.encode(['address', 'address', 'uint24'], [token0, token1, FEE]))
      const initCodeHash = utils.keccak256(POOL_CREATION_CODE)
      const expected = utils.getCreate2Address(deployer.address, salt, initCodeHash)
      expect(pool).to.eq(expected)

      // and it must NOT match the (wrong) factory-based derivation
      const wrong = utils.getCreate2Address(factory.address, salt, initCodeHash)
      expect(pool).to.not.eq(wrong)
    })
  })

  // Size guard only meaningful for the production build (STRIP=1) that is actually deployed to mainnet; the default
  // (unstripped) build keeps revert strings and intentionally exceeds the limit on the unlimited-size hardhat net.
  ;(process.env.STRIP === '1' ? it : it.skip)(
    'deployer deployed bytecode is within the EIP-170 limit (STRIP=1 build)',
    async () => {
      const size = (DEPLOYER_RUNTIME.length - 2) / 2
      expect(size).to.be.lte(EIP170_LIMIT)
    }
  )
})
