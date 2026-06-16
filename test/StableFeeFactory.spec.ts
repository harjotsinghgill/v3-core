import { Wallet, BigNumber, constants } from 'ethers'
import { ethers, waffle } from 'hardhat'
import { UniswapV3Factory } from '../typechain/UniswapV3Factory'
import { TestERC20 } from '../typechain/TestERC20'
import { TestERC20Decimals } from '../typechain/TestERC20Decimals'
import { expect } from './shared/expect'
import { FeeAmount } from './shared/utilities'

const { AddressZero } = constants

// Stable-fee fork: §3.1 factory topology + stablecoin registry.
describe('UniswapV3Factory (stable-fee)', () => {
  let wallet: Wallet, other: Wallet

  let factory: UniswapV3Factory
  let stable: TestERC20
  let rwa: TestERC20Decimals // decimals() == 0

  before('get signers', async () => {
    ;[wallet, other] = await (ethers as any).getSigners()
  })

  beforeEach('deploy factory + tokens', async () => {
    // stable-fee fork: deploy the standalone pool deployer, then the factory bound to it, then wire the two
    const poolDeployer = await (await ethers.getContractFactory('UniswapV3PoolDeployer')).deploy()
    factory = (await (await ethers.getContractFactory('UniswapV3Factory')).deploy(
      poolDeployer.address
    )) as UniswapV3Factory
    await poolDeployer.setFactoryAddress(factory.address)
    stable = (await (await ethers.getContractFactory('TestERC20')).deploy(BigNumber.from(2).pow(255))) as TestERC20
    const rwaFactory = await ethers.getContractFactory('TestERC20Decimals')
    rwa = (await rwaFactory.deploy(BigNumber.from(1_000_000), 0)) as TestERC20Decimals
  })

  describe('#setStablecoin', () => {
    it('owner can register and revoke a stablecoin and emits StablecoinSet', async () => {
      await expect(factory.setStablecoin(stable.address, true))
        .to.emit(factory, 'StablecoinSet')
        .withArgs(stable.address, true)
      expect(await factory.isStablecoin(stable.address)).to.eq(true)
      await expect(factory.setStablecoin(stable.address, false))
        .to.emit(factory, 'StablecoinSet')
        .withArgs(stable.address, false)
      expect(await factory.isStablecoin(stable.address)).to.eq(false)
    })

    it('reverts when called by non-owner', async () => {
      await expect(factory.connect(other).setStablecoin(stable.address, true)).to.be.reverted
    })

    it('reverts for the zero address', async () => {
      await expect(factory.setStablecoin(AddressZero, true)).to.be.reverted
    })
  })

  describe('#createPool', () => {
    beforeEach('register the stable', async () => {
      await factory.setStablecoin(stable.address, true)
    })

    it('creates a pool with vanilla address-sort ordering and a correct stable-slot tag', async () => {
      await factory.createPool(stable.address, rwa.address, FeeAmount.MEDIUM)
      const poolAddress = await factory.getPool(stable.address, rwa.address, FeeAmount.MEDIUM)
      expect(poolAddress).to.not.eq(AddressZero)
      // reverse lookup populated
      expect(await factory.getPool(rwa.address, stable.address, FeeAmount.MEDIUM)).to.eq(poolAddress)

      const pool = (await ethers.getContractFactory('UniswapV3Pool')).attach(poolAddress)
      // token0/token1 follow vanilla address sort
      const [sorted0, sorted1] =
        stable.address.toLowerCase() < rwa.address.toLowerCase()
          ? [stable.address, rwa.address]
          : [rwa.address, stable.address]
      expect(await pool.token0()).to.eq(sorted0)
      expect(await pool.token1()).to.eq(sorted1)
      // stable-slot tag + role getters are correct regardless of sort
      expect(await pool.stableIsToken0()).to.eq(stable.address.toLowerCase() < rwa.address.toLowerCase())
      expect(await pool.stable()).to.eq(stable.address)
      expect(await pool.rwa()).to.eq(rwa.address)
    })

    it('emits PoolCreated', async () => {
      await expect(factory.createPool(stable.address, rwa.address, FeeAmount.MEDIUM)).to.emit(factory, 'PoolCreated')
    })

    it('reverts if stable not registered', async () => {
      const other = (await (await ethers.getContractFactory('TestERC20')).deploy(1000)) as TestERC20
      await expect(factory.createPool(other.address, rwa.address, FeeAmount.MEDIUM)).to.be.reverted
    })

    it('reverts if rwa is itself a registered stable', async () => {
      const stable2 = (await (await ethers.getContractFactory('TestERC20')).deploy(1000)) as TestERC20
      await factory.setStablecoin(stable2.address, true)
      await expect(factory.createPool(stable.address, stable2.address, FeeAmount.MEDIUM)).to.be.reverted
    })

    it('reverts if rwa decimals != 0', async () => {
      const rwa18 = (await (await ethers.getContractFactory('TestERC20Decimals')).deploy(
        1000,
        18
      )) as TestERC20Decimals
      await expect(factory.createPool(stable.address, rwa18.address, FeeAmount.MEDIUM)).to.be.reverted
    })

    it('reverts for identical tokens', async () => {
      await expect(factory.createPool(stable.address, stable.address, FeeAmount.MEDIUM)).to.be.reverted
    })

    it('reverts for zero address', async () => {
      await expect(factory.createPool(stable.address, AddressZero, FeeAmount.MEDIUM)).to.be.reverted
    })

    it('reverts for disabled fee', async () => {
      await expect(factory.createPool(stable.address, rwa.address, 1234)).to.be.reverted
    })

    it('reverts if pool already exists', async () => {
      await factory.createPool(stable.address, rwa.address, FeeAmount.MEDIUM)
      await expect(factory.createPool(stable.address, rwa.address, FeeAmount.MEDIUM)).to.be.reverted
      // reverse argument order resolves to the same sorted pair, so it is rejected as already-existing
      await expect(factory.createPool(rwa.address, stable.address, FeeAmount.MEDIUM)).to.be.reverted
    })
  })
})
