// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PoolKey, SwapParams} from "../ArbExecutor.sol";

struct LiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(PoolKey memory key, LiquidityParams memory params, bytes calldata hookData)
        external
        returns (int256, int256);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function take(address currency, address to, uint256 amount) external;
    function sync(address currency) external;
    function settle() external payable returns (uint256);
}

interface IToken {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// Test helper: adds liquidity to Uniswap V4 pools and trades on them, paying from its own
/// balance. Like Uniswap's PositionManager, it remembers what each pool it served is made of.
contract V4Helper {
    IManager public immutable manager;
    mapping(bytes25 => PoolKey) public poolKeys;

    constructor(IManager manager_) {
        manager = manager_;
    }

    receive() external payable {}

    function add(PoolKey calldata key, int24 lower, int24 upper, int256 liquidity) external {
        poolKeys[bytes25(keccak256(abi.encode(key)))] = key;
        manager.unlock(abi.encode(true, key, lower, upper, liquidity, false));
    }

    function swap(PoolKey calldata key, bool zeroForOne, int256 amountIn) external {
        manager.unlock(abi.encode(false, key, int24(0), int24(0), amountIn, zeroForOne));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (bool adding, PoolKey memory key, int24 lower, int24 upper, int256 amount, bool zeroForOne) =
            abi.decode(data, (bool, PoolKey, int24, int24, int256, bool));
        int256 delta;
        if (adding) {
            (delta,) = manager.modifyLiquidity(key, LiquidityParams(lower, upper, amount, 0), "");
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

    /// Pays what is owed to the PoolManager, or takes what it owes us.
    function _square(address currency, int256 delta) private {
        if (delta > 0) {
            manager.take(currency, address(this), uint256(delta));
        } else if (delta < 0 && currency == address(0)) {
            manager.settle{value: uint256(-delta)}();
        } else if (delta < 0) {
            manager.sync(currency);
            IToken(currency).transfer(address(manager), uint256(-delta));
            manager.settle();
        }
    }
}

/// A V4 hook that only watches swaps, and can be told to stop them (a hook can change its mind).
contract WatchingHook {
    bool public closed;
    uint256 public seen;

    function close(bool closed_) external {
        closed = closed_;
    }

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        returns (bytes4, int256, uint24)
    {
        require(!closed, "closed");
        seen++;
        return (this.beforeSwap.selector, 0, 0);
    }
}
