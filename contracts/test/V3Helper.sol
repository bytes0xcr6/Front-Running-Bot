// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IToken {
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IPool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function mint(address recipient, int24 lower, int24 upper, uint128 amount, bytes calldata data)
        external
        returns (uint256, uint256);
    function swap(address recipient, bool zeroForOne, int256 amount, uint160 limit, bytes calldata data)
        external
        returns (int256, int256);
}

/// Test helper: adds liquidity to a V3 pool and trades on it, paying from its own balance.
contract V3Helper {
    function mint(address pool, int24 lower, int24 upper, uint128 amount) external {
        IPool(pool).mint(address(this), lower, upper, amount, "");
    }

    function swap(address pool, bool zeroForOne, int256 amount) external {
        IPool(pool).swap(
            msg.sender,
            zeroForOne,
            amount,
            zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341,
            ""
        );
    }

    function uniswapV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata) external {
        if (owed0 > 0) IToken(IPool(msg.sender).token0()).transfer(msg.sender, owed0);
        if (owed1 > 0) IToken(IPool(msg.sender).token1()).transfer(msg.sender, owed1);
    }

    function uniswapV3SwapCallback(int256 delta0, int256 delta1, bytes calldata) public {
        if (delta0 > 0) IToken(IPool(msg.sender).token0()).transfer(msg.sender, uint256(delta0));
        if (delta1 > 0) IToken(IPool(msg.sender).token1()).transfer(msg.sender, uint256(delta1));
    }

    function pancakeV3SwapCallback(int256 delta0, int256 delta1, bytes calldata data) external {
        uniswapV3SwapCallback(delta0, delta1, data);
    }
}
