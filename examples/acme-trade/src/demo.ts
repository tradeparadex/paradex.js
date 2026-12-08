import * as Paradex from '@paradex/sdk';
import type { BuilderStats, Fill } from '@paradex/sdk';

import type { Backend } from './backend.ts';
import type { AcmeConfig } from './config.ts';
import {
  legBuilderFee,
  parseOption,
  type Rfq,
  type RfqClient,
  type RfqLeg,
} from './rfq.ts';

/** Made-up numbers, used only for screens labelled "Demo data". */
export const DEMO_ORDER = { size: '0.5', price: '100000' } as const;

export const DEMO_CONFIG: AcmeConfig = {
  builderAccount:
    '0x0000000000000000000000000000000000000000000000000000000000ace',
  feeRate: '0.0005',
  maxFeeRate: '0.001',
};

const AS_OF = Date.UTC(2026, 11, 1, 12);

/** A BTC call spread with a perp hedge, quoted at 1,250 / 1,180. */
export const DEMO_RFQ = {
  legs: [
    { market: 'BTC-USD-31DEC26-100000-C', side: 'BUY', ratio: '1' },
    { market: 'BTC-USD-31DEC26-110000-C', side: 'SELL', ratio: '1' },
    { market: 'BTC-USD-PERP', side: 'SELL', ratio: '1', price: '1' },
  ] satisfies readonly RfqLeg[],
  quantity: '1',
  /** BTC's price, which every leg's builder fee is charged on. */
  underlying: '100000',
  ask: '1250',
  bid: '1180',
  /** What each leg fills at when the package trades at the ask. */
  fills: {
    'BTC-USD-31DEC26-100000-C': '3400',
    'BTC-USD-31DEC26-110000-C': '2150',
    'BTC-USD-PERP': '100000',
  } as Record<string, string>,
} as const;

/** RFQ calls with made-up quotes: the maker answers on the second poll. */
function demoRfq(fills: Fill[], config: AcmeConfig): RfqClient {
  const rfqs = new Map<string, Rfq>();
  let polls = 0;
  const update = (id: string, change: Partial<Rfq>): void => {
    const rfq = rfqs.get(id);
    if (rfq != null) rfqs.set(id, { ...rfq, ...change });
  };
  return {
    platformState: async () => 'AVAILABLE',
    markets: async () => DEMO_RFQ.legs.map((l) => l.market),
    tick: async (market) => (market.endsWith('-PERP') ? '0.1' : '5'),
    markPrice: async () => DEMO_RFQ.underlying,
    create: async ({ legs, quantity, label }) => {
      if ([...rfqs.values()].some((r) => r.state === 'OPEN'))
        throw new Error('Cancel the open RFQ first');
      const now = Date.now();
      const rfq: Rfq = {
        id: `demo-rfq-${rfqs.size + 1}`,
        label,
        state: 'OPEN',
        quantity,
        filled_quantity: '0',
        created_at: now,
        expires_at: now + 60_000,
        legs,
      };
      rfqs.set(rfq.id, rfq);
      polls = 0;
      return rfq;
    },
    get: async (id) => {
      const rfq = rfqs.get(id);
      if (rfq?.state === 'OPEN' && rfq.expires_at <= Date.now()) {
        update(id, { state: 'CLOSED', closed_reason: 'EXPIRED' });
      }
      return rfqs.get(id);
    },
    bbo: async (id) => {
      polls += 1;
      const quantity = rfqs.get(id)?.quantity ?? DEMO_RFQ.quantity;
      return polls < 2
        ? { mark_price: '1215' }
        : {
            mark_price: '1215',
            best_executable_ask_price: DEMO_RFQ.ask,
            best_executable_ask_quantity: quantity,
            best_executable_bid_price: DEMO_RFQ.bid,
            best_executable_bid_quantity: quantity,
          };
    },
    execute: async (id, { quantity, side, builder }) => {
      const rfq = rfqs.get(id);
      if (rfq == null) throw new Error('No such RFQ');
      for (const leg of rfq.legs) {
        const price = DEMO_RFQ.fills[leg.market] ?? '0';
        const size = String(Number(quantity) * Number(leg.ratio));
        // Selling the package takes the other side of every leg.
        const legSide =
          side === 'BUY' ? leg.side : leg.side === 'BUY' ? 'SELL' : 'BUY';
        const fillId = `demo-${fills.length + 1}`;
        fills.unshift({
          id: fillId,
          account: '0x0ace',
          market: leg.market,
          order_id: fillId,
          side: legSide,
          liquidity: 'TAKER',
          fill_type: 'BLOCK_TRADE',
          price,
          size,
          fee: '0',
          fee_currency: 'USDC',
          created_at: Date.now(),
          ...(builder != null
            ? {
                builder: builder.account,
                builder_fee_rate: config.feeRate,
                builder_fee: legBuilderFee({
                  quantity,
                  ratio: leg.ratio,
                  feeRate: config.feeRate,
                  underlyingPrice: DEMO_RFQ.underlying,
                  ...(parseOption(leg.market) != null
                    ? { optionPremium: price }
                    : {}),
                }),
              }
            : {}),
        });
      }
      update(id, {
        state: 'CLOSED',
        closed_reason: 'FILLED',
        filled_quantity: quantity,
      });
    },
    cancel: async (id) => {
      update(id, { state: 'CLOSED', closed_reason: 'CANCELLED' });
    },
    tradeRejection: () => undefined,
  };
}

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

  const rfq = demoRfq(fills, config);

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
    enableRfq: async () => ({}),
    rfq: () => {
      if (!open) throw new Error('Start trading first');
      return rfq;
    },
    listRecentFills: async () => fills,
  };
}
