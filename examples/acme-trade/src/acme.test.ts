import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Paradex from '@paradex/sdk';

import { MARKET, readConfig } from './config.ts';
import { DEMO_ORDER, demoBackend } from './demo.ts';
import { bps, errorText, shortAddress, usdc } from './format.ts';

const config = readConfig({ VITE_BUILDER_ACCOUNT: '0xb1' });

test('readConfig needs a builder account and defaults the rates', () => {
  assert.throws(() => readConfig({}), /VITE_BUILDER_ACCOUNT/);
  assert.equal(config.feeRate, '0.0005');
  assert.equal(config.maxFeeRate, '0.0005');
  assert.equal(
    readConfig({ VITE_BUILDER_ACCOUNT: '0xb1', VITE_MAX_FEE_RATE: '0.001' })
      .maxFeeRate,
    '0.001',
  );
});

test('formatting', () => {
  assert.equal(bps('0.0005'), '5 bps');
  assert.equal(bps('0.00025'), '2.5 bps');
  assert.equal(usdc('25'), '25 USDC');
  assert.equal(usdc('0.00000001'), '<0.0001 USDC');
  assert.equal(shortAddress('0x1234567890abcdef'), '0x1234…cdef');
});

test('errors read as a code and a hint', () => {
  assert.equal(
    errorText(new Paradex.WalletRejectedError({ code: 4001 })),
    'WALLET_REJECTED: The user rejected the wallet prompt. You can try again.',
  );
  assert.equal(errorText(new Error('plain')), 'plain');
  assert.match(
    errorText(
      new Paradex.ParadexApiError(400, {
        error: 'INVALID_REQUEST_PARAMETER',
        message: 'price: too low',
        data: { price: 'too low' },
      }),
    ),
    /^INVALID_REQUEST_PARAMETER: .* price: too low$/,
  );
});

test('demo: 0.5 BTC at 100,000 pays 25 USDC at 5 bps', async () => {
  const backend = demoBackend(config);
  const order = { market: MARKET, side: 'BUY', type: 'LIMIT' } as const;
  await assert.rejects(backend.placeOrder({ ...order, ...DEMO_ORDER }));
  await backend.openSession();
  await backend.placeOrder({ ...order, ...DEMO_ORDER });
  const [fill] = await backend.listFills();
  assert.equal(fill?.builder_fee, '25');
  assert.equal(fill?.builder, '0xb1');
  await backend.placeOrder({
    ...order,
    type: 'MARKET',
    size: '0.5',
    price: '',
  });
  assert.equal((await backend.listFills())[0]?.builder_fee, '25');
  await backend.revoke();
  await assert.rejects(backend.placeOrder({ ...order, ...DEMO_ORDER }));
});
