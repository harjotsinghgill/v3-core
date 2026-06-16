// SPDX-License-Identifier: UNLICENSED
pragma solidity =0.7.6;

import '../interfaces/IUniswapV3PoolDeployer.sol';

import './MockTimeUniswapV3Pool.sol';

contract MockTimeUniswapV3PoolDeployer is IUniswapV3PoolDeployer {
    struct Parameters {
        address factory;
        address token0;
        address token1;
        uint24 fee;
        int24 tickSpacing;
        bool stableIsToken0;
    }

    Parameters public override parameters;

    // present to satisfy IUniswapV3PoolDeployer; unused by the mock, which is called directly by tests
    address public override owner;
    address public override factoryAddress;

    event PoolDeployed(address pool);

    function setFactoryAddress(address _factoryAddress) external override {
        factoryAddress = _factoryAddress;
        emit FactoryAddressSet(_factoryAddress);
    }

    function deploy(
        address factory,
        address token0,
        address token1,
        uint24 fee,
        int24 tickSpacing,
        bool stableIsToken0
    ) external override returns (address pool) {
        parameters = Parameters({
            factory: factory,
            token0: token0,
            token1: token1,
            fee: fee,
            tickSpacing: tickSpacing,
            stableIsToken0: stableIsToken0
        });
        pool = address(
            new MockTimeUniswapV3Pool{salt: keccak256(abi.encodePacked(token0, token1, fee, tickSpacing))}()
        );
        emit PoolDeployed(pool);
        delete parameters;
    }
}
