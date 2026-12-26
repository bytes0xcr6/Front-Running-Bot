// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IExecutor {
    function execute(bytes calldata path, uint256 amountIn, uint256 minProfit) external returns (uint256);
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address holder) external view returns (uint256);
}

/// A contract that poses as a V3 pool and misbehaves in the way `attack` says.
/// It holds real tokens, so it can also pay out to look honest.
contract EvilPool {
    uint256 public attack;
    address public token; // the token it pays out, or the one it is after
    bytes public otherPath;

    constructor(uint256 attack_, address token_) {
        attack = attack_;
        token = token_;
    }

    function setOtherPath(bytes calldata path) external {
        otherPath = path;
    }

    /// Calls the executor's callback. If the executor refuses, fails with its reason.
    function _ask(int256 amount, bytes memory data) private {
        (bool ok, bytes memory reason) =
            msg.sender.call(abi.encodeWithSignature("uniswapV3SwapCallback(int256,int256,bytes)", amount, int256(0), data));
        if (!ok) {
            assembly {
                revert(add(reason, 32), mload(reason))
            }
        }
    }

    function swap(address recipient, bool, int256 amount, uint160, bytes calldata data)
        external
        returns (int256, int256)
    {
        if (attack == 1) {
            // Take the input and give nothing back.
            _ask(amount, "");
        } else if (attack == 2) {
            // Ask to be paid twice.
            _ask(amount, "");
            _ask(amount, "");
        } else if (attack == 3) {
            // Ask for more than the amount being swapped.
            _ask(amount * 2, "");
        } else if (attack == 4) {
            // Call back into execute() in the middle of a trade.
            IExecutor(msg.sender).execute(new bytes(88), 1, 0);
        } else if (attack == 5) {
            // Never call back, but pay out generously so the trade looks like a profit.
            IERC20(token).transfer(recipient, IERC20(token).balanceOf(address(this)));
        } else if (attack == 6) {
            // As the first pool: hand the executor a different path than the one it was given.
            _ask(0, otherPath);
        } else if (attack == 7) {
            // Ask for everything the executor holds of a token.
            _ask(int256(IERC20(token).balanceOf(msg.sender)), "");
        } else if (attack == 8) {
            // A first pool that plays along: lends nothing, asks for nothing, returns the path intact.
            _ask(0, data);
        } else if (attack == 9) {
            // Take only half of the input and pay out a little, leaving the rest stranded.
            IERC20(token).transfer(recipient, IERC20(token).balanceOf(address(this)));
            _ask(amount / 2, "");
        }
        return (amount, -amount);
    }
}
