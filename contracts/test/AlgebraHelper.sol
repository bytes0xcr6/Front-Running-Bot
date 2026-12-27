// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IToken {
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IAlgebraPool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    // The first address is who is paid back what was sent in excess (today's pools) or who
    // pays (the first version's): this contract in both cases.
    function mint(address first, address recipient, int24 lower, int24 upper, uint128 amount, bytes calldata data)
        external
        returns (uint256, uint256, uint128);
    function swap(address recipient, bool zeroToOne, int256 amount, uint160 limit, bytes calldata data)
        external
        returns (int256, int256);
}

/// Test helper: adds liquidity to an Algebra pool and trades on it, paying from its own balance.
contract AlgebraHelper {
    function mint(address pool, int24 lower, int24 upper, uint128 amount) external {
        IAlgebraPool(pool).mint(address(this), address(this), lower, upper, amount, "");
    }

    function swap(address pool, bool zeroToOne, int256 amount) external {
        IAlgebraPool(pool).swap(
            msg.sender,
            zeroToOne,
            amount,
            zeroToOne ? 4295128740 : 1461446703485210103287273052203988822378723970341,
            ""
        );
    }

    function algebraMintCallback(uint256 owed0, uint256 owed1, bytes calldata) external {
        if (owed0 > 0) IToken(IAlgebraPool(msg.sender).token0()).transfer(msg.sender, owed0);
        if (owed1 > 0) IToken(IAlgebraPool(msg.sender).token1()).transfer(msg.sender, owed1);
    }

    function algebraSwapCallback(int256 delta0, int256 delta1, bytes calldata) external {
        if (delta0 > 0) IToken(IAlgebraPool(msg.sender).token0()).transfer(msg.sender, uint256(delta0));
        if (delta1 > 0) IToken(IAlgebraPool(msg.sender).token1()).transfer(msg.sender, uint256(delta1));
    }
}
