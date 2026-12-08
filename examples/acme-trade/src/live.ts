import * as Paradex from '@paradex/sdk';

import type { Backend } from './backend.ts';
import { APP_NAME, MARKET, type AcmeConfig } from './config.ts';
import { rfqClient, type RfqEvent } from './rfq.ts';

/** Every session can trade on the book and through RFQ. */
const SCOPES = ['trade', 'trade:rfq'] as const;

/** Paradex testnet, through an injected wallet. */
export function liveBackend(
  config: AcmeConfig,
  provider: Paradex.Eip1193Provider | undefined,
  onDropped: (reason: Error) => void,
): Backend {
  let app: Paradex.BuilderApp | undefined;
  let session: Paradex.BuilderSession | undefined;

  const dropped = (reason: Error): void => {
    session = undefined;
    onDropped(reason);
  };
  const connected = (): Paradex.BuilderApp => {
    if (app == null) throw new Error('Connect a wallet first');
    return app;
  };
  const live = (): Paradex.BuilderSession => {
    if (session == null) throw new Error('Start trading first');
    return session;
  };

  return {
    connect: async () => {
      if (provider == null) throw new Error('No wallet found in this browser');
      session?.close();
      session = undefined;
      app = await Paradex.BuilderApp.connect({
        environment: 'testnet',
        wallet: Paradex.Wallet.fromEip1193({ provider }),
        builder: {
          account: config.builderAccount,
          feeRate: config.feeRate,
          maxFeeRate: config.maxFeeRate,
        },
      });
      session = await app.restoreSession({
        scopes: SCOPES,
        onDropped: dropped,
      });
      return {
        owner: app.ownerAddress,
        account: app.account.address,
        accountExists: app.account.exists,
        sessionRestored: session != null,
      };
    },
    openSession: async () => {
      session = await connected().openSession({
        label: APP_NAME,
        scopes: SCOPES,
        onDropped: dropped,
      });
    },
    placeOrder: async (order) => await live().placeOrder(order),
    cancelOrder: async (id) => {
      await live().cancelOrder(id);
    },
    listOpenOrders: async () => await live().listOpenOrders({ market: MARKET }),
    findOrder: async (id) =>
      (
        await live().listOrdersHistory({ market: MARKET, pageSize: 20 })
      ).results.find((o) => o.id === id),
    listFills: async () =>
      (await live().listFills({ market: MARKET, pageSize: 10 })).results,
    stats: async () => {
      try {
        const [stats, leaderboard] = await Promise.all([
          connected().builderStats(),
          connected().leaderboard('7d'),
        ]);
        return { stats, leaderboard };
      } catch (error) {
        if (Paradex.Errors.isCode(error, 'NOT_FOUND')) return undefined;
        throw error;
      }
    },
    revoke: async () => {
      await live().revoke();
      session = undefined;
    },
    estimateFee: (size, price) =>
      Paradex.estimateBuilderFee({ size, price, feeRate: config.feeRate }),
    enableRfq: async () => {
      const current = connected();
      if (!current.canManageApprovals) {
        return { link: `https://${Paradex.SIWE_DOMAINS.testnet}/` };
      }
      await current.enableRfq();
      return {};
    },
    rfq: () => {
      const current = live();
      return rfqClient(
        async (req) => await current.accounts.request(current.account, req),
        // The rfq channel is JSON; the SDK hands it over as objects.
        async (handler) =>
          await current.accounts.subscribe(current.account, 'rfq', (data) => {
            handler(data as RfqEvent);
          }),
      );
    },
    listRecentFills: async () =>
      (await live().listFills({ pageSize: 20 })).results,
    get approvalsUrl() {
      return (
        app?.approvalsSettingsUrl ??
        `https://${Paradex.SIWE_DOMAINS.testnet}/settings/builder-approvals`
      );
    },
  };
}
