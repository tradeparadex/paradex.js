import * as Paradex from '@paradex/sdk';

import type { Backend } from './backend.ts';
import { APP_NAME, MARKET, type AcmeConfig } from './config.ts';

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
      session = await app.restoreSession({ onDropped: dropped });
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
    get approvalsUrl() {
      return (
        app?.approvalsSettingsUrl ??
        `https://${Paradex.SIWE_DOMAINS.testnet}/settings/builder-approvals`
      );
    },
  };
}
