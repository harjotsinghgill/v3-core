// SPDX-License-Identifier: BUSL-1.1
pragma solidity =0.7.6;

import './interfaces/IUniswapV3PoolDeployer.sol';

import './UniswapV3Pool.sol';

/// @title Standalone Uniswap V3 pool deployer
/// @notice Holds the pool creation bytecode so that it lives OUTSIDE the factory's own runtime code. The vanilla
/// factory embedded this creation code and sat at 24535 bytes (41 bytes under the EIP-170 24576 limit); the
/// stable-fee additions pushed the combined contract over the limit. Extracting the deployer keeps the factory
/// small (it only references this contract) and gives durable headroom for future changes.
/// @dev The CREATE2 deployer of every pool is THIS contract, not the factory. Off-chain/periphery address
/// derivation must therefore use this contract's address (see v3-periphery PeripheryImmutableState.poolDeployer).
contract UniswapV3PoolDeployer is IUniswapV3PoolDeployer {
    struct Parameters {
        address factory;
        address token0;
        address token1;
        uint24 fee;
        int24 tickSpacing;
        bool stableIsToken0;
    }

    /// @inheritdoc IUniswapV3PoolDeployer
    Parameters public override parameters;

    /// @inheritdoc IUniswapV3PoolDeployer
    address public override owner;
    /// @inheritdoc IUniswapV3PoolDeployer
    address public override factoryAddress;

    constructor() {
        owner = msg.sender;
    }

    /// @inheritdoc IUniswapV3PoolDeployer
    function setFactoryAddress(address _factoryAddress) external override {
        require(msg.sender == owner, 'OWNER');
        require(factoryAddress == address(0), 'SET'); // one-time wiring; prevents a hostile factory binding
        require(_factoryAddress != address(0), 'ADDR');
        factoryAddress = _factoryAddress;
        emit FactoryAddressSet(_factoryAddress);
    }

    /// @inheritdoc IUniswapV3PoolDeployer
    function deploy(
        address factory,
        address token0,
        address token1,
        uint24 fee,
        int24 tickSpacing,
        bool stableIsToken0
    ) external override returns (address pool) {
        require(msg.sender == factoryAddress, 'FORBIDDEN'); // only the bound factory may create pools
        parameters = Parameters({
            factory: factory,
            token0: token0,
            token1: token1,
            fee: fee,
            tickSpacing: tickSpacing,
            stableIsToken0: stableIsToken0
        });
        pool = address(new UniswapV3Pool{salt: keccak256(abi.encode(token0, token1, fee))}());
        delete parameters;
    }
}
