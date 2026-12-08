# Acme Trade

A small demo builder app on `@paradex/sdk`. Acme Trade is a made-up company. The app runs on Paradex testnet and uses the SDK, with no subkeys. The SDK has no RFQ methods yet, so the block-trade screen sends `/v1/rfqs` requests through the session's `accounts.request`.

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

http://localhost:5199/?demo needs no wallet and sends nothing. It shows made-up numbers (0.5 BTC at 100,000 with a 5 bps fee is 25 USDC) under a "Demo data" label. Testnet serves no builder stats, so the earnings card can also show demo data. The block trade card quotes a BTC call spread with a perp hedge at 1,250 / 1,180 and fills it with Acme Trade's fee on each leg.

## Block trades (RFQ)

The session asks for the `trade` and `trade:rfq` scopes. The SDK has no RFQ calls yet, so the app sends them through `session.accounts.request` (`src/rfq.ts`):

- **Enable RFQ** is a one-time owner step. With an injected wallet the app links to the Paradex app, since `BuilderApp.enableRfq()` signs in there and the wallet would flag it as another site. Privy and local wallets can call it directly.
- **Request quotes** creates the RFQ. Strategy legs carry no price; a hedge leg carries any positive price and trades at the mark.
- The card polls `/v1/rfqs/{id}/bbo` every 2 s and shows the best executable price, rounded to the package tick (the gcd of each strategy leg's ratio × price tick): up for a buy, down for a sell. A zero or negative price is valid and reads as a credit. No executable quote reads as `NO_MATCH`.
- **Execute** takes that price as a fill-or-kill order naming Acme Trade as the builder, then shows the block trade's fills and the builder fee each paid. **Cancel RFQ** deletes it. An RFQ that expires closes on its own.
- Create, execute and cancel answer `202` with a `request_id`. The app reads the `rfq` websocket channel through `session.accounts.subscribe` and waits for the matching `RESULT`, so a refusal shows the venue's reason. A rejected trade shows the reason too. State and fills still come from the RFQ list and fills.
- The card sends one RFQ at a time, committed to the chosen side: cancel the open one before requesting quotes again. Execute is fill-or-kill for the whole quantity, so it waits for a quote that covers all of it.
- Every leg pays the builder fee on its size × the underlying's price, the hedge included. An option leg pays at most 12.5% of its premium. Before Execute the card shows the most the fee can come to.
- A session's RFQ calls need Paradex to allow RFQ for the builder's sessions. Until it does they fail with `REQUEST_NOT_ALLOWED`.

## Good to know

- A new account can't trade until Paradex has made it active. Until then orders fail with `NOT_ONBOARDED`.
- Ending the session does not revoke the fee approval. With an injected wallet, the user lists and revokes approvals in Paradex settings, which the app links to.
- If the user revokes the approval there, the app's session ends too.

## Tests

| Command             | What it does                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `yarn test`         | Unit tests, no network                                                                                 |
| `yarn e2e`          | The whole flow on testnet in Chrome, with screenshots                                                  |
| `yarn e2e:failures` | Triggers each failure on testnet and prints its code                                                   |
| `yarn e2e:rfq`      | RFQ on testnet: enable, with and without a builder, revoke mid-RFQ; `--demo` runs only the demo screen |

The testnet runs need Google Chrome and a funded testnet test wallet with an EVM-owned account. They place real testnet orders: each `yarn e2e` run buys 0.002 BTC (a limit buy and a market buy of 0.001) and keeps the position. `yarn e2e:rfq` executes a real testnet block trade when a maker quotes, and cancels any RFQ it leaves open. At the end each run revokes the builder's approval, which ends the test wallet's sessions with that builder. `ethers` comes from the repo root. Variables, all in the gitignored `.env.local`:

| Variable                      | Used for                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `VITE_BUILDER_ACCOUNT`        | The builder's Paradex account                                                                         |
| `VITE_FEE_RATE`               | Fee per order as a fraction, default `0.0005`                                                         |
| `VITE_MAX_FEE_RATE`           | The most the user approves, default the fee rate                                                      |
| `TRADER_PRIVATE_KEY`          | The funded test wallet                                                                                |
| `NEW_WALLET_PRIVATE_KEY`      | Optional wallet to open a new account for                                                             |
| `BUY_LIMIT_PRICE`             | A price above the ask, so the order fills                                                             |
| `SCREENSHOT_DIR`              | Where screenshots go, default `screenshots/`                                                          |
| `RFQ_QUOTE_WAIT_S`            | How long `e2e:rfq` waits for a quote, default 30                                                      |
| `RFQ_BUILDER_EXECUTE_BLOCKED` | Skip the builder execute in `e2e:rfq` and record it as blocked with this reason, while a gate is shut |
