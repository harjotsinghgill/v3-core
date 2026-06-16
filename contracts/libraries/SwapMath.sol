// SPDX-License-Identifier: BUSL-1.1
pragma solidity >=0.5.0;

import './FullMath.sol';
import './SqrtPriceMath.sol';

/// @title Computes the result of a swap within ticks
/// @notice Contains methods for computing the result of a swap within a single tick price range, i.e., a single tick.
/// @dev Stable-fee fork: adds a `feeOnOutput` mode used for the SELL direction (RWA in, stable out), where the swap
/// fee is skimmed from the stable OUTPUT instead of the input. The `feeOnOutput == false` path is byte-for-byte
/// equivalent to vanilla Uniswap V3 and is used for the BUY direction (stable in, RWA out). See docs/SWAP_MATH.md.
library SwapMath {
    /// @notice Computes the result of swapping some amount in, or amount out, given the parameters of the swap
    /// @dev When `feeOnOutput == false`: identical to vanilla V3. The fee, plus the amount in, will never exceed the
    /// amount remaining if the swap's `amountSpecified` is positive.
    /// @dev When `feeOnOutput == true`: the full input enters the curve (no fee carved from input) and the fee is
    /// skimmed from the output. For exactInput the returned `amountOut` is already net of fee; for exactOutput the
    /// `amountRemaining` is interpreted as the NET output desired and the curve targets `grossOut = net / (1 - fee)`.
    /// In both feeOnOutput cases `feeAmount` is denominated in the OUTPUT token (the pool's stablecoin / token0) and
    /// `amountOut` is already net of `feeAmount`.
    /// @param sqrtRatioCurrentX96 The current sqrt price of the pool
    /// @param sqrtRatioTargetX96 The price that cannot be exceeded, from which the direction of the swap is inferred
    /// @param liquidity The usable liquidity
    /// @param amountRemaining How much input or output amount is remaining to be swapped in/out
    /// @param feePips The fee taken, expressed in hundredths of a bip
    /// @param feeOnOutput If true, the fee is skimmed from the output token rather than the input token
    /// @return sqrtRatioNextX96 The price after swapping the amount in/out, not to exceed the price target
    /// @return amountIn The amount to be swapped in, of either token0 or token1, based on the direction of the swap
    /// @return amountOut The amount to be received (net of fee when feeOnOutput), based on the swap direction
    /// @return feeAmount The fee amount, denominated in the input token (vanilla) or output token (feeOnOutput)
    function computeSwapStep(
        uint160 sqrtRatioCurrentX96,
        uint160 sqrtRatioTargetX96,
        uint128 liquidity,
        int256 amountRemaining,
        uint24 feePips,
        bool feeOnOutput
    )
        internal
        pure
        returns (
            uint160 sqrtRatioNextX96,
            uint256 amountIn,
            uint256 amountOut,
            uint256 feeAmount
        )
    {
        if (!feeOnOutput) {
            return computeSwapStepInputFee(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, amountRemaining, feePips);
        }
        return computeSwapStepOutputFee(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, amountRemaining, feePips);
    }

    /// @dev Resolves the gross input/output amounts at the resolved next price. Shared by both fee modes; the
    /// `*ToTarget` shortcuts preserve vanilla gas/rounding when the price target is reached.
    function getAmounts(
        uint160 sqrtRatioCurrentX96,
        uint160 sqrtRatioNextX96,
        uint128 liquidity,
        bool zeroForOne,
        bool exactIn,
        bool max,
        uint256 amountInToTarget,
        uint256 amountOutToTarget
    ) private pure returns (uint256 amountIn, uint256 amountOut) {
        if (zeroForOne) {
            amountIn = max && exactIn
                ? amountInToTarget
                : SqrtPriceMath.getAmount0Delta(sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, true);
            amountOut = max && !exactIn
                ? amountOutToTarget
                : SqrtPriceMath.getAmount1Delta(sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, false);
        } else {
            amountIn = max && exactIn
                ? amountInToTarget
                : SqrtPriceMath.getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioNextX96, liquidity, true);
            amountOut = max && !exactIn
                ? amountOutToTarget
                : SqrtPriceMath.getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioNextX96, liquidity, false);
        }
    }

    /// @dev Vanilla Uniswap V3 fee-on-input behavior. Numerically equivalent to vanilla `computeSwapStep` for
    /// byte-for-byte BUY-direction equivalence.
    function computeSwapStepInputFee(
        uint160 sqrtRatioCurrentX96,
        uint160 sqrtRatioTargetX96,
        uint128 liquidity,
        int256 amountRemaining,
        uint24 feePips
    )
        private
        pure
        returns (
            uint160 sqrtRatioNextX96,
            uint256 amountIn,
            uint256 amountOut,
            uint256 feeAmount
        )
    {
        bool zeroForOne = sqrtRatioCurrentX96 >= sqrtRatioTargetX96;
        bool exactIn = amountRemaining >= 0;

        if (exactIn) {
            uint256 amountRemainingLessFee = FullMath.mulDiv(uint256(amountRemaining), 1e6 - feePips, 1e6);
            amountIn = zeroForOne
                ? SqrtPriceMath.getAmount0Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, true)
                : SqrtPriceMath.getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, true);
            if (amountRemainingLessFee >= amountIn) sqrtRatioNextX96 = sqrtRatioTargetX96;
            else
                sqrtRatioNextX96 = SqrtPriceMath.getNextSqrtPriceFromInput(
                    sqrtRatioCurrentX96,
                    liquidity,
                    amountRemainingLessFee,
                    zeroForOne
                );
        } else {
            amountOut = zeroForOne
                ? SqrtPriceMath.getAmount1Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, false)
                : SqrtPriceMath.getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, false);
            if (uint256(-amountRemaining) >= amountOut) sqrtRatioNextX96 = sqrtRatioTargetX96;
            else
                sqrtRatioNextX96 = SqrtPriceMath.getNextSqrtPriceFromOutput(
                    sqrtRatioCurrentX96,
                    liquidity,
                    uint256(-amountRemaining),
                    zeroForOne
                );
        }

        bool max = sqrtRatioTargetX96 == sqrtRatioNextX96;

        (amountIn, amountOut) = getAmounts(
            sqrtRatioCurrentX96,
            sqrtRatioNextX96,
            liquidity,
            zeroForOne,
            exactIn,
            max,
            amountIn,
            amountOut
        );

        // cap the output amount to not exceed the remaining output amount
        if (!exactIn && amountOut > uint256(-amountRemaining)) {
            amountOut = uint256(-amountRemaining);
        }

        if (exactIn && sqrtRatioNextX96 != sqrtRatioTargetX96) {
            // we didn't reach the target, so take the remainder of the maximum input as fee
            feeAmount = uint256(amountRemaining) - amountIn;
        } else {
            feeAmount = FullMath.mulDivRoundingUp(amountIn, feePips, 1e6 - feePips);
        }
    }

    /// @dev Fee-on-output behavior for the SELL direction (RWA -> stable). The full input enters the curve; the fee
    /// is skimmed from the gross output. `amountOut` is returned net of fee; `feeAmount` is in output-token units.
    function computeSwapStepOutputFee(
        uint160 sqrtRatioCurrentX96,
        uint160 sqrtRatioTargetX96,
        uint128 liquidity,
        int256 amountRemaining,
        uint24 feePips
    )
        private
        pure
        returns (
            uint160 sqrtRatioNextX96,
            uint256 amountIn,
            uint256 amountOut,
            uint256 feeAmount
        )
    {
        bool zeroForOne = sqrtRatioCurrentX96 >= sqrtRatioTargetX96;
        bool exactIn = amountRemaining >= 0;

        // For exactOutput, amountRemaining is the NET output desired; the curve must produce the grossed-up output so
        // that after the fee carve the user receives exactly the net. grossOut = ceil(net * 1e6 / (1e6 - feePips)).
        uint256 grossOutTarget;

        if (exactIn) {
            // full input enters the curve, no fee deducted from the input side
            amountIn = zeroForOne
                ? SqrtPriceMath.getAmount0Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, true)
                : SqrtPriceMath.getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, true);
            if (uint256(amountRemaining) >= amountIn) sqrtRatioNextX96 = sqrtRatioTargetX96;
            else
                sqrtRatioNextX96 = SqrtPriceMath.getNextSqrtPriceFromInput(
                    sqrtRatioCurrentX96,
                    liquidity,
                    uint256(amountRemaining),
                    zeroForOne
                );
        } else {
            grossOutTarget = FullMath.mulDivRoundingUp(uint256(-amountRemaining), 1e6, 1e6 - feePips);
            amountOut = zeroForOne
                ? SqrtPriceMath.getAmount1Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, false)
                : SqrtPriceMath.getAmount0Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, false);
            if (grossOutTarget >= amountOut) sqrtRatioNextX96 = sqrtRatioTargetX96;
            else
                sqrtRatioNextX96 = SqrtPriceMath.getNextSqrtPriceFromOutput(
                    sqrtRatioCurrentX96,
                    liquidity,
                    grossOutTarget,
                    zeroForOne
                );
        }

        bool max = sqrtRatioTargetX96 == sqrtRatioNextX96;

        (amountIn, amountOut) = getAmounts(
            sqrtRatioCurrentX96,
            sqrtRatioNextX96,
            liquidity,
            zeroForOne,
            exactIn,
            max,
            amountIn,
            amountOut
        );

        // cap the gross output to the grossed-up target so we never over-produce on exactOutput
        if (!exactIn && amountOut > grossOutTarget) {
            amountOut = grossOutTarget;
        }

        // Mirror vanilla's dust handling: on an exactIn step that does not reach the tick target, consume the full
        // remaining input (any sub-unit rounding stays with LPs). The fee-on-output path takes no fee from the input,
        // so without this a dust input that fails to move the price would leave amountIn == 0 and the pool's swap loop
        // (which decrements amountSpecifiedRemaining by amountIn only) would never terminate -> out-of-gas revert.
        if (exactIn && sqrtRatioNextX96 != sqrtRatioTargetX96) {
            amountIn = uint256(amountRemaining);
        }

        // skim the fee from the gross output (favor LPs: round the fee up). Subtraction is exact since feeAmount <= amountOut.
        if (amountOut == 0) {
            feeAmount = 0;
        } else {
            feeAmount = FullMath.mulDivRoundingUp(amountOut, feePips, 1e6);
            amountOut -= feeAmount;
        }
    }
}
