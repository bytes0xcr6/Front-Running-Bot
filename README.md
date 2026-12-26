# Sandwich Attack Detector for PancakeSwap

Watches [PancakeSwap](https://pancakeswap.finance/) V2 and V3 on BNB Smart Chain and reports sandwich attacks as they land in a block.

It only reads. It has no wallet, asks for no private key and never sends a transaction.

## What is a sandwich attack?

Three transactions in the same pool, in this order:

1. The attacker buys a token, which pushes its price up.
2. The victim's purchase goes through at that worse price.
3. The attacker sells what they bought and keeps the difference.

## Run it

You need [Node.js](https://nodejs.org/) 22.9 or newer. There is nothing to install.

```
git clone https://github.com/bytes0xcr6/Front-Running-Bot
cd Front-Running-Bot
npm start
```

It prints each attack it finds, and a summary every minute:

```
Sandwich in block 141570182, ZEC -> 0xa2bcde57c51225f0ce909cf9b962442d091d7777
  Attacker  0x07d9fe3e5f317c1facb985e1dee13fcec59777a3
  Buys      0.223577 ZEC  https://bscscan.com/tx/0x290212a5...
  Victim    0.372628 ZEC  https://bscscan.com/tx/0x3c765ee6...
  Sells     0.228637 ZEC  https://bscscan.com/tx/0x13e792b4...
  Profit    0.00506011 ZEC, before gas and fees
```

It uses a free public node by default. To use your own, create a `.env` file:

```
WSS=<your BSC WebSocket URL>
```

## How it decides

`detector.js` looks at the swaps of each block, pool by pool:

- **Amounts:** somebody buys and later sells about the same quantity (within 10%) at a profit, with another purchase in between.
- **Sender:** both ends come from the same wallet, or from the same contract when no victim used that contract. Many people share public routers, so sharing one proves nothing.

An attack is a strong suspicion, not proof of intent.

It misses attacks that:

- are spread over several blocks or pools,
- buy and sell from unrelated wallets and contracts,
- split the sale into parts that do not match the purchase,
- happen on other exchanges.

## Tests

```
npm test
```

They run against swaps recorded from the real chain (`test/blocks.json`).

## License

MIT
