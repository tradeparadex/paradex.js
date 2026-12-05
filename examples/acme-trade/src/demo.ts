import * as Paradex from '@paradex/sdk';
import type { BuilderStats, Fill } from '@paradex/sdk';

import type { Backend } from './backend.ts';
import type { AcmeConfig } from './config.ts';

/** Made-up numbers, used only for screens labelled "Demo data". */
export const DEMO_ORDER = { size: '0.5', price: '100000' } as const;

export const DEMO_CONFIG: AcmeConfig = {
  builderAccount:
    '0x0000000000000000000000000000000000000000000000000000000000ace',
  feeRate: '0.0005',
  maxFeeRate: '0.001',
};

const AS_OF = Date.UTC(2026, 11, 1, 12);

function demoStats(account: string): BuilderStats {
  return {
    builder: { account, name: 'Acme Trade' },
    window: '7d',
    fees_paid: '1250',
    volume: '2500000',
    users: 12,
    fills: 48,
    as_of: AS_OF,
  };
}

/** The whole flow with no wallet and no network. */
export function demoBackend(config: AcmeConfig): Backend {
  const fills: Fill[] = [];
  let open = false;
  const estimateFee = (size: string, price: string): string =>
    Paradex.estimateBuilderFee({ size, price, feeRate: config.feeRate });

  return {
    connect: async () => ({
      owner: '0x00000000000000000000000000000000000ACE00',
      account: '0x0ace',
      accountExists: false,
      sessionRestored: false,
    }),
    openSession: async () => {
      open = true;
    },
    placeOrder: async (order) => {
      if (!open) throw new Error('Start trading first');
      const id = `demo-${fills.length + 1}`;
      const price = order.price || DEMO_ORDER.price;
      const shared = {
        id,
        account: '0x0ace',
        market: order.market,
        side: order.side,
        size: order.size,
        price,
        created_at: AS_OF,
        builder: config.builderAccount,
        builder_fee_rate: config.feeRate,
      };
      fills.unshift({
        ...shared,
        order_id: id,
        liquidity: 'TAKER',
        fee: '0',
        fee_currency: 'USDC',
        builder_fee: estimateFee(order.size, price),
      });
      return {
        ...shared,
        type: order.type,
        remaining_size: '0',
        status: 'CLOSED',
      };
    },
    cancelOrder: async () => undefined,
    listOpenOrders: async () => [],
    findOrder: async () => undefined,
    listFills: async () => fills,
    stats: async () => {
      const row = demoStats(config.builderAccount);
      return { stats: [row], leaderboard: [{ ...row, rank: 1 }] };
    },
    revoke: async () => {
      open = false;
    },
    estimateFee,
    approvalsUrl: `https://${Paradex.SIWE_DOMAINS.testnet}/settings/builder-approvals`,
  };
}
