/**
 * RFQ on testnet: the demo screen, enabling RFQ, a block trade without a
 * builder (a plain session, from Node), the same through Acme Trade's
 * builder session in the app, and revoking the approval mid-RFQ. Each
 * case ends as pass, fail or blocked with a reason; screenshots go to
 * `$SCREENSHOT_DIR/rfq`.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Paradex from '@paradex/sdk';

import { errorText } from '../src/format.ts';
import {
  defaultSpread,
  executablePrice,
  packageTick,
  rfqClient,
  rfqLabel,
  roundToTick,
  type RfqClient,
  type RfqEvent,
} from '../src/rfq.ts';

import {
  connectTrader,
  env,
  ok,
  openApp,
  settled,
  stop,
  testWallet,
} from './harness.ts';

process.env.SCREENSHOT_DIR = join(
  process.env.SCREENSHOT_DIR || 'screenshots',
  'rfq',
);
const traderKey = process.argv.includes('--demo')
  ? ''
  : env('TRADER_PRIVATE_KEY');
const QUOTE_WAIT_S = Number(process.env.RFQ_QUOTE_WAIT_S || '30');

type Result = 'pass' | 'fail' | 'blocked';
const matrix: { case: string; result: Result; reason: string }[] = [];
const record = (name: string, result: Result, reason: string): void => {
  matrix.push({ case: name, result, reason });
  console.log(`${result.toUpperCase()} ${name}: ${reason}`);
};

/** Codes that mean a gate outside this app is shut. */
const BLOCKING = new Set([
  'REQUEST_NOT_ALLOWED',
  'RFQ_VENUE_UNAVAILABLE',
  'BUILDER_CODES_NOT_ENABLED',
  'NOT_ONBOARDED',
]);
const code = (error: unknown): string => Paradex.Errors.describe(error).code;

