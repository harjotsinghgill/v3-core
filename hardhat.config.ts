import 'hardhat-typechain'
import '@nomiclabs/hardhat-ethers'
import '@nomiclabs/hardhat-waffle'
import '@nomiclabs/hardhat-etherscan'
import './tasks/registerStablecoins'
import './tasks/deployStableFee'

// stable-fee fork: production/packaging builds set STRIP=1 to strip revert strings from the pool + pool deployer so
// the deployer's runtime code (which embeds the pool creation code) stays under the EIP-170 24576-byte limit and is
// deployable on mainnet. The default (unstripped) build keeps revert strings so v3-core's own tests can assert
// `revertedWith('...')`; that build exceeds the limit but only runs on the hardhat network (allowUnlimitedContractSize).
// IMPORTANT: the build packed into v3-periphery and deployed to mainnet MUST be the STRIP=1 build, and
// v3-periphery PoolAddress.POOL_INIT_CODE_HASH must equal that build's pool creation-code hash.
const STRIP_REVERT_STRINGS = process.env.STRIP === '1'

// Real-network signer: export PRIVATE_KEY (0x-prefixed) of an account funded with the chain's native gas token
// (RBNT on Redbelly). Left empty for the in-memory hardhat network, which uses its own unlocked accounts.
const accounts = process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : []
const poolOverrideSettings = {
  version: '0.7.6',
  settings: {
    optimizer: { enabled: true, runs: 800 },
    metadata: { bytecodeHash: 'none' },
    ...(STRIP_REVERT_STRINGS ? { debug: { revertStrings: 'strip' } } : {}),
  },
}

export default {
  networks: {
    hardhat: {
      // stable-fee fork: the default (test) build keeps revert strings, so the UniswapV3PoolDeployer (which embeds
      // the pool creation code) exceeds the EIP-170 24576-byte limit. allowUnlimitedContractSize lets the full test
      // suite run on the hardhat network. The PRODUCTION build (STRIP=1) strips revert strings and brings the
      // deployer to ~23889 bytes (under the limit) so it is deployable on real chains. See the solidity.overrides
      // block, docs/STORAGE_LAYOUT.md, and CHANGELOG.md.
      allowUnlimitedContractSize: true,
    },
    mainnet: {
      url: `https://mainnet.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    ropsten: {
      url: `https://ropsten.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    rinkeby: {
      url: `https://rinkeby.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    goerli: {
      url: `https://goerli.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    kovan: {
      url: `https://kovan.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    arbitrumRinkeby: {
      url: `https://arbitrum-rinkeby.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    arbitrum: {
      url: `https://arbitrum-mainnet.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    optimismKovan: {
      url: `https://optimism-kovan.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    optimism: {
      url: `https://optimism-mainnet.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    mumbai: {
      url: `https://polygon-mumbai.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    polygon: {
      url: `https://polygon-mainnet.infura.io/v3/${process.env.INFURA_API_KEY}`,
    },
    bnb: {
      url: `https://bsc-dataseed.binance.org/`,
    },
    // Redbelly Network (EVM L1, native gas token RBNT). Override RPC via REDBELLY_RPC_URL if needed.
    redbelly: {
      url: process.env.REDBELLY_RPC_URL ?? 'https://governors.mainnet.redbelly.network',
      chainId: 151,
      accounts,
    },
    redbellyTestnet: {
      url: process.env.REDBELLY_TESTNET_RPC_URL ?? 'https://governors.testnet.redbelly.network',
      chainId: 153,
      accounts,
    },
  },
  etherscan: {
    // Your API key for Etherscan
    // Obtain one at https://etherscan.io/
    apiKey: process.env.ETHERSCAN_API_KEY,
  },
  solidity: {
    compilers: [
      {
        version: '0.7.6',
        settings: {
          optimizer: { enabled: true, runs: 800 },
          metadata: {
            // do not include the metadata hash, since this is machine dependent
            // and we want all generated code to be deterministic
            // https://docs.soliditylang.org/en/v0.7.6/metadata.html
            bytecodeHash: 'none',
          },
        },
      },
    ],
    overrides: {
      // The pool and the deployer share the SAME settings: the deployer embeds the pool CREATION code via
      // `new UniswapV3Pool()`, so both must be compiled identically — otherwise the deployer would carry a
      // differently-optimized copy of the pool and the deployed pool would not match the standalone pool artifact's
      // init code hash. Under STRIP=1 both have revert strings stripped to fit the deployer under EIP-170.
      'contracts/UniswapV3Pool.sol': poolOverrideSettings,
      'contracts/UniswapV3PoolDeployer.sol': poolOverrideSettings,
    },
  },
}
