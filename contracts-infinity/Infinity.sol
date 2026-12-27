// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// PancakeSwap Infinity's own contracts, compiled as they are for the tests
// (see foundry.toml, profile "infinity"): the Vault and the pool manager of
// its concentrated-liquidity pools.
import {Vault} from "infinity-core/src/Vault.sol";
import {CLPoolManager} from "infinity-core/src/pool-cl/CLPoolManager.sol";
