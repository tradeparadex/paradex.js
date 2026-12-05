import type {
  BuilderLeaderboardRow,
  BuilderStats,
  Fill,
  Order,
} from '@paradex/sdk';

import type { RfqClient } from './rfq.ts';

export interface OrderInput {
  readonly market: string;
  readonly side: 'BUY' | 'SELL';
  readonly type: 'MARKET' | 'LIMIT';
  readonly size: string;
  /** Required for LIMIT. */
  readonly price?: string;
}

export interface Connected {
  readonly owner: string;
  readonly account: string;
  readonly accountExists: boolean;
  /** Whether a stored session was picked up again. */
  readonly sessionRestored: boolean;
}

export interface Stats {
  readonly stats: readonly BuilderStats[];
  readonly leaderboard: readonly BuilderLeaderboardRow[];
}

/** What the screens need. `live.ts` talks to Paradex, `demo.ts` makes it up. */
export interface Backend {
  connect: () => Promise<Connected>;
  openSession: () => Promise<void>;
  placeOrder: (order: OrderInput) => Promise<Order>;
  cancelOrder: (id: string) => Promise<void>;
  listOpenOrders: () => Promise<readonly Order[]>;
  /** A recent order, open or closed; `undefined` if not found. */
  findOrder: (id: string) => Promise<Order | undefined>;
  listFills: () => Promise<readonly Fill[]>;
  /** `undefined` when Paradex serves no stats. */
  stats: () => Promise<Stats | undefined>;
  revoke: () => Promise<void>;
  estimateFee: (size: string, price: string) => string;
  readonly approvalsUrl: string;
  /**
   * Turns on RFQ for the account. With an injected wallet this needs the
   * Paradex app, so it returns the link to send the user to instead.
   */
  enableRfq: () => Promise<{ readonly link?: string }>;
  /** RFQ calls through the open session. */
  rfq: () => RfqClient;
  /** Recent fills on any market, newest first: block trades included. */
  listRecentFills: () => Promise<readonly Fill[]>;
}
