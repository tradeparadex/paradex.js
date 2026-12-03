/**
 * What goes wrong, and what the SDK says about it, on testnet. Each line is
 * one failure with its code; none of the orders can fill (price 30,000).
 */
import * as Paradex from '@paradex/sdk';
import { ethers } from 'ethers';

import { env, openApp, settled, stop, testWallet } from './harness.ts';

const key = env('TRADER_PRIVATE_KEY');
const builder = {
  account: env('VITE_BUILDER_ACCOUNT'),
  feeRate: '0.0005',
  maxFeeRate: '0.001',
};
const order = {
  market: 'BTC-USD-PERP',
  side: 'BUY',
  type: 'LIMIT',
  size: '0.001',
  price: '30000',
  instruction: 'POST_ONLY',
} as const;

const connect = async (
  maxFeeRate = builder.maxFeeRate,
): Promise<Paradex.BuilderApp> =>
  await Paradex.BuilderApp.connect({
    environment: 'testnet',
    wallet: Paradex.Wallet.fromEthers({
      signer: new ethers.Wallet(key),
      chainId: 11155111,
    }),
    builder: { ...builder, maxFeeRate },
  });

async function outcome(
  name: string,
  action: () => Promise<unknown>,
): Promise<void> {
  try {
    const result = await action();
    const id = (result as { id?: string } | null)?.id;
    console.log(`${name}: accepted${id != null ? ` (${id})` : ''}`);
  } catch (error) {
    const { code, status, hint } = Paradex.Errors.describe(error);
    console.log(`${name}: ${code} ${status ?? '-'} ${hint}`);
  }
}

const wait = async (seconds: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
};

try {
  // In the app: the user presses Reject.
  const wallet = testWallet(key);
  const { page, shot, close } = await openApp(wallet);
  await page.click('#connect');
  await settled(page);
  wallet.reject = true;
  await page.click('#start');
  console.log(`rejected signature (app): ${await settled(page)}`);
  await shot('20-rejected-signature');
  wallet.reject = false;
  await page.click('#start');
  await settled(page);

  const app = await connect();

  // A session open in the app while the approval is revoked elsewhere.
  await outcome('revoke approval', async () => {
    await app.revokeApproval();
  });
  await wait(3);
  await page.fill('[name=price]', order.price);
  await page.click('#order button');
  console.log(`order after approval revoked (app): ${await settled(page)}`);
  await shot('21-order-after-approval-revoked');
  await close();

  // No approval at all: a grant that names no builder.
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
  const plain = await connector.open({ account: app.account.address });
  const accounts = new Paradex.SessionAccounts({
    session: plain,
    environment: 'testnet',
    paradexChain: app.config.paradexChainId,
  });
  await outcome('no approval', async () =>
    accounts.placeOrder(app.account.address, {
      ...order,
      builder: builder.account,
      builderFeeRate: builder.feeRate,
    }),
  );
  await accounts.revoke();

  // Fees: above the session's ceiling, then above the market's cap.
  const session = await app.openSession({ label: 'Acme Trade failures' });
  await outcome('fee above approved (SDK check)', async () =>
    session.placeOrder({ ...order, builderFeeRate: '0.0011' }),
  );
  await outcome('fee above approved (server)', async () =>
    session.accounts.placeOrder(session.account, {
      ...order,
      builder: builder.account,
      builderFeeRate: '0.0011',
    }),
  );
  await outcome('market order', async () =>
    session.placeOrder({ ...order, type: 'MARKET', instruction: 'IOC' }),
  );
  const high = await connect('0.003');
  await outcome('approve above the platform cap', async () => {
    const s = await high.openSession({ label: 'Acme Trade failures' });
    try {
      await s.placeOrder({ ...order, builderFeeRate: '0.0026' });
    } finally {
      await s.revoke();
    }
  });

  // Revoked: by this client, and by another.
  await session.revoke();
  await outcome('order after revoke', async () => session.placeOrder(order));
  await outcome('revoke twice', async () => {
    await session.revoke();
  });

  // Expired.
  await outcome('expired session', async () => {
    const short = await app.openSession({ ttlSeconds: 60 });
    await wait(75);
    return await short.placeOrder(order);
  });

  // An injected wallet cannot list approvals.
  await outcome('list approvals, injected wallet', async () => {
    const injected = await Paradex.BuilderApp.connect({
      environment: 'testnet',
      wallet: Paradex.Wallet.fromEip1193({
        provider: {
          request: async ({ method, params }) =>
            await wallet.request(method, params ?? []),
        },
      }),
      builder,
    });
    return await injected.listApprovals();
  });
  for (const a of await app.listApprovals({ includeInactive: true })) {
    console.log(`approval: ${a.builder.account.slice(0, 8)} ${a.status}`);
  }
} finally {
  await stop();
}
