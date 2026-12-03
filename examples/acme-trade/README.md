# Acme Trade

A small demo builder app on `@paradex/sdk`. Acme Trade is a made-up company. The app runs on Paradex testnet and only uses the SDK: no raw API calls and no subkeys.

What a user does:

1. Connect an injected wallet such as MetaMask.
2. Sign once. This opens an account if the wallet has none, starts a session and approves Acme Trade's fee.
3. Place an order. The SDK adds the builder fee.
4. See the fill, with its builder, rate and fee.
5. End the session.

## Run it

Needs Node 20.19 or later, or 22.12 or later.

```bash
(cd ../.. && yarn install && yarn build)
yarn install
cp .env.example .env.local
yarn dev
```

Set `VITE_BUILDER_ACCOUNT` in `.env.local` to your builder's Paradex account, then open http://localhost:5199.

`package.json` links the SDK from this repo. In your own app, depend on `@paradex/sdk` from npm, 0.12.0 or later.

## Demo mode

http://localhost:5199/?demo needs no wallet and sends nothing. It shows made-up numbers (0.5 BTC at 100,000 with a 5 bps fee is 25 USDC) under a "Demo data" label. Testnet serves no builder stats, so the earnings card can also show demo data.

## Good to know

- A new account can't trade until Paradex has made it active. Until then orders fail with `NOT_ONBOARDED`.
- Ending the session does not revoke the fee approval. With an injected wallet, the user lists and revokes approvals in Paradex settings, which the app links to.
- If the user revokes the approval there, the app's session ends too.

## Tests

| Command             | What it does                                          |
| ------------------- | ----------------------------------------------------- |
| `yarn test`         | Unit tests, no network                                |
| `yarn e2e`          | The whole flow on testnet in Chrome, with screenshots |
| `yarn e2e:failures` | Triggers each failure on testnet and prints its code  |

The two testnet runs need Google Chrome and a funded testnet test wallet with an EVM-owned account. They place real testnet orders: each `yarn e2e` run buys 0.001 BTC and keeps the position. At the end both revoke the builder's approval, which ends the test wallet's sessions with that builder. `ethers` comes from the repo root. Variables, all in the gitignored `.env.local`:

| Variable                 | Used for                                         |
| ------------------------ | ------------------------------------------------ |
| `VITE_BUILDER_ACCOUNT`   | The builder's Paradex account                    |
| `VITE_FEE_RATE`          | Fee per order as a fraction, default `0.0005`    |
| `VITE_MAX_FEE_RATE`      | The most the user approves, default the fee rate |
| `TRADER_PRIVATE_KEY`     | The funded test wallet                           |
| `NEW_WALLET_PRIVATE_KEY` | Optional wallet to open a new account for        |
| `BUY_LIMIT_PRICE`        | A price above the ask, so the order fills        |
| `SCREENSHOT_DIR`         | Where screenshots go, default `screenshots/`     |
