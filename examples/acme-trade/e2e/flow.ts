/** The whole app on testnet, in Chrome, with a screenshot of each step. */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';

import { bps } from '../src/format.ts';

import {
  connectTrader,
  env,
  ok,
  openApp,
  stop,
  testWallet,
} from './harness.ts';

const log = (step: string, text: string): void => {
  console.log(`${step}: ${text}`);
};

const traderKey = env('TRADER_PRIVATE_KEY');
const buyPrice = env('BUY_LIMIT_PRICE');

/** Ends what a failed run left open: sessions and resting orders. */
async function cleanUp(): Promise<void> {
  const app = await connectTrader(traderKey);
  await app.revokeApproval();
}

try {
  // 1. A wallet with no account. It is made up on each run, so this stops
  // before opening one, unless NEW_WALLET_PRIVATE_KEY names a wallet to use.
  const newKey =
    process.env.NEW_WALLET_PRIVATE_KEY ||
    ethers.Wallet.createRandom().privateKey;
  const fresh = await openApp(testWallet(newKey));
  await fresh.shot('01-welcome');
  await fresh.page.click('#connect');
  log('new: connect', await ok(fresh.page));
  await fresh.shot('02-new-account');
  if (process.env.NEW_WALLET_PRIVATE_KEY) {
    await fresh.page.click('#start');
    log('new: open account', await ok(fresh.page));
    await fresh.shot('03-new-account-opened');
  }
  await fresh.close();

  // 2. A funded wallet: approve, trade, read the fill, revoke.
  const trader = testWallet(traderKey);
  const { page, shot, close } = await openApp(trader);
  await page.click('#connect');
  log('connect', await ok(page));
  await shot('04-connected');
  await page.click('#start');
  log('approve', await ok(page));
  await shot('05-approved');

  await page.selectOption('[name=type]', 'LIMIT');
  await page.fill('[name=price]', '30000');
  await page.click('#order button');
  log('rest a limit order', await ok(page));
  await shot('06-resting-order');
  const fillsBefore = await page.locator('#fills tr').count();
  await page.click('#cancel');
  log('cancel', await ok(page));

  // The test book is thin: a limit above the ask fills like a market order.
  await page.fill('[name=price]', buyPrice);
  await page.click('#order button');
  log('crossing limit order', await ok(page));
  // ok() throws if Paradex closed it unfilled, and names the reason.
  await page.click('#refresh');
  await ok(page);
  assert.equal(
    await page.locator('#fills tr').count(),
    Math.min(fillsBefore + 1, 10),
  );
  const fill = await page.locator('#fills tr').first().innerText();
  log('fill', fill);
  // The fill row shows the rate the app was started with.
  const rate = bps(process.env.VITE_FEE_RATE || '0.0005').replace('.', '\\.');
  assert.match(fill, new RegExp(`^Buy\\s+0\\.001\\s.*${rate}`));
  await shot('07-fill');

  // A market order: it takes no price.
  await page.selectOption('[name=type]', 'MARKET');
  await page.fill('[name=price]', '');
  const beforeMarket = await page.locator('#fills tr').count();
  await page.click('#order button');
  log('market order', await ok(page));
  assert.equal(
    await page.locator('#fills tr').count(),
    Math.min(beforeMarket + 1, 10),
  );

  await page.reload();
  await page.click('#connect');
  log('reload', await ok(page));
  await shot('08-restored');
  // The wallet reporting the same account must not reload the page.
  await page.evaluate(
    `window.__accountsChanged([${JSON.stringify(trader.address)}])`,
  );
  assert.ok(await page.locator('#trade-card').isVisible());
  await page.locator('#stats-card').scrollIntoViewIfNeeded();
  log('stats', (await page.locator('#stats').textContent()) ?? '');
  await page.click('#revoke');
  log('revoke', await ok(page));
  assert.ok(await page.locator('#start-card').isVisible());
  await shot('09-revoked');
  await close();

  // 3. The launch video's numbers, labelled as demo data.
  const demo = await openApp(undefined, '/?demo');
  await demo.page.click('#connect');
  await ok(demo.page);
  await demo.page.click('#start');
  await ok(demo.page);
  await demo.shot('10-demo-order');
  await demo.page.selectOption('[name=type]', 'LIMIT');
  await demo.page.click('#order button');
  log('demo', await ok(demo.page));
  assert.match(await demo.page.locator('#fills').innerText(), /25 USDC/);
  await demo.shot('11-demo-fill');
  await demo.close();
} finally {
  await cleanUp();
  await stop();
}
