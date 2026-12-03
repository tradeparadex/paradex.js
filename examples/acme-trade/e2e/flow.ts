/** The whole app on testnet, in Chrome, with a screenshot of each step. */
import { ethers } from 'ethers';

import { env, openApp, settled, stop, testWallet } from './harness.ts';

const log = (step: string, text: string): void => {
  console.log(`${step}: ${text}`);
};

try {
  // 1. A wallet with no account. It is made up on each run, so this stops
  // before opening one, unless NEW_WALLET_PRIVATE_KEY names a wallet to use.
  const newKey =
    process.env.NEW_WALLET_PRIVATE_KEY ||
    ethers.Wallet.createRandom().privateKey;
  const fresh = await openApp(testWallet(newKey));
  await fresh.shot('01-welcome');
  await fresh.page.click('#connect');
  log('new: connect', await settled(fresh.page));
  await fresh.shot('02-new-account');
  if (process.env.NEW_WALLET_PRIVATE_KEY) {
    await fresh.page.click('#start');
    log('new: open account', await settled(fresh.page));
    await fresh.shot('03-new-account-opened');
  }
  await fresh.close();

  // 2. A funded wallet: approve, trade, read the fill, revoke.
  const trader = testWallet(env('TRADER_PRIVATE_KEY'));
  const { page, shot, close } = await openApp(trader);
  await page.click('#connect');
  log('connect', await settled(page));
  await shot('04-connected');
  await page.click('#start');
  log('approve', await settled(page));
  await shot('05-approved');

  await page.selectOption('[name=type]', 'LIMIT');
  await page.fill('[name=price]', '30000');
  await page.click('#order button');
  log('rest a limit order', await settled(page));
  await shot('06-resting-order');
  await page.click('#cancel');
  log('cancel', await settled(page));

  // The test book is thin: a limit above the ask fills like a market order.
  await page.fill('[name=price]', env('BUY_LIMIT_PRICE'));
  await page.click('#order button');
  log('crossing limit order', await settled(page));
  await page.click('#refresh');
  await settled(page);
  log('fills', (await page.locator('#fills').innerText()) || 'none');
  await shot('07-fill');

  await page.reload();
  await page.click('#connect');
  log('reload', await settled(page));
  await shot('08-restored');
  await page.locator('#stats-card').scrollIntoViewIfNeeded();
  log('stats', (await page.locator('#stats').textContent()) ?? '');
  await page.click('#revoke');
  log('revoke', await settled(page));
  await shot('09-revoked');
  await close();

  // 3. The launch video's numbers, labelled as demo data.
  const demo = await openApp(undefined, '/?demo');
  await demo.page.click('#connect');
  await settled(demo.page);
  await demo.page.click('#start');
  await settled(demo.page);
  await demo.shot('10-demo-order');
  await demo.page.selectOption('[name=type]', 'LIMIT');
  await demo.page.click('#order button');
  log('demo', await settled(demo.page));
  await demo.shot('11-demo-fill');
  await demo.close();
} finally {
  await stop();
}
