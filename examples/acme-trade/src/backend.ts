import type {
  BuilderLeaderboardRow,
  BuilderStats,
  Fill,
  Order,
} from '@paradex/sdk';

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
}
