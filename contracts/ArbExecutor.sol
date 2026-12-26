// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Runs one arbitrage cycle (token A -> ... -> token A) across Uniswap V2 style
/// pairs, Uniswap V3 style pools and Uniswap V4 pools, in a single transaction.
///
/// It needs no capital: the first pool hands over its output before it is paid
/// (a flash swap), the other swaps turn that output back into the first token,
/// and the first pool is paid from the result. Unless the trade ends with a
/// gain of at least `minProfit` (and more than zero), everything reverts and
/// only gas is spent.
///
/// `attempt` is the same trade for when the market may have moved since the
/// bot looked: the contract first reads the pools as they are right now, and
/// if the gap is gone it stops there, having spent little. If the gap is still
/// there it sizes the trade for the pools as they are, not as they were.
///
/// Uniswap V4 keeps all its pools in one contract, the PoolManager, which only
/// trades while it is unlocked and settles what is owed when it locks again. A
/// cycle with a V4 pool in it runs whole inside one unlock: swaps that follow
/// each other there cost no token transfers at all, and only the difference is
/// paid or collected. V4 pools may hold the chain's native coin itself: the
/// path then names its wrapped token, and the coin is wrapped and unwrapped on
/// the way.
///
/// The gain goes to `owner` at the end of every call, so in normal use the
/// contract holds nothing between transactions. Each hop trades only what the
/// previous hop delivered, never tokens that were already sitting here, so the
/// `operator` key the bot uses cannot be used to move them: tokens that end up
/// here by mistake wait for the owner's `rescue`.
contract ArbExecutor {
    address public immutable owner;
    address public operator;

    // What the next pool callback must match. Transient storage is cleared at the
    // end of every transaction.
    address private transient _pool; // the only pool allowed to call back, once
    uint256 private transient _mode; // 1: first hop V2, 2: first hop V3, 3: later V3 hop, 4: unlocking the V4 PoolManager
    bytes32 private transient _pathHash; // the path execute() was given
    uint256 private transient _held; // second token already here before the trade
    address private transient _payToken; // later V3 hop: the token we pay with
    uint256 private transient _payAmount; // first hop V2: what we owe; later V3 hop: exactly what we pay

    uint256 private constant HOP = 44; // bytes per hop: pool 20, tokenIn 20, flags 1, fee 3
    uint256 private constant V4_EXTRA = 23; // more bytes for a V4 hop: hooks 20, tick spacing 3
    uint256 private constant V4_POOLS_SLOT = 6; // where the PoolManager keeps its pools
    uint256 private constant FEE_UNITS = 1_000_000;
    uint160 private constant MIN_PRICE = 4295128739 + 1;
    uint160 private constant MAX_PRICE = 1461446703485210103287273052203988822378723970342 - 1;

    error NotOperator();
    error NotOwner();
    error BadPath();
    error UnexpectedCallback();
    error TransferFailed();
    error Unprofitable(uint256 needed, uint256 have);
    error WrongPayment();

    struct Hop {
        address pool; // for a V4 hop, the PoolManager
        address tokenIn; // the wrapped token, when a V4 pool takes the native coin
        bool zeroForOne;
        bool v3;
        bool v4;
        bool native; // V4: the pool's first currency is the native coin
        uint256 fee;
        address hooks; // V4
        int24 spacing; // V4
        uint256 next; // where the next hop starts in the path
    }

    constructor(address owner_, address operator_) {
        if (owner_ == address(0)) revert NotOwner();
        owner = owner_;
        operator = operator_;
    }

    function setOperator(address operator_) external {
        if (msg.sender != owner) revert NotOwner();
        operator = operator_;
    }

    /// Sends a token that ended up here (or, with the zero address, the native
    /// coin) to the owner. Not needed in normal use.
    function rescue(address token) external {
        if (msg.sender != owner) revert NotOwner();
        if (token == address(0)) {
            (bool ok,) = owner.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed();
        } else {
            _send(token, owner, _balance(token));
        }
    }

    /// @param path hops of 44 bytes each: pool, tokenIn, flags (bit 0: tokenIn is the
    ///        pool's token0; bit 1: V3 style pool; bit 2: V4 pool; bit 3: that V4 pool's
    ///        first currency is the native coin), fee in millionths. A V2 style pair is
    ///        traded with that fee; for a V3 style pool, which charges its own, it only
    ///        serves `attempt` to judge whether the trade is still worth making.
    ///        A V4 hop names the PoolManager as its pool and the pool's own fee, and is
    ///        followed by 23 more bytes: the pool's hook and its tick spacing.
    ///        The output of each hop is the input of the next; the last hop must
    ///        return the first hop's tokenIn.
    /// @param amountIn how much of the first token to borrow from the first pool.
    /// @param minProfit revert unless at least this much of the first token is gained.
    /// @return profit amount of the first token gained. The owner receives it, plus
    ///         any of that token that was already here.
    function execute(bytes calldata path, uint256 amountIn, uint256 minProfit) external returns (uint256 profit) {
        if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        if (path.length < 2 * HOP || amountIn == 0) revert BadPath();
        return _trade(path, amountIn, minProfit);
    }

    /// The same trade, decided here and now. Reads every pool of the path, works out
    /// the best amount for the prices they have at this moment and what it should
    /// leave, and only then trades.
    ///
    /// Returns 0 without trading, and without reverting, when the pools no longer
    /// offer `minProfit`: somebody was faster, and all it cost was looking.
    ///
    /// @param maxIn never borrow more than this. The contract's own figure treats each
    ///        pool as one curve; the bot knows where a V3 pool's liquidity changes and
    ///        passes the most that is worth trading across those changes.
    /// @param minProfit do not trade for less than this (what the gas will cost, say).
    function attempt(bytes calldata path, uint256 maxIn, uint256 minProfit) external returns (uint256 profit) {
        if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        if (path.length < 2 * HOP || maxIn == 0) revert BadPath();
        (uint256 amountIn, uint256 gain) = _outlook(path, maxIn);
        if (amountIn == 0 || gain == 0 || gain < minProfit) return 0;
        return _trade(path, amountIn, minProfit);
    }

    /// What `attempt` would do right now with this `maxIn`: the amount it would borrow
    /// and the gain it expects, both in the first token; zeros if the pools offer
    /// nothing. Each pool counts as a single curve at its current price, which is exact
    /// for V2 style pairs, and for V3 style and V4 pools while the trade stays between two ticks.
    function outlook(bytes calldata path, uint256 maxIn) external view returns (uint256 amountIn, uint256 gain) {
        if (path.length < 2 * HOP) revert BadPath();
        return _outlook(path, maxIn);
    }

    function _trade(bytes memory path, uint256 amountIn, uint256 minProfit) private returns (uint256 profit) {
        Hop memory first = _hop(path, 0);
        uint256 balanceBefore = _balance(first.tokenIn);
        _pathHash = keccak256(path);
        _held = _balance(_hop(path, first.next).tokenIn);

        address manager = _managerOf(path);
        if (manager == address(0)) {
            _first(first, amountIn, path);
        } else {
            // There is a V4 pool on the way: the whole cycle runs while its PoolManager is unlocked.
            _pool = manager;
            _mode = 4;
            IPoolManager(manager).unlock(abi.encode(amountIn, path));
            if (_pool != address(0)) revert UnexpectedCallback();
        }
        _mode = 0;

        uint256 balanceAfter = _balance(first.tokenIn);
        if (balanceAfter < balanceBefore + minProfit || balanceAfter == balanceBefore) {
            revert Unprofitable(balanceBefore + minProfit, balanceAfter);
        }
        profit = balanceAfter - balanceBefore;
        _send(first.tokenIn, owner, balanceAfter);
    }

    /// The first swap of the cycle. A V2 or V3 style pool hands over its output and calls
    /// back to be paid, and the rest of the cycle runs inside that callback. A V4 pool
    /// does not call back: its output is credit with the PoolManager, and the rest of the
    /// cycle follows right here.
    function _first(Hop memory first, uint256 amountIn, bytes memory path) private {
        if (first.v4) {
            uint256 out = _swapV4(first, _hop(path, first.next).tokenIn, amountIn);
            _rest(path, first, amountIn, out, true);
            return;
        }
        _pool = first.pool;
        if (first.v3) {
            _mode = 2;
            _swapV3(first, amountIn, path);
        } else {
            _mode = 1;
            _payAmount = amountIn;
            (uint256 reserveIn, uint256 reserveOut) = _reserves(first);
            _swapV2(first, _v2Out(amountIn, reserveIn, reserveOut, first.fee), path);
        }
        // The callback clears _pool. A first pool that never called back did not let us trade.
        if (_pool != address(0)) revert UnexpectedCallback();
    }

    /// The native coin arrives here when a V4 pool pays it out and when it is unwrapped,
    /// and is wrapped or paid on within the same call.
    receive() external payable {}

    /// Pools call back under different names (uniswapV2Call, pancakeCall, hook,
    /// uniswapV3SwapCallback, pancakeV3SwapCallback, unlockCallback...), so every
    /// callback lands here. Only the contract we are calling right now is accepted,
    /// and only once.
    fallback(bytes calldata) external returns (bytes memory) {
        if (msg.sender != _pool) revert UnexpectedCallback();
        _pool = address(0);
        uint256 mode = _mode;

        if (mode == 3) {
            // A later V3 hop asks for its input. It must take all of it: a pool that
            // takes less would leave tokens behind, and one that asks for more is lying.
            (int256 delta0, int256 delta1) = abi.decode(msg.data[4:68], (int256, int256));
            if (uint256(delta0 > 0 ? delta0 : delta1) != _payAmount) revert WrongPayment();
            _send(_payToken, msg.sender, _payAmount);
            return "";
        }

        bytes memory path;
        if (mode == 4) {
            // The V4 PoolManager is unlocked and hands back what we gave it: the trade starts now.
            uint256 amountIn;
            (amountIn, path) = abi.decode(abi.decode(msg.data[4:], (bytes)), (uint256, bytes));
            if (keccak256(path) != _pathHash) revert BadPath();
            _first(_hop(path, 0), amountIn, path);
            return abi.encode(""); // it expects bytes back
        }

        // The first pool has sent its output and now wants to be paid.
        uint256 owedToFirst;
        if (mode == 2) {
            int256 delta0;
            int256 delta1;
            (delta0, delta1, path) = abi.decode(msg.data[4:], (int256, int256, bytes));
            owedToFirst = uint256(delta0 > 0 ? delta0 : delta1);
        } else if (mode == 1) {
            (,,, path) = abi.decode(msg.data[4:], (address, uint256, uint256, bytes));
            owedToFirst = _payAmount;
        } else {
            revert UnexpectedCallback();
        }
        // The pool passes the path back to us; make sure it is the one we were given.
        if (keccak256(path) != _pathHash) revert BadPath();

        Hop memory first = _hop(path, 0);
        // Trade only what each hop delivered, not what was here before.
        _rest(path, first, owedToFirst, _balance(_hop(path, first.next).tokenIn) - _held, false);
        return "";
    }

    /// Every swap after the first, and then the payment of the first.
    ///
    /// `amount` is what the previous swap delivered. It is either tokens held here, or
    /// (`credit`) a balance in our favour with the V4 PoolManager, in the native coin when
    /// `native` says so. Credit goes straight into the next V4 swap when that pool takes the
    /// same currency; before any other pool it is collected.
    function _rest(bytes memory path, Hop memory first, uint256 owed, uint256 amount, bool credit) private {
        address manager = first.pool; // the PoolManager the credit is with, when there is credit
        bool native = first.v4 && first.native && !first.zeroForOne;
        for (uint256 at = first.next; at < path.length;) {
            Hop memory hop = _hop(path, at);
            at = hop.next;
            address tokenOut = at < path.length ? _hop(path, at).tokenIn : first.tokenIn;
            if (hop.v4) {
                bool wantsNative = hop.native && hop.zeroForOne;
                if (!credit) manager = hop.pool;
                if (credit && native != wantsNative) {
                    amount = _collect(manager, hop.tokenIn, amount, native);
                    credit = false;
                }
                if (!credit) _pay(manager, hop.tokenIn, amount, wantsNative);
                amount = _swapV4(hop, tokenOut, amount);
                credit = true;
                native = hop.native && !hop.zeroForOne;
            } else {
                if (credit) {
                    amount = _collect(manager, hop.tokenIn, amount, native);
                    credit = false;
                }
                uint256 heldOut = _balance(tokenOut);
                _laterHop(hop, amount);
                amount = _balance(tokenOut) - heldOut;
            }
        }
        if (amount <= owed) revert Unprofitable(owed, amount);
        if (!first.v4) {
            if (credit) _collect(manager, first.tokenIn, amount, native);
            _send(first.tokenIn, first.pool, owed);
        } else if (credit && native == (first.native && first.zeroForOne)) {
            // The last swap left with the PoolManager the same currency the first swap owes
            // it: they cancel out there, and only the gain is collected.
            _collect(manager, first.tokenIn, amount - owed, native);
        } else {
            if (credit) _collect(manager, first.tokenIn, amount, native);
            _pay(manager, first.tokenIn, owed, first.native && first.zeroForOne);
        }
    }

    /// Swaps exactly `amountIn` on a V4 pool, while its PoolManager is unlocked. What comes
    /// out stays with the PoolManager as credit, and what goes in as debt.
    function _swapV4(Hop memory hop, address tokenOut, uint256 amountIn) private returns (uint256 out) {
        if (amountIn > uint256(type(int256).max)) revert BadPath();
        int256 delta = IPoolManager(hop.pool).swap(
            _key(hop, tokenOut), SwapParams(hop.zeroForOne, -int256(amountIn), hop.zeroForOne ? MIN_PRICE : MAX_PRICE), ""
        );
        // Both amounts come in one word: the first currency's in the upper half.
        (int256 paid, int256 got) =
            hop.zeroForOne ? (delta >> 128, int256(int128(delta))) : (int256(int128(delta)), delta >> 128);
        // It must take all of the input: a pool that takes less would leave part of it behind.
        if (paid != -int256(amountIn) || got <= 0) revert WrongPayment();
        out = uint256(got);
    }

    /// What a V4 pool is made of. Its two currencies are sorted, and the native coin is the zero address.
    function _key(Hop memory hop, address tokenOut) private pure returns (PoolKey memory key) {
        (key.currency0, key.currency1) = hop.zeroForOne ? (hop.tokenIn, tokenOut) : (tokenOut, hop.tokenIn);
        if (hop.native) key.currency0 = address(0);
        key.fee = uint24(hop.fee);
        key.tickSpacing = hop.spacing;
        key.hooks = hop.hooks;
    }

    /// Takes our credit out of the V4 PoolManager, as `token`: the native coin is wrapped
    /// on arrival. Returns what actually arrived.
    function _collect(address manager, address token, uint256 amount, bool native) private returns (uint256) {
        uint256 held = _balance(token);
        if (native) {
            uint256 coins = address(this).balance;
            IPoolManager(manager).take(address(0), address(this), amount);
            IWrapped(token).deposit{value: address(this).balance - coins}();
        } else {
            IPoolManager(manager).take(token, address(this), amount);
        }
        return _balance(token) - held;
    }

    /// Pays `amount` of `token` held here into the V4 PoolManager, unwrapped first when
    /// the pool takes the native coin.
    function _pay(address manager, address token, uint256 amount, bool native) private {
        if (native) {
            IWrapped(token).withdraw(amount);
            IPoolManager(manager).settle{value: amount}();
        } else {
            IPoolManager(manager).sync(token);
            _send(token, manager, amount);
            IPoolManager(manager).settle();
        }
    }

    /// The PoolManager of the path's V4 hops, or zero if it has none. A path is for one
    /// PoolManager only. Reverts if the path is not made of whole hops.
    function _managerOf(bytes memory path) private pure returns (address manager) {
        for (uint256 at = 0; at < path.length;) {
            Hop memory hop = _hop(path, at);
            at = hop.next;
            if (!hop.v4) continue;
            if (manager != address(0) && manager != hop.pool) revert BadPath();
            manager = hop.pool;
        }
    }

    function _laterHop(Hop memory hop, uint256 amount) private {
        if (hop.v3) {
            _pool = hop.pool;
            _mode = 3;
            _payToken = hop.tokenIn;
            _payAmount = amount;
            _swapV3(hop, amount, "");
            if (_pool != address(0)) revert UnexpectedCallback();
        } else {
            (uint256 reserveIn, uint256 reserveOut) = _reserves(hop);
            _send(hop.tokenIn, hop.pool, amount);
            // Price what the pair actually holds beyond its reserve: less than we
            // sent if the token charges a transfer fee.
            uint256 arrived = _balanceOf(hop.tokenIn, hop.pool) - reserveIn;
            _swapV2(hop, _v2Out(arrived, reserveIn, reserveOut, hop.fee), "");
        }
    }

    function _swapV3(Hop memory hop, uint256 amountIn, bytes memory data) private {
        // A negative amount would mean "exact output" to the pool.
        if (amountIn > uint256(type(int256).max)) revert BadPath();
        IV3Pool(hop.pool).swap(
            address(this), hop.zeroForOne, int256(amountIn), hop.zeroForOne ? MIN_PRICE : MAX_PRICE, data
        );
    }

    function _swapV2(Hop memory hop, uint256 amountOut, bytes memory data) private {
        IV2Pool(hop.pool).swap(hop.zeroForOne ? 0 : amountOut, hop.zeroForOne ? amountOut : 0, address(this), data);
    }

    /// Same result as the pairs' own formula. A `fee` above the pair's real fee
    /// is accepted by the pair (we simply receive less); one below it reverts.
    function _v2Out(uint256 amountIn, uint256 reserveIn, uint256 reserveOut, uint256 fee)
        private
        pure
        returns (uint256)
    {
        uint256 amountInLessFee = amountIn * (FEE_UNITS - fee);
        return (amountInLessFee * reserveOut) / (reserveIn * FEE_UNITS + amountInLessFee);
    }

    function _reserves(Hop memory hop) private view returns (uint256 reserveIn, uint256 reserveOut) {
        // Read as raw words: forks return (uint112, uint112, uint32) or three uint256.
        (bool ok, bytes memory ret) = hop.pool.staticcall(abi.encodeWithSelector(IV2Pool.getReserves.selector));
        if (!ok || ret.length < 64) revert BadPath();
        (uint256 reserve0, uint256 reserve1) = abi.decode(ret, (uint256, uint256));
        (reserveIn, reserveOut) = hop.zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
    }

    /// The whole path seen as one pool: put `x` in, get `x * out / (in + x)` back.
    /// The best `x` is sqrt(in * out) - in; more than `maxIn` is never used.
    function _outlook(bytes memory path, uint256 maxIn) private view returns (uint256 amountIn, uint256 gain) {
        uint256 pathIn;
        uint256 pathOut;
        address firstToken = _hop(path, 0).tokenIn;
        for (uint256 at = 0; at < path.length;) {
            Hop memory hop = _hop(path, at);
            bool isFirst = at == 0;
            at = hop.next;
            uint256 reserveIn;
            uint256 reserveOut;
            uint256 fee = hop.fee;
            if (hop.v4) {
                (reserveIn, reserveOut, fee) = _v4Curve(hop, at < path.length ? _hop(path, at).tokenIn : firstToken);
            } else if (hop.v3) {
                (reserveIn, reserveOut) = _v3Curve(hop);
            } else {
                (reserveIn, reserveOut) = _reserves(hop);
            }
            if (reserveIn == 0 || reserveOut == 0 || fee >= FEE_UNITS) return (0, 0);
            // The fee makes the pool look deeper on the way in.
            reserveIn = _mulDiv(reserveIn, FEE_UNITS, FEE_UNITS - fee);
            if (isFirst) {
                (pathIn, pathOut) = (reserveIn, reserveOut);
            } else {
                uint256 both = reserveIn + pathOut;
                pathIn = _mulDiv(reserveIn, pathIn, both);
                pathOut = _mulDiv(pathOut, reserveOut, both);
            }
        }
        if (pathOut <= pathIn) return (0, 0);
        uint256 root =
            pathIn >> 128 == 0 && pathOut >> 128 == 0 ? _sqrt(pathIn * pathOut) : _sqrt(pathIn) * _sqrt(pathOut);
        if (root <= pathIn) return (0, 0);
        amountIn = root - pathIn;
        if (amountIn > maxIn) amountIn = maxIn;
        uint256 back = _mulDiv(amountIn, pathOut, pathIn + amountIn);
        gain = back > amountIn ? back - amountIn : 0;
    }

    /// A V3 style pool at its current price, as the reserves of the constant product
    /// pair it behaves like until the next tick. Its fee is not asked for here: on pools
    /// that work it out on every call that costs more than the rest of the look.
    function _v3Curve(Hop memory hop) private view returns (uint256 reserveIn, uint256 reserveOut) {
        uint256 sqrtPrice = _word(hop.pool, 0x3850c7bd) & type(uint160).max; // slot0()
        uint256 liquidity = _word(hop.pool, 0x1a686502) & type(uint128).max; // liquidity()
        return _curve(hop.zeroForOne, sqrtPrice, liquidity);
    }

    /// The same for a V4 pool, read from the PoolManager's storage, which it lets anyone
    /// read; and the fee it charges this way round, the protocol's share included.
    function _v4Curve(Hop memory hop, address tokenOut)
        private
        view
        returns (uint256 reserveIn, uint256 reserveOut, uint256 fee)
    {
        uint256 slot = uint256(keccak256(abi.encode(keccak256(abi.encode(_key(hop, tokenOut))), V4_POOLS_SLOT)));
        // One word: the price in its lowest 160 bits, then the tick, the protocol's fees
        // (12 bits each way) and the pool's own fee, 24 bits each.
        uint256 state = uint256(IPoolManager(hop.pool).extsload(bytes32(slot)));
        uint256 liquidity = uint256(IPoolManager(hop.pool).extsload(bytes32(slot + 3))) & type(uint128).max;
        uint256 own = (state >> 208) & 0xffffff;
        uint256 protocol = hop.zeroForOne ? (state >> 184) & 0xfff : (state >> 196) & 0xfff;
        fee = protocol + own - (protocol * own) / FEE_UNITS;
        (reserveIn, reserveOut) = _curve(hop.zeroForOne, state & type(uint160).max, liquidity);
    }

    function _curve(bool zeroForOne, uint256 sqrtPrice, uint256 liquidity)
        private
        pure
        returns (uint256 reserveIn, uint256 reserveOut)
    {
        if (sqrtPrice == 0) return (0, 0);
        uint256 reserve0 = (liquidity << 96) / sqrtPrice;
        uint256 reserve1 = _mulDiv(liquidity, sqrtPrice, 1 << 96);
        (reserveIn, reserveOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
    }

    /// First word of what a view function without arguments returns.
    function _word(address target, bytes4 selector) private view returns (uint256 word) {
        (bool ok, bytes memory ret) = target.staticcall(abi.encodeWithSelector(selector));
        if (!ok || ret.length < 32) revert BadPath();
        assembly {
            word := mload(add(ret, 32))
        }
    }

    /// floor(a * b / d) without overflowing on the way (512-bit product), as in
    /// Uniswap's FullMath. Reverts if the result does not fit or d is zero.
    function _mulDiv(uint256 a, uint256 b, uint256 d) private pure returns (uint256 result) {
        unchecked {
            uint256 low;
            uint256 high;
            assembly {
                let mm := mulmod(a, b, not(0))
                low := mul(a, b)
                high := sub(sub(mm, low), lt(mm, low))
            }
            if (high == 0) {
                if (d == 0) revert BadPath();
                return low / d;
            }
            if (d <= high) revert BadPath();
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, d)
                high := sub(high, gt(remainder, low))
                low := sub(low, remainder)
            }
            uint256 twos = d & (0 - d);
            assembly {
                d := div(d, twos)
                low := div(low, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            low |= high * twos;
            uint256 inverse = (3 * d) ^ 2;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            result = low * inverse;
        }
    }

    /// floor(sqrt(x)), by Newton's method from a power of two above the root.
    function _sqrt(uint256 x) private pure returns (uint256 root) {
        if (x == 0) return 0;
        unchecked {
            uint256 guess = 1;
            uint256 rest = x;
            if (rest >> 128 > 0) {
                rest >>= 128;
                guess <<= 64;
            }
            if (rest >> 64 > 0) {
                rest >>= 64;
                guess <<= 32;
            }
            if (rest >> 32 > 0) {
                rest >>= 32;
                guess <<= 16;
            }
            if (rest >> 16 > 0) {
                rest >>= 16;
                guess <<= 8;
            }
            if (rest >> 8 > 0) {
                rest >>= 8;
                guess <<= 4;
            }
            if (rest >> 4 > 0) {
                rest >>= 4;
                guess <<= 2;
            }
            if (rest >> 2 > 0) guess <<= 1;
            guess = (guess + x / guess) >> 1;
            guess = (guess + x / guess) >> 1;
            guess = (guess + x / guess) >> 1;
            guess = (guess + x / guess) >> 1;
            guess = (guess + x / guess) >> 1;
            guess = (guess + x / guess) >> 1;
            guess = (guess + x / guess) >> 1;
            uint256 other = x / guess;
            root = guess < other ? guess : other;
        }
    }

    /// The hop that starts at byte `at` of the path.
    function _hop(bytes memory path, uint256 at) private pure returns (Hop memory hop) {
        hop.next = at + HOP;
        if (hop.next > path.length) revert BadPath();
        uint256 head; // hop bytes 0..32: the pool, then the start of tokenIn
        uint256 tail; // hop bytes 12..44: the end of the pool, tokenIn, flags, fee
        assembly {
            head := mload(add(add(path, 32), at))
            tail := mload(add(add(path, 44), at))
        }
        hop.pool = address(uint160(head >> 96));
        hop.tokenIn = address(uint160(tail >> 32));
        uint8 flags = uint8(tail >> 24);
        hop.fee = uint24(tail);
        hop.zeroForOne = flags & 1 != 0;
        hop.v3 = flags & 2 != 0;
        if (flags & 4 != 0) {
            uint256 extra; // hop bytes 44..76, of which 44..67 are the hook and the tick spacing
            assembly {
                extra := mload(add(add(path, 76), at))
            }
            hop.v4 = true;
            hop.native = flags & 8 != 0;
            hop.hooks = address(uint160(extra >> 96));
            hop.spacing = int24(uint24(extra >> 72));
            hop.next += V4_EXTRA;
            if (hop.v3 || hop.next > path.length) revert BadPath();
        }
        if (hop.fee >= FEE_UNITS) revert BadPath();
    }

    function _balance(address token) private view returns (uint256) {
        return _balanceOf(token, address(this));
    }

    function _balanceOf(address token, address holder) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, holder));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _send(address token, address to, uint256 amount) private {
        // Some tokens (USDT) return nothing; others return false instead of reverting.
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

interface IV2Pool {
    function getReserves() external view returns (uint256, uint256, uint256);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified; // negative: exactly this much goes in
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function take(address currency, address to, uint256 amount) external;
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IWrapped {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}
