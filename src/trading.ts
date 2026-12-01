import { SessionApiError } from './session-transport.js';

// REST shapes for orders, fills and account info, as `/v1` returns them.
// Fields are the API's own snake_case names; decimals are strings, times are
// milliseconds. The server may add fields.

export type OrderStatus = 'NEW' | 'UNTRIGGERED' | 'OPEN' | 'CLOSED';

/** @experimental */
export interface Order {
  readonly id: string;
  readonly account: string;
  readonly market: string;
  readonly side: 'BUY' | 'SELL';
  readonly type: string;
  readonly size: string;
  readonly remaining_size: string;
  readonly price: string;
  readonly status: OrderStatus | (string & Record<never, never>);
  readonly instruction?: string;
  readonly client_id?: string;
  readonly avg_fill_price?: string;
  readonly flags?: readonly string[];
  /**
   * Why the order closed without filling in full, e.g. `USER_CANCELED` or a
   * builder reason (`BuilderCancelReason`).
   */
  readonly cancel_reason?: string;
  readonly created_at: number;
  readonly last_updated_at?: number;
  /** The builder the order is attributed to; absent for none. */
  readonly builder?: string;
  /** The builder fee rate, a decimal fraction (`"0.0005"` = 5 bps). */
  readonly builder_fee_rate?: string;
}

/** @experimental */
export interface Fill {
  readonly id: string;
  readonly account: string;
  readonly market: string;
  readonly order_id: string;
  readonly client_id?: string;
  readonly side: 'BUY' | 'SELL';
  readonly liquidity: 'TAKER' | 'MAKER' | (string & Record<never, never>);
  readonly fill_type?: string;
  readonly price: string;
  readonly size: string;
  readonly remaining_size?: string;
  /** The exchange fee, in `fee_currency`. */
  readonly fee: string;
  readonly fee_currency: string;
  readonly realized_pnl?: string;
  readonly realized_funding?: string;
  readonly created_at: number;
  /** The builder paid on this fill; absent for none. */
  readonly builder?: string;
  /** The builder fee rate, a decimal fraction. */
  readonly builder_fee_rate?: string;
  /** The builder fee in USDC, charged on top of `fee`. */
  readonly builder_fee?: string;
}

/** A page of results and the cursors around it. */
export interface Page<T> {
  readonly results: readonly T[];
  /** Pass as `cursor` for the next page; `null` on the last one. */
  readonly next: string | null;
  readonly prev: string | null;
}

export interface FillsQuery {
  readonly market?: string;
  /** Milliseconds. */
  readonly startAt?: number;
  /** Milliseconds. */
  readonly endAt?: number;
  readonly cursor?: string;
  /** Defaults to 100 on the server; at most 5000. */
  readonly pageSize?: number;
}

export interface OrdersHistoryQuery extends FillsQuery {
  readonly side?: 'BUY' | 'SELL';
  readonly status?: 'OPEN' | 'CLOSED' | 'NEW';
  readonly type?: string;
  readonly clientId?: string;
}

export type OnboardingStatus =
  | 'ONBOARDING'
  | 'ONBOARDED'
  | 'ONBOARDING_FAILED'
  | 'BLOCKED'
  | 'UNKNOWN';

/**
 * `GET /v1/account/info`. `onboarding_status` and `is_deployed` are absent
 * on servers that predate them.
 */
export interface AccountInfo {
  readonly account: string;
  /**
   * `ONBOARDING` while a new account waits to be deployed (deferred deploy);
   * it trades once `ONBOARDED`.
   */
  readonly onboarding_status?: OnboardingStatus;
  readonly is_deployed?: boolean;
  readonly kind?: string;
  readonly parent_account?: string;
  readonly created_at?: number;
}

/** Builds a query string from defined values; empty when there are none. */
export function queryString(
  params: Record<string, string | number | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') query.set(key, String(value));
  }
  const text = query.toString();
  return text === '' ? '' : `?${text}`;
}

export function fillsQueryParams(
  q: FillsQuery,
): Record<string, string | number | undefined> {
  if (
    q.pageSize != null &&
    (!Number.isSafeInteger(q.pageSize) || q.pageSize < 1)
  ) {
    throw new Error('pageSize must be a positive integer');
  }
  return {
    market: q.market,
    start_at: q.startAt,
    end_at: q.endAt,
    cursor: q.cursor,
    page_size: q.pageSize,
  };
}

export function toPage<T>(body: unknown, what: string): Page<T> {
  const record = (body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(record.results)) {
    throw new SessionApiError(200, {
      error: 'INVALID_RESPONSE',
      message: `${what} returned no results`,
    });
  }
  const cursor = (v: unknown): string | null =>
    typeof v === 'string' && v !== '' ? v : null;
  return {
    results: record.results as T[],
    next: cursor(record.next),
    prev: cursor(record.prev),
  };
}
