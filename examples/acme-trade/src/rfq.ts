/**
 * RFQ (block trade) helpers. The SDK has no RFQ calls yet, so these go
 * through `session.accounts.request`; the pure helpers at the top carry
 * the pricing rules and are unit tested.
 */

export type Side = 'BUY' | 'SELL';

export interface RfqLeg {
  readonly market: string;
  readonly side: Side;
  /** Positive integer, as a string. */
  readonly ratio: string;
  /** Set only on a hedge leg; the server replaces it with the mark. */
  readonly price?: string;
}

export interface Rfq {
  readonly id: string;
  readonly label?: string;
  readonly state: 'OPEN' | 'CLOSED';
  readonly closed_reason?: string;
  readonly quantity: string;
  readonly filled_quantity?: string;
  readonly expires_at: number;
  readonly created_at?: number;
  readonly legs: readonly RfqLeg[];
}

export interface Bbo {
  readonly best_executable_bid_price?: string;
  readonly best_executable_bid_quantity?: string;
  readonly best_executable_ask_price?: string;
  readonly best_executable_ask_quantity?: string;
  readonly best_bid_price?: string;
  readonly best_ask_price?: string;
  readonly mark_price?: string;
}

// Decimal strings as scaled BigInts, so 0.1 + 0.2 stays exact.

function scaleOf(value: string): number {
  const dot = value.indexOf('.');
  return dot < 0 ? 0 : value.length - dot - 1;
}

