// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity >=0.5.0;

/// @title Minimal ERC20 metadata interface
/// @notice Subset of the ERC20 metadata extension needed by the factory to validate RWA tokens
interface IERC20Metadata {
    /// @notice Returns the number of decimals the token uses
    /// @dev RWA tokens registered in stable-fee pools must report 0 decimals (whole-unit accounting)
    function decimals() external view returns (uint8);
}
