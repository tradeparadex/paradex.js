import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  blockBuilderFeeEstimate,
  defaultSpread,
  executablePrice,
  isExpired,
  legBuilderFee,
  netPriceLabel,
  packageTick,
  parseOption,
  rfqClient,
  rfqStatus,
  roundToTick,
  type Request,
  type Rfq,
  type RfqEvent,
} from './rfq.ts';

test('packageTick is the gcd of ratio times tick', () => {
  assert.equal(packageTick([{ ratio: '1', tick: '5' }]), '5');
  assert.equal(
    packageTick([
      { ratio: '1', tick: '5' },
      { ratio: '2', tick: '5' },
    ]),
    '5',
  );
  assert.equal(
    packageTick([
      { ratio: '2', tick: '0.5' },
      { ratio: '3', tick: '0.5' },
    ]),
    '0.5',
  );
  assert.equal(
    packageTick([
      { ratio: '2', tick: '0.5' },
      { ratio: '4', tick: '0.5' },
    ]),
    '1',
  );
  assert.equal(
    packageTick([
      { ratio: '1', tick: '0.1' },
      { ratio: '1', tick: '0.25' },
    ]),
    '0.05',
  );
  assert.throws(() => packageTick([]), /at least one leg/);
  assert.throws(() => packageTick([{ ratio: '0', tick: '1' }]), /positive/);
});

test('roundToTick rounds a buy up and a sell down', () => {
  assert.equal(roundToTick('123.3', '5', 'BUY'), '125');
  assert.equal(roundToTick('123.3', '5', 'SELL'), '120');
  assert.equal(roundToTick('125', '5', 'BUY'), '125');
  assert.equal(roundToTick('125', '5', 'SELL'), '125');
  assert.equal(roundToTick('0.07', '0.05', 'BUY'), '0.1');
  assert.equal(roundToTick('0.07', '0.05', 'SELL'), '0.05');
});

test('roundToTick handles zero and credit prices', () => {
  assert.equal(roundToTick('0', '5', 'BUY'), '0');
  assert.equal(roundToTick('0', '5', 'SELL'), '0');
  // A buyer pays more: -12 goes up to -10; a seller takes less: -15.
  assert.equal(roundToTick('-12', '5', 'BUY'), '-10');
  assert.equal(roundToTick('-12', '5', 'SELL'), '-15');
  assert.equal(roundToTick('-3', '5', 'BUY'), '0');
  assert.equal(roundToTick('-0.07', '0.05', 'SELL'), '-0.1');
  assert.throws(() => roundToTick('1', '0', 'BUY'), /positive/);
  assert.throws(() => roundToTick('1e3', '1', 'BUY'), /Not a decimal/);
});

test('netPriceLabel says who pays', () => {
  assert.match(netPriceLabel('120', 'BUY'), /^Debit: you pay 120 /);
  assert.match(netPriceLabel('120', 'SELL'), /^Credit: you receive 120 /);
  assert.match(netPriceLabel('-40.5', 'BUY'), /^Credit: you receive 40.5 /);
  assert.match(netPriceLabel('-40.5', 'SELL'), /^Debit: you pay 40.5 /);
  assert.match(netPriceLabel('0', 'BUY'), /^Even/);
  assert.match(netPriceLabel('-0.00', 'SELL'), /^Even/);
});

test('executablePrice reads the side a taker trades against', () => {
  const bbo = {
    best_executable_ask_price: '130',
    best_executable_ask_quantity: '1',
    best_executable_bid_price: '-5',
  };
  assert.deepEqual(executablePrice(bbo, 'BUY'), {
    price: '130',
    quantity: '1',
  });
  assert.deepEqual(executablePrice(bbo, 'SELL'), { price: '-5' });
  assert.equal(executablePrice({ best_ask_price: '130' }, 'BUY'), 'NO_MATCH');
  assert.equal(executablePrice(undefined, 'SELL'), 'NO_MATCH');
});

test('rfqStatus covers open, expired, filled and closed', () => {
  const now = 1_000_000_000_000;
  const rfq: Rfq = {
    id: 'r1',
    state: 'OPEN',
    quantity: '1',
    expires_at: now + 30_000,
    legs: [],
  };
  assert.equal(rfqStatus(rfq, now), 'Open, expires in 30 s');
  // Seconds work as well as milliseconds.
  assert.equal(
    rfqStatus({ ...rfq, expires_at: now / 1000 + 5 }, now),
    'Open, expires in 5 s',
  );
  assert.equal(rfqStatus(rfq, now + 30_000), 'Expired');
  assert.equal(isExpired(rfq, now + 30_000), true);
  assert.equal(isExpired(rfq, now), false);
  assert.equal(
    rfqStatus({ ...rfq, state: 'CLOSED', filled_quantity: '1' }, now),
    'Filled 1 of 1',
  );
  assert.equal(
    rfqStatus(
      {
        ...rfq,
        state: 'CLOSED',
        filled_quantity: '0',
        closed_reason: 'EXPIRED',
      },
      now,
    ),
    'Closed: EXPIRED',
  );
  assert.equal(isExpired({ ...rfq, state: 'CLOSED' }, now + 60_000), false);
});