async function waitForQuote(
  rfqs: RfqClient,
  id: string,
  side: 'BUY' | 'SELL',
): Promise<{ price: string } | undefined> {
  for (let s = 0; s < QUOTE_WAIT_S; s += 2) {
    const quote = executablePrice(await rfqs.bbo(id), side);
    if (quote !== 'NO_MATCH') return quote;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return undefined;
}

/**
 * Cancels the RFQ if it is still open and waits until the list reads it
 * closed, so the next create is not refused for an RFQ already open.
 */
async function closeRfq(rfqs: RfqClient, id: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const rfq = await rfqs.get(id);
    if (rfq == null || rfq.state === 'CLOSED') return;
    if (attempt === 0) await rfqs.cancel(id);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** RFQ calls on a plain session of the trader's, with no builder. */
async function plainRfqs(): Promise<{
  rfqs: RfqClient;
  account: string;
  request: (
    req: Parameters<Paradex.SessionAccounts['request']>[1],
  ) => Promise<unknown>;
  close: () => Promise<void>;
}> {
  const app = await connectTrader(traderKey);
  const connector = new Paradex.SessionConnector({
    environment: 'testnet',
    paradexChain: app.config.paradexChainId,
    owner: {
      getChainId: app.wallet.getChainId,
      getAddress: app.wallet.getAddress,
      signTypedData: async ({ typedData }) =>
        await app.wallet.signTypedData(typedData),
    },
    storage: Paradex.Session.memoryStorage(),
  });
  const session = await connector.open({
    account: app.account.address,
    scopes: ['trade', 'trade:rfq'],
  });
  const accounts = new Paradex.SessionAccounts({
    session,
    environment: 'testnet',
    paradexChain: app.config.paradexChainId,
  });
  const account = app.account.address;
  const request = async (
    req: Parameters<Paradex.SessionAccounts['request']>[1],
  ): Promise<unknown> => await accounts.request(account, req);
  return {
    rfqs: rfqClient(
      request,
      async (handler) =>
        await accounts.subscribe(account, 'rfq', (data) => {
          handler(data as RfqEvent);
        }),
    ),
    account,
    request,
    close: async () => {
      await accounts.revoke().catch(() => undefined);
    },
  };
}

/** Cancels the RFQs this script opened that are still open. */
async function cancelOpenRfqs(): Promise<void> {
  const { rfqs, request, close } = await plainRfqs();
  try {
    const page = (await request({
      method: 'GET',
      path: '/v1/rfqs?state=OPEN&page_size=100',
    })) as { results?: readonly { id: string; label?: string }[] };
    for (const rfq of page.results ?? []) {
      if (rfq.label?.startsWith('acme-') === true) await closeRfq(rfqs, rfq.id);
    }
  } finally {
    await close();
  }
}

async function demo(): Promise<void> {
  const { page, shot, close } = await openApp(undefined, '/?demo');
  await page.click('#connect');
  await ok(page);
  await page.click('#start');
  await ok(page);
  await page.waitForSelector('#rfq-card:not([hidden])');
  await shot('d1-rfq-legs');
  await page.click('#rfq-form button.primary');
  await ok(page);
  await page.waitForSelector('#rfq-execute:not([hidden])', { timeout: 10_000 });
  await shot('d2-rfq-quote');
  await page.click('#rfq-execute');
  const filled = await ok(page);
  await page.locator('#rfq-fills-box').scrollIntoViewIfNeeded();
  await shot('d3-rfq-filled-with-fee');
  await page.click('#rfq-form button.primary');
  await ok(page);
  await page.click('#rfq-cancel');
  const cancelled = await ok(page);
  await shot('d4-rfq-cancelled');
  await close();
  record('demo screen', 'pass', `${filled} / ${cancelled}`);
}

async function enable(): Promise<boolean> {
  // In the app: an injected wallet is sent to the Paradex app.
  const { page, shot, close } = await openApp(testWallet(traderKey));
  await page.click('#connect');
  await ok(page);
  await page.click('#start');
  await ok(page);
  await page.waitForSelector('#rfq-card:not([hidden])');
  await page.click('#enable-rfq');
  const text = await settled(page);
  await shot('01-enable-rfq-link');
  const linked = await page.isVisible('#enable-rfq-link');
  await close();
  record(
    'enable RFQ (injected wallet)',
    linked || /Paradex app/.test(text) ? 'pass' : 'fail',
    text,
  );
  // From Node with the test wallet, as Privy or a local wallet would.
  try {
    const app = await connectTrader(traderKey);
    const result = await app.enableRfq();
    record('enable RFQ (app.enableRfq)', 'pass', `status ${result.status}`);
    return true;
  } catch (error) {
    record(
      'enable RFQ (app.enableRfq)',
      BLOCKING.has(code(error)) ? 'blocked' : 'fail',
      errorText(error),
    );
    return false;
  }
}

/** A block trade on a plain session: no builder named anywhere. */
async function noBuilder(): Promise<void> {
  const { rfqs, close } = await plainRfqs();
  const opened: string[] = [];
  try {
    const state = await rfqs.platformState();
    const legs = defaultSpread(await rfqs.markets(), 'BTC', Date.now());
    if (legs == null)
      throw new Error('No BTC call spread among the RFQ markets');
    const tick = packageTick(
      await Promise.all(
        legs
          .filter((l) => l.price == null)
          .map(async (l) => ({
            ratio: l.ratio,
            tick: await rfqs.tick(l.market),
          })),
      ),
    );
    const label = rfqLabel('acme-nobuilder', Date.now(), Math.random());
    const rfq = await rfqs.create({ legs, quantity: '1', label, side: 'BUY' });
    opened.push(rfq.id);
    record(
      'no builder: create',
      'pass',
      `${rfq.id} (${state}), legs ${legs.map((l) => l.market).join(', ')}`,
    );
    const quote = await waitForQuote(rfqs, rfq.id, 'BUY');
    if (quote == null) {
      record(
        'no builder: quote',
        'blocked',
        `No maker quote in ${QUOTE_WAIT_S} s (NO_MATCH): the RFQ maker may be down`,
      );
      await closeRfq(rfqs, rfq.id);
      record('no builder: cancel', 'pass', rfq.id);
      return;
    }
    record(
      'no builder: quote',
      'pass',
      `best ask ${quote.price}, tick ${tick}`,
    );
    const price = roundToTick(quote.price, tick, 'BUY');
    await rfqs.execute(rfq.id, {
      price,
      quantity: '1',
      side: 'BUY',
      label: `${label}-x`,
    });
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const after = await rfqs.get(rfq.id);
    record(
      'no builder: execute',
      after?.state === 'CLOSED' && Number(after.filled_quantity ?? '0') > 0
        ? 'pass'
        : 'fail',
      `price ${price}: ${after?.state ?? 'not found'} ${after?.closed_reason ?? ''} filled ${after?.filled_quantity ?? '?'}${rfqs.tradeRejection(rfq.id) != null ? `, rejected: ${rfqs.tradeRejection(rfq.id)}` : ''}`,
    );
    // An execute that did not fill leaves the RFQ open.
    await closeRfq(rfqs, rfq.id);
    const second = await rfqs.create({
      legs,
      quantity: '1',
      label: `${label}-c`,
      side: 'BUY',
    });
    opened.push(second.id);
    await rfqs.cancel(second.id);
    record('no builder: cancel', 'pass', second.id);
  } catch (error) {
    record(
      'no builder',
      BLOCKING.has(code(error)) ? 'blocked' : 'fail',
      errorText(error),
    );
  } finally {
    for (const id of opened) await closeRfq(rfqs, id).catch(() => undefined);
    await close();
  }
}

/** Through Acme Trade's builder session, in the app. */
async function withBuilder(): Promise<void> {
  const { page, shot, close } = await openApp(testWallet(traderKey));
  try {
    await page.click('#connect');
    await ok(page);
    await page.click('#start');
    await ok(page);
    await page.waitForSelector('#rfq-card:not([hidden])');
    await page.waitForFunction(
      "document.querySelector('#rfq-platform')?.textContent !== ''",
    );
    await shot('10-builder-rfq-legs');
    await page.click('#rfq-form button.primary');
    const created = await settled(page);
    if ((await page.locator('#message.error').count()) > 0) {
      await shot('11-builder-rfq-refused');
      record(
        'builder: create',
        /REQUEST_NOT_ALLOWED|RFQ_VENUE_UNAVAILABLE|RFQ_NOT_ENABLED/.test(
          created,
        )
          ? 'blocked'
          : 'fail',
        created,
      );
      return;
    }
    record('builder: create', 'pass', created);
    const quoted = await page
      .waitForSelector('#rfq-execute:not([hidden])', {
        timeout: QUOTE_WAIT_S * 1000,
      })
      .then(() => true)
      .catch(() => false);
    await shot('11-builder-rfq-quote');
    if (!quoted) {
      record(
        'builder: quote',
        'blocked',
        `No maker quote in ${QUOTE_WAIT_S} s (NO_MATCH): the RFQ maker may be down`,
      );
    } else if (process.env.RFQ_BUILDER_EXECUTE_BLOCKED) {
      record(
        'builder: quote',
        'pass',
        (await page.textContent('#rfq-price')) ?? '',
      );
      record(
        'builder: execute with fee',
        'blocked',
        process.env.RFQ_BUILDER_EXECUTE_BLOCKED,
      );
    } else {
      record(
        'builder: quote',
        'pass',
        (await page.textContent('#rfq-price')) ?? '',
      );
      await page.click('#rfq-execute');
      const executed = await settled(page);
      await page.locator('#rfq-card').scrollIntoViewIfNeeded();
      await shot('12-builder-rfq-executed');
      const fee = (await page.textContent('#rfq-fee-total')) ?? '';
      record(
        'builder: execute with fee',
        /filled/.test(executed) &&
          /earned/.test(fee) &&
          !/earned 0 USDC/.test(fee)
          ? 'pass'
          : /REQUEST_NOT_ALLOWED|BUILDER_CODES_NOT_ENABLED/.test(executed)
            ? 'blocked'
            : 'fail',
        `${executed} ${fee}`,
      );
      await page.click('#rfq-form button.primary');
      await settled(page);
    }
    if (await page.isVisible('#rfq-cancel')) {
      await page.click('#rfq-cancel');
      const cancelled = await settled(page);
      await shot('13-builder-rfq-cancelled');
      record(
        'builder: cancel',
        /cancelled/i.test(cancelled) ? 'pass' : 'fail',
        `${cancelled} ${(await page.textContent('#rfq-status')) ?? ''}`,
      );
    }

    // Revoke the approval while an RFQ is open: the session must end.
    await page.click('#rfq-form button.primary');
    const reopened = await settled(page);
    if ((await page.locator('#message.error').count()) > 0) {
      record(
        'builder: revoke mid-RFQ',
        'blocked',
        `could not open an RFQ: ${reopened}`,
      );
      return;
    }
    const app = await connectTrader(traderKey);
    await app.revokeApproval();
    await page
      .waitForSelector('#start-card:not([hidden])', { timeout: 30_000 })
      .catch(() => undefined);
    const message = (await page.textContent('#message')) ?? '';
    await shot('14-revoked-mid-rfq');
    record(
      'builder: revoke mid-RFQ',
      (await page.isVisible('#start-card')) ? 'pass' : 'fail',
      message,
    );
  } finally {
    await close();
  }
}

try {
  await demo();
  const enabled = process.argv.includes('--demo') ? undefined : await enable();
  if (enabled === true) {
    await noBuilder();
    await withBuilder();
  } else if (enabled === false) {
    for (const name of ['no builder', 'builder session', 'revoke mid-RFQ']) {
      record(name, 'blocked', 'RFQ could not be enabled for the trader');
    }
  }
} finally {
  // The revoke case leaves its RFQ open; so may a failed case.
  if (traderKey !== '') await cancelOpenRfqs().catch(() => undefined);
  if (traderKey !== '')
    await connectTrader(traderKey)
      .then(async (app) => await app.revokeApproval())
      .catch(() => undefined);
  const dir = process.env.SCREENSHOT_DIR ?? 'screenshots/rfq';
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'matrix.json'),
    `${JSON.stringify(matrix, null, 2)}\n`,
  );
  await stop();
}
