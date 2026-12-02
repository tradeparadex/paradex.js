/**
 * The whole Builder Codes flow on testnet, run from Node with a key in
 * place of the user's browser wallet:
 *
 *   PRIVATE_KEY=0x… BUILDER_ACCOUNT=0x… yarn example:builder
 *
 * Optional: FEE_RATE (default 0.0005 = 5 bps), MARKET (default
 * BTC-USD-PERP), WITHDRAW_USDC (an amount to withdraw at the end; skipped
 * when unset).
 *
 * It opens the wallet's account if it has none, opens a session that
 * approves the builder, rests one far-off limit order carrying the builder
 * fee and cancels it, reads fills, lists approvals, reads the builder's
 * stats and the leaderboard, and optionally withdraws.
 */
import { ethers } from 'ethers';

import * as Paradex from '../../src/index.js';

const privateKey = process.env.PRIVATE_KEY ?? '';
const builderAccount = process.env.BUILDER_ACCOUNT ?? '';
if (privateKey === '' || builderAccount === '') {
  throw new Error('Set PRIVATE_KEY and BUILDER_ACCOUNT');
}
const market = process.env.MARKET ?? 'BTC-USD-PERP';

const wallet = Paradex.Wallet.fromEthers({
  signer: new ethers.Wallet(privateKey),
  chainId: 11155111, // Sepolia, testnet's Ethereum chain
});

async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    const result = await run();
    console.log(`ok   ${name}`);
    return result;
  } catch (error) {
    const d = Paradex.Errors.describe(error);
    console.error(`FAIL ${name}: ${d.code} (${d.status ?? '-'}) ${d.hint}`);
    throw error;
  }
}

// 1. Connect: reads the config and the wallet's account. No prompt.
const app = await step(
  'connect',
  async () =>
    await Paradex.BuilderApp.connect({
      environment: 'testnet',
      wallet,
      builder: {
        account: builderAccount,
        feeRate: process.env.FEE_RATE ?? '0.0005',
        maxFeeRate: '0.001',
      },
    }),
);
console.log('owner  ', app.ownerAddress);
console.log('account', app.account.address, app.account.exists ? '' : '(new)');

// 2. Session: reuses a stored one, or opens one. For a new wallet the same
// grant opens the account (deferred deploy).
const session =
  (await app.restoreSession()) ??
  (await step(
    'openSession',
    async () => await app.openSession({ label: 'paradex.js builder example' }),
  ));
const info = await step('accountInfo', async () => await session.accountInfo());
// Older servers leave these out.
console.log(
  'status ',
  info.onboarding_status ?? 'n/a',
  'deployed:',
  info.is_deployed ?? 'n/a',
);

// The fee a 0.5 BTC order at 100,000 pays at 5 bps: 25 USDC.
console.log(
  'fee    ',
  app.estimateFee('0.5', '100000'),
  'USDC for 0.5 BTC at 100,000',
);

// 3. A limit order far below the market, so it rests, then cancel it.
const order = await step(
  'placeOrder',
  async () =>
    await session.placeOrder({
      market,
      side: 'BUY',
      type: 'LIMIT',
      size: '0.001',
      price: '1000',
      instruction: 'POST_ONLY',
    }),
);
console.log('order  ', order.id, order.builder, order.builder_fee_rate);
await step('cancelOrder', async () => {
  await session.cancelOrder(order.id);
});

// 4. Fills, with the builder fee each paid.
const fills = await step(
  'listFills',
  async () => await session.listFills({ pageSize: 5 }),
);
for (const fill of fills.results) {
  console.log(
    'fill   ',
    fill.market,
    fill.size,
    fill.builder ?? '-',
    fill.builder_fee ?? '-',
  );
}

// 5. Approvals: one owner sign-in (SIWE), reused for both calls.
const approvals = await step(
  'listApprovals',
  async () => await app.listApprovals({ includeInactive: true }),
);
for (const a of approvals) {
  console.log('approval', a.builder.account, a.status, a.max_fee_rate);
}

// 6. Public stats. Both answer 404 while the server serves no stats yet
// (the builder has fewer than 3 paying users, or stats are off).
async function stats<T>(name: string, read: () => Promise<T>): Promise<void> {
  try {
    console.log(name, await read());
  } catch (error) {
    if (!Paradex.Errors.isCode(error, 'NOT_FOUND')) throw error;
    console.log(name, 'none yet (404)');
  }
}
await stats('leaderboard', async () => await app.leaderboard('7d'));
await stats('stats', async () => await app.builderStats());

// 7. Withdraw (optional), signed by the owner wallet with EIP-191.
const amount = process.env.WITHDRAW_USDC;
if (amount != null && amount !== '') {
  const { hash } = await step(
    'withdraw',
    async () => await app.withdraw({ amount }),
  );
  console.log('withdraw tx', hash);
  await app.waitForTransaction(hash);
}

// A Node run keeps the session key in memory only, so end the session
// rather than leave it live. A browser app keeps it (IndexedDB) and calls
// restoreSession() on the next load.
await step('revoke', async () => {
  await session.revoke();
});