test('defaultSpread picks a call spread on the nearest expiry, with a hedge', () => {
  const now = Date.UTC(2026, 11, 5);
  const markets = [
    'BTC-USD-PERP',
    'BTC-USD-4DEC26-50000-C',
    'BTC-USD-11DEC26-60000-C',
    'BTC-USD-11DEC26-56000-C',
    'BTC-USD-11DEC26-58000-C',
    'BTC-USD-11DEC26-58000-P',
    'BTC-USD-25DEC26-58000-C',
    'ETH-USD-11DEC26-3000-C',
  ];
  assert.deepEqual(defaultSpread(markets, 'BTC', now), [
    { market: 'BTC-USD-11DEC26-58000-C', side: 'BUY', ratio: '1' },
    { market: 'BTC-USD-11DEC26-60000-C', side: 'SELL', ratio: '1' },
    { market: 'BTC-USD-PERP', side: 'SELL', ratio: '1', price: '1' },
  ]);
  assert.equal(
    defaultSpread(['BTC-USD-11DEC26-58000-C'], 'BTC', now),
    undefined,
  );
  assert.equal(parseOption('BTC-USD-PERP'), undefined);
  assert.equal(parseOption('BTC-USD-11DEC26-58000-C')?.strike, 58000);
});

test('legBuilderFee charges the rate on the underlying, capped for options', () => {
  // Testnet, 8 Dec: a 63000/64000 call spread at 0.00001 with BTC at
  // 47,555.7 charged 0.475557 on each option leg.
  assert.equal(
    legBuilderFee({
      quantity: '1',
      ratio: '1',
      feeRate: '0.00001',
      underlyingPrice: '47555.7',
      optionPremium: '13',
    }),
    '0.475557',
  );
  // At 0.0005 the same legs hit 12.5% of their premium: 1.5 on 12.
  assert.equal(
    legBuilderFee({
      quantity: '1',
      ratio: '1',
      feeRate: '0.0005',
      underlyingPrice: '47544.6',
      optionPremium: '12',
    }),
    '1.5',
  );
  // A perp hedge has no premium cap; size is quantity times ratio.
  assert.equal(
    legBuilderFee({
      quantity: '0.5',
      ratio: '2',
      feeRate: '0.0005',
      underlyingPrice: '100000',
    }),
    '50',
  );
});

test('blockBuilderFeeEstimate is the most every leg can pay', () => {
  const legs = [
    { market: 'BTC-USD-31DEC26-100000-C', side: 'BUY', ratio: '1' },
    { market: 'BTC-USD-31DEC26-110000-C', side: 'SELL', ratio: '1' },
    { market: 'BTC-USD-PERP', side: 'SELL', ratio: '1', price: '1' },
  ] as const;
  assert.equal(blockBuilderFeeEstimate(legs, '1', '0.0005', '100000'), '150');
});

/** A fake API: answers each request from `routes` and records it. */
function fakeApi(routes: (req: Parameters<Request>[0]) => unknown): {
  request: Request;
  sent: Parameters<Request>[0][];
} {
  const sent: Parameters<Request>[0][] = [];
  return {
    sent,
    request: async (req) => {
      sent.push(req);
      return routes(req);
    },
  };
}

const openRfq = (id: string, label: string): Rfq => ({
  id,
  label,
  state: 'OPEN',
  quantity: '1',
  expires_at: Date.now() + 60_000,
  legs: [],
});

test('rfqClient reports the venue reason from the rfq channel', async () => {
  let emit: (event: RfqEvent) => void = () => undefined;
  const { request } = fakeApi((req) =>
    req.method === 'POST' ? { request_id: 'r1' } : { results: [] },
  );
  const client = rfqClient(request, async (handler) => {
    emit = handler;
    return () => undefined;
  });
  const pending = client.execute('rfq-1', {
    price: '7',
    quantity: '1',
    side: 'BUY',
    label: 'x',
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit({
    type: 'RESULT',
    rfq_id: 'rfq-1',
    result: { status: 'FAILED', request_id: 'r1', message: 'side not allowed' },
  });
  await assert.rejects(pending, /Execute refused: side not allowed/);
});

test('rfqClient takes a RESULT that arrives before the 202 is read', async () => {
  let emit: (event: RfqEvent) => void = () => undefined;
  const { request, sent } = fakeApi((req) => {
    if (req.method === 'POST') {
      // The venue answers on the socket before the HTTP response is read.
      emit({
        type: 'RESULT',
        rfq_id: 'rfq-9',
        result: { status: 'SUCCESS', request_id: 'r9' },
      });
      return { request_id: 'r9' };
    }
    return { results: [openRfq('rfq-9', 'mine')] };
  });
  const client = rfqClient(request, async (handler) => {
    emit = handler;
    return () => undefined;
  });
  const rfq = await client.create({
    legs: [],
    quantity: '1',
    label: 'mine',
    side: 'SELL',
  });
  assert.equal(rfq.id, 'rfq-9');
  assert.deepEqual((sent[0]?.body as { side?: string }).side, 'SELL');
});

test('rfqClient follows next until it finds the RFQ', async () => {
  const { request, sent } = fakeApi((req) =>
    req.path.includes('cursor=p2')
      ? { results: [openRfq('rfq-2', 'b')], next: null }
      : { results: [], next: 'p2' },
  );
  const client = rfqClient(request);
  assert.equal((await client.get('rfq-2'))?.id, 'rfq-2');
  assert.equal(sent.length, 2);
  assert.equal(await client.get('rfq-missing'), undefined);
});

test('rfqClient keeps a rejected trade reason per RFQ', async () => {
  let emit: (event: RfqEvent) => void = () => undefined;
  const { request } = fakeApi(() => ({ request_id: 'r3' }));
  const client = rfqClient(request, async (handler) => {
    emit = handler;
    return () => undefined;
  });
  const pending = client.cancel('rfq-3');
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit({
    type: 'TRADE',
    rfq_id: 'rfq-3',
    trade: { state: 'REJECTED', reason: 'risk check' },
  });
  emit({
    type: 'RESULT',
    rfq_id: 'rfq-3',
    result: { status: 'SUCCESS', request_id: 'r3' },
  });
  await pending;
  assert.equal(client.tradeRejection('rfq-3'), 'risk check');
});