function toScaled(value: string, scale: number): bigint {
  const trimmed = value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Not a decimal: "${value}"`);
  }
  const negative = trimmed.startsWith('-');
  const [whole = '0', fraction = ''] = trimmed.replace('-', '').split('.');
  if (fraction.length > scale) throw new Error(`Too many decimals: ${value}`);
  const digits = BigInt(whole + fraction.padEnd(scale, '0'));
  return negative ? -digits : digits;
}

function fromScaled(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value)
    .toString()
    .padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, '');
  const text = fraction === '' ? whole : `${whole}.${fraction}`;
  return negative && text !== '0' ? `-${text}` : text;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/**
 * The price step of a package: the gcd of each strategy leg's
 * `ratio × price tick`. A package price is the ratio-weighted sum of its
 * legs, so it moves in steps of that gcd. Hedge legs are left out: their
 * price is fixed at the mark when the RFQ is created.
 */
export function packageTick(
  legs: readonly { readonly ratio: string; readonly tick: string }[],
): string {
  if (legs.length === 0) throw new Error('A package needs at least one leg');
  const scale = Math.max(...legs.map((l) => scaleOf(l.tick)));
  let step = 0n;
  for (const leg of legs) {
    const ratio = BigInt(leg.ratio);
    const tick = toScaled(leg.tick, scale);
    if (ratio <= 0n || tick <= 0n) {
      throw new Error('Ratios and ticks must be positive');
    }
    step = gcd(step, ratio * tick);
  }
  return fromScaled(step, scale);
}

/**
 * Snaps a package price to its tick on the side that still trades: a
 * buyer rounds up, a seller rounds down. Works for credit (negative)
 * prices too, where "up" is towards zero.
 */
export function roundToTick(price: string, tick: string, side: Side): string {
  const scale = Math.max(scaleOf(price), scaleOf(tick));
  const p = toScaled(price, scale);
  const t = toScaled(tick, scale);
  if (t <= 0n) throw new Error('Tick must be positive');
  // Floor division that also floors negatives.
  const floor = p >= 0n ? p / t : -((-p + t - 1n) / t);
  const down = floor * t;
  const snapped = down === p || side === 'SELL' ? down : down + t;
  return fromScaled(snapped, scale);
}

/** How a package price reads to the side trading it. */
export function netPriceLabel(price: string, side: Side): string {
  const value = toScaled(price, scaleOf(price));
  if (value === 0n) return 'Even: no premium either way';
  const amount = fromScaled(value < 0n ? -value : value, scaleOf(price));
  const pays = (side === 'BUY') === value > 0n;
  return pays
    ? `Debit: you pay ${amount} USDC per package`
    : `Credit: you receive ${amount} USDC per package`;
}

/** The price a taker can execute at now, or why there is none. */
export function executablePrice(
  bbo: Bbo | undefined,
  side: Side,
): { readonly price: string; readonly quantity?: string } | 'NO_MATCH' {
  // A buyer lifts the makers' ask; a seller hits their bid.
  const price =
    side === 'BUY'
      ? bbo?.best_executable_ask_price
      : bbo?.best_executable_bid_price;
  const quantity =
    side === 'BUY'
      ? bbo?.best_executable_ask_quantity
      : bbo?.best_executable_bid_quantity;
  if (price == null || price === '') return 'NO_MATCH';
  return quantity != null && quantity !== '' ? { price, quantity } : { price };
}

/** Milliseconds or seconds since the epoch, as the API sends either. */
function toMs(timestamp: number): number {
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

/** One line for where an RFQ stands. */
export function rfqStatus(rfq: Rfq, nowMs: number): string {
  if (rfq.state === 'CLOSED') {
    const filled = Number(rfq.filled_quantity ?? '0') > 0;
    if (filled) return `Filled ${rfq.filled_quantity} of ${rfq.quantity}`;
    return `Closed: ${rfq.closed_reason ?? 'no reason given'}`;
  }
  const left = Math.ceil((toMs(rfq.expires_at) - nowMs) / 1000);
  if (left <= 0) return 'Expired';
  return `Open, expires in ${left} s`;
}

export function isExpired(rfq: Rfq, nowMs: number): boolean {
  return rfq.state === 'OPEN' && toMs(rfq.expires_at) <= nowMs;
}

/** A label unique enough to find our RFQ in the list after the 202. */
export function rfqLabel(app: string, nowMs: number, random: number): string {
  return `${app.toLowerCase().replace(/\s+/g, '-')}-${nowMs}-${Math.floor(random * 1e6)}`;
}

// The client.

export type Request = (req: {
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly path: string;
  readonly body?: unknown;
}) => Promise<unknown>;

export interface CreateRfq {
  readonly legs: readonly RfqLeg[];
  readonly quantity: string;
  readonly label: string;
}

export interface ExecuteRfq {
  readonly price: string;
  readonly quantity: string;
  readonly side: Side;
  readonly label: string;
  /** Names the builder that charges a fee on this block trade. */
  readonly builder?: { readonly account: string; readonly feeRate: string };
}

export interface RfqClient {
  platformState: () => Promise<string>;
  markets: () => Promise<readonly string[]>;
  tick: (market: string) => Promise<string>;
  /** Creates the RFQ and returns it once it shows up in the list. */
  create: (rfq: CreateRfq) => Promise<Rfq>;
  get: (id: string, label: string) => Promise<Rfq | undefined>;
  bbo: (id: string) => Promise<Bbo>;
  execute: (id: string, execute: ExecuteRfq) => Promise<void>;
  cancel: (id: string) => Promise<void>;
}

const sleep = async (ms: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

/**
 * `request` is a session's `accounts.request` bound to its account. A
 * create and an execute answer 202: the result arrives on the `rfq`
 * websocket channel, which is JSON on the binary (SBE) socket, so this
 * polls the RFQ list and fills instead.
 */
export function rfqClient(request: Request): RfqClient {
  const ticks = new Map<string, string>();
  const findByLabel = async (label: string): Promise<Rfq | undefined> => {
    const page = (await request({
      method: 'GET',
      path: '/v1/rfqs?page_size=50',
    })) as { results?: readonly Rfq[] };
    return page.results?.find((r) => r.label === label);
  };

  return {
    platformState: async () => {
      const body = (await request({
        method: 'GET',
        path: '/v1/rfqs/platform-state',
      })) as { state?: string; platform_state?: string; venue_state?: string };
      return body.state ?? body.platform_state ?? body.venue_state ?? 'UNKNOWN';
    },
    markets: async () => {
      const body = (await request({
        method: 'GET',
        path: '/v1/rfqs/markets',
      })) as {
        markets_info?: readonly { symbol: string }[];
        markets?: readonly string[];
      };
      return body.markets_info?.map((m) => m.symbol) ?? body.markets ?? [];
    },
    tick: async (market) => {
      const known = ticks.get(market);
      if (known != null) return known;
      const body = (await request({
        method: 'GET',
        path: `/v1/markets?market=${encodeURIComponent(market)}`,
      })) as { results?: readonly { price_tick_size?: string }[] };
      const tick = body.results?.[0]?.price_tick_size;
      if (tick == null) throw new Error(`No price tick for ${market}`);
      ticks.set(market, tick);
      return tick;
    },
    create: async ({ legs, quantity, label }) => {
      await request({
        method: 'POST',
        path: '/v1/rfqs',
        body: { legs, quantity, label, is_anonymous: true },
      });
      for (let attempt = 0; attempt < 10; attempt++) {
        const rfq = await findByLabel(label);
        if (rfq != null) return rfq;
        await sleep(1000);
      }
      throw new Error(
        'The RFQ was accepted but has not shown up yet. Refresh in a moment.',
      );
    },
    get: async (id, label) => {
      const rfq = await findByLabel(label);
      return rfq?.id === id ? rfq : undefined;
    },
    bbo: async (id) =>
      (await request({
        method: 'GET',
        path: `/v1/rfqs/${encodeURIComponent(id)}/bbo`,
      })) as Bbo,
    execute: async (id, { price, quantity, side, label, builder }) => {
      await request({
        method: 'POST',
        path: `/v1/rfqs/${encodeURIComponent(id)}/execute`,
        body: {
          price,
          quantity,
          side,
          label,
          ...(builder != null
            ? { builder: builder.account, builder_fee_rate: builder.feeRate }
            : {}),
        },
      });
    },
    cancel: async (id) => {
      await request({
        method: 'DELETE',
        path: `/v1/rfqs/${encodeURIComponent(id)}`,
      });
    },
  };
}

const MONTHS = 'JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC';

/** `BTC-USD-11DEC26-58000-C` → its expiry and strike, or undefined. */
export function parseOption(market: string):
  | {
      readonly underlying: string;
      readonly expiry: number;
      readonly strike: number;
      readonly kind: 'C' | 'P';
    }
  | undefined {
  const match =
    /^([A-Z0-9]+)-USD-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(
      market,
    );
  if (match == null) return undefined;
  const [
    ,
    underlying = '',
    day = '',
    month = '',
    year = '',
    strike = '',
    kind,
  ] = match;
  const monthIndex = MONTHS.indexOf(month) / 3;
  if (!Number.isInteger(monthIndex) || monthIndex < 0) return undefined;
  return {
    underlying,
    expiry: Date.UTC(2000 + Number(year), monthIndex, Number(day)),
    strike: Number(strike),
    kind: kind as 'C' | 'P',
  };
}

/**
 * A starting structure from the RFQ markets: a call spread on the nearest
 * expiry after `nowMs`, buying the middle strike and selling the next one
 * up, with a perp hedge. The user can change every leg.
 */
export function defaultSpread(
  markets: readonly string[],
  underlying: string,
  nowMs: number,
): readonly RfqLeg[] | undefined {
  const calls = markets
    .map((market) => ({ market, option: parseOption(market) }))
    .filter(
      (m) =>
        m.option?.underlying === underlying &&
        m.option.kind === 'C' &&
        m.option.expiry > nowMs,
    );
  const expiry = Math.min(...calls.map((c) => c.option?.expiry ?? Infinity));
  const strikes = calls
    .filter((c) => c.option?.expiry === expiry)
    .sort((a, b) => (a.option?.strike ?? 0) - (b.option?.strike ?? 0));
  if (strikes.length < 2) return undefined;
  const middle = Math.min(Math.floor(strikes.length / 2), strikes.length - 2);
  const perp = `${underlying}-USD-PERP`;
  return [
    { market: strikes[middle]?.market ?? '', side: 'BUY', ratio: '1' },
    { market: strikes[middle + 1]?.market ?? '', side: 'SELL', ratio: '1' },
    ...(markets.includes(perp)
      ? [{ market: perp, side: 'SELL', ratio: '1', price: '1' } as const]
      : []),
  ];
}
