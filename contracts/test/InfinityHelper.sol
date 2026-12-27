// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {InfinityKey, SwapParams} from "../ArbExecutor.sol";

struct InfinityLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IInfinityPools {
    function modifyLiquidity(InfinityKey memory key, InfinityLiquidityParams memory params, bytes calldata hookData)
        external
        returns (int256, int256);
    function swap(InfinityKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
}

interface IInfinityVault {
    function lock(bytes calldata data) external returns (bytes memory);
    function take(address currency, address to, uint256 amount) external;
    function sync(address currency) external;
    function settle() external payable returns (uint256);
}

interface IToken {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// Test helper: adds liquidity to PancakeSwap Infinity pools and trades on them, paying
/// from its own balance.
contract InfinityHelper {
    IInfinityVault public immutable vault;
    IInfinityPools public immutable manager;

    constructor(IInfinityVault vault_, IInfinityPools manager_) {
        vault = vault_;
        manager = manager_;
    }

    receive() external payable {}

    function add(InfinityKey calldata key, int24 lower, int24 upper, int256 liquidity) external {
        vault.lock(abi.encode(true, key, lower, upper, liquidity, false));
    }

    function swap(InfinityKey calldata key, bool zeroForOne, int256 amountIn) external {
        vault.lock(abi.encode(false, key, int24(0), int24(0), amountIn, zeroForOne));
    }

    function lockAcquired(bytes calldata data) external returns (bytes memory) {
        (bool adding, InfinityKey memory key, int24 lower, int24 upper, int256 amount, bool zeroForOne) =
            abi.decode(data, (bool, InfinityKey, int24, int24, int256, bool));
        int256 delta;
        if (adding) {
            (delta,) = manager.modifyLiquidity(key, InfinityLiquidityParams(lower, upper, amount, 0), "");
        } else {
            delta = manager.swap(
                key,
                SwapParams(zeroForOne, -amount, zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341),
                ""
            );
        }
        _square(key.currency0, delta >> 128);
        _square(key.currency1, int256(int128(delta)));
        return "";
    }

    /// Pays what is owed to the Vault, or takes what it owes us.
    function _square(address currency, int256 delta) private {
        if (delta > 0) {
            vault.take(currency, address(this), uint256(delta));
        } else if (delta < 0 && currency == address(0)) {
            vault.settle{value: uint256(-delta)}();
        } else if (delta < 0) {
            vault.sync(currency);
            IToken(currency).transfer(address(vault), uint256(-delta));
            vault.settle();
        }
    }
}

/// An Infinity hook that only watches swaps, and can be told to stop them.
contract InfinityWatchingHook {
    bool public closed;
    uint256 public seen;

    function close(bool closed_) external {
        closed = closed_;
    }

    /// Which of its functions the pool manager must call: only beforeSwap (bit 6).
    function getHooksRegistrationBitmap() external pure returns (uint16) {
        return 1 << 6;
    }

    function beforeSwap(address, InfinityKey calldata, SwapParams calldata, bytes calldata)
        external
        returns (bytes4, int256, uint24)
    {
        require(!closed, "closed");
        seen++;
        return (this.beforeSwap.selector, 0, 0);
    }
}
