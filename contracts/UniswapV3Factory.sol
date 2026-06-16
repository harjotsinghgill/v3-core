// SPDX-License-Identifier: BUSL-1.1
pragma solidity =0.7.6;

import './interfaces/IUniswapV3Factory.sol';
import './interfaces/IUniswapV3PoolDeployer.sol';
import './interfaces/IERC20Metadata.sol';

import './NoDelegateCall.sol';

/// @title Canonical Uniswap V3 factory
/// @notice Deploys Uniswap V3 pools and manages ownership and control over pool protocol fees
/// @dev Stable-fee fork: the pool creation bytecode is held by a standalone UniswapV3PoolDeployer (set at
/// construction) rather than inherited, so the factory's own runtime code stays well under the EIP-170 limit. The
/// CREATE2 deployer of every pool is therefore the poolDeployer contract, not this factory.
contract UniswapV3Factory is IUniswapV3Factory, NoDelegateCall {
    /// @inheritdoc IUniswapV3Factory
    address public override owner;

    /// @inheritdoc IUniswapV3Factory
    address public immutable override poolDeployer;

    /// @inheritdoc IUniswapV3Factory
    mapping(uint24 => int24) public override feeAmountTickSpacing;
    /// @inheritdoc IUniswapV3Factory
    mapping(address => mapping(address => mapping(uint24 => address))) public override getPool;
    /// @inheritdoc IUniswapV3Factory
    mapping(address => bool) public override isStablecoin;

    /// @param _poolDeployer The standalone pool deployer this factory creates pools through. The deployer must be
    /// wired back to this factory via UniswapV3PoolDeployer.setFactoryAddress(factory) before createPool will work.
    constructor(address _poolDeployer) {
        require(_poolDeployer != address(0));
        poolDeployer = _poolDeployer;

        owner = msg.sender;
        emit OwnerChanged(address(0), msg.sender);

        feeAmountTickSpacing[500] = 10;
        emit FeeAmountEnabled(500, 10);
        feeAmountTickSpacing[3000] = 60;
        emit FeeAmountEnabled(3000, 60);
        feeAmountTickSpacing[10000] = 200;
        emit FeeAmountEnabled(10000, 200);
    }

    /// @inheritdoc IUniswapV3Factory
    function createPool(
        address tokenA,
        address tokenB,
        uint24 fee
    ) external override noDelegateCall returns (address pool) {
        require(tokenA != tokenB);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0));
        // stable-fee fork: exactly one token must be a registered stablecoin; the other is the RWA.
        bool stableIsToken0 = isStablecoin[token0];
        bool stableIsToken1 = isStablecoin[token1];
        require(stableIsToken0 != stableIsToken1, 'STABLE');
        // RWA (the non-stable token) must have zero decimals (integer whole units)
        address rwa = stableIsToken0 ? token1 : token0;
        require(IERC20Metadata(rwa).decimals() == 0, 'RWA_DEC');
        int24 tickSpacing = feeAmountTickSpacing[fee];
        require(tickSpacing != 0);
        require(getPool[token0][token1][fee] == address(0));
        pool = IUniswapV3PoolDeployer(poolDeployer).deploy(
            address(this),
            token0,
            token1,
            fee,
            tickSpacing,
            stableIsToken0
        );
        getPool[token0][token1][fee] = pool;
        // populate mapping in the reverse direction, deliberate choice to avoid the cost of comparing addresses
        getPool[token1][token0][fee] = pool;
        emit PoolCreated(token0, token1, fee, tickSpacing, pool);
    }

    /// @inheritdoc IUniswapV3Factory
    function setStablecoin(address token, bool approved) external override {
        require(msg.sender == owner);
        require(token != address(0));
        isStablecoin[token] = approved;
        emit StablecoinSet(token, approved);
    }

    /// @inheritdoc IUniswapV3Factory
    function setOwner(address _owner) external override {
        require(msg.sender == owner);
        emit OwnerChanged(owner, _owner);
        owner = _owner;
    }

    /// @inheritdoc IUniswapV3Factory
    function enableFeeAmount(uint24 fee, int24 tickSpacing) public override {
        require(msg.sender == owner);
        require(fee < 1000000);
        // tick spacing is capped at 16384 to prevent the situation where tickSpacing is so large that
        // TickBitmap#nextInitializedTickWithinOneWord overflows int24 container from a valid tick
        // 16384 ticks represents a >5x price change with ticks of 1 bips
        require(tickSpacing > 0 && tickSpacing < 16384);
        require(feeAmountTickSpacing[fee] == 0);

        feeAmountTickSpacing[fee] = tickSpacing;
        emit FeeAmountEnabled(fee, tickSpacing);
    }
}
