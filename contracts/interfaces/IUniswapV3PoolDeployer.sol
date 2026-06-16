// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity >=0.5.0;

/// @title An interface for a contract that is capable of deploying Uniswap V3 Pools
/// @notice A contract that constructs a pool must implement this to pass arguments to the pool
/// @dev This is used to avoid having constructor arguments in the pool contract, which results in the init code hash
/// of the pool being constant allowing the CREATE2 address of the pool to be cheaply computed on-chain
interface IUniswapV3PoolDeployer {
    /// @notice Emitted once when the factory that is permitted to call deploy() is bound to this deployer
    /// @param factoryAddress The factory address that was bound
    event FactoryAddressSet(address indexed factoryAddress);

    /// @notice Get the parameters to be used in constructing the pool, set transiently during pool creation.
    /// @dev Called by the pool constructor to fetch the parameters of the pool
    /// Returns factory The factory address
    /// Returns token0 The first token of the pool by address sort order
    /// Returns token1 The second token of the pool by address sort order
    /// Returns fee The fee collected upon every swap in the pool, denominated in hundredths of a bip
    /// Returns tickSpacing The minimum number of ticks between initialized ticks
    /// Returns stableIsToken0 True if the registered stablecoin sorted to token0, false if it sorted to token1
    function parameters()
        external
        view
        returns (
            address factory,
            address token0,
            address token1,
            uint24 fee,
            int24 tickSpacing,
            bool stableIsToken0
        );

    /// @notice The address allowed to wire the factory (the deployer of this contract)
    function owner() external view returns (address);

    /// @notice The factory permitted to call deploy(). Zero until wired via setFactoryAddress.
    function factoryAddress() external view returns (address);

    /// @notice One-time wiring of the factory permitted to create pools through this deployer
    /// @dev Callable only by owner and only while factoryAddress is unset
    /// @param _factoryAddress The factory contract address
    function setFactoryAddress(address _factoryAddress) external;

    /// @notice Deploys a pool with the given parameters. Callable only by the bound factory.
    /// @param factory The factory address recorded on the pool
    /// @param token0 The first token of the pool by address sort order
    /// @param token1 The second token of the pool by address sort order
    /// @param fee The fee collected upon every swap in the pool, denominated in hundredths of a bip
    /// @param tickSpacing The spacing between usable ticks
    /// @param stableIsToken0 True if the registered stablecoin sorted to token0, false if it sorted to token1
    /// @return pool The address of the deployed pool
    function deploy(
        address factory,
        address token0,
        address token1,
        uint24 fee,
        int24 tickSpacing,
        bool stableIsToken0
    ) external returns (address pool);
}
