/**
 * Reads the binary (SBE) messages the websocket sends and turns each into
 * the object the JSON feed sends for it: the API's snake_case names,
 * decimals as strings, times in milliseconds.
 *
 * A message's header gives the length of its fixed part, and the reader
 * goes by that, so fields a newer server adds at the end are skipped and
 * fields an older one lacks read as missing.
 */

const SCHEMA_ID = 1;
/** The newest schema version the decoder reads and the server offers. */
const SCHEMA_VERSION = 3;
const HEADER_LENGTH = 8;
const NULL_INT64 = -(2n ** 63n);

/** A message that could not be read. */
export class SbeDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SbeDecodeError';
  }
}

export interface SbeMessage {
  /** The channel's first part, such as `orders` in `orders.ALL`. */
  readonly base: string;
  /** The market it is about; `undefined` for account messages. */
  readonly market: string | undefined;
  readonly data: Readonly<Record<string, unknown>>;
}

/** `url` asking the server for messages this decoder reads. */
export function withSbeParams(url: string): string {
  if (/[?&]sbeSchemaId=/.test(url)) return url;
  const [address = '', fragment] = url.split('#');
  const join = address.includes('?') ? '&' : '?';
  const params = `sbeSchemaId=${SCHEMA_ID}&sbeSchemaVersion=${SCHEMA_VERSION}`;
  // A websocket URL has no use for a fragment, but a custom factory may.
  return `${address}${join}${params}${fragment != null ? `#${fragment}` : ''}`;
}

/** The bytes of a websocket message, or `undefined` for a text message. */
export function binaryFrame(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  // An ArrayBuffer from another realm (a frame, a worker, a test sandbox).
  if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
    return new Uint8Array(data as ArrayBuffer);
  }
  return undefined;
}

const SIDE = { 1: 'BUY', 2: 'SELL' };
const FILL_TYPE = {
  1: 'FILL',
  2: 'LIQUIDATION',
  3: 'UNWIND_TRANSFER',
  4: 'SETTLE_MARKET',
  5: 'RPI',
  6: 'BLOCK_TRADE',
};
const ORDER_TYPE = {
  1: 'LIMIT',
  2: 'MARKET',
  3: 'STOP_LIMIT',
  4: 'STOP_MARKET',
  5: 'TAKE_PROFIT_LIMIT',
  6: 'TAKE_PROFIT_MARKET',
  7: 'STOP_LOSS_LIMIT',
  8: 'STOP_LOSS_MARKET',
};
const ORDER_STATUS = { 1: 'NEW', 2: 'UNTRIGGERED', 3: 'OPEN', 4: 'CLOSED' };
const INSTRUCTION = { 1: 'GTC', 2: 'IOC', 3: 'POST_ONLY', 4: 'RPI' };
const STP = {
  0: '',
  1: 'EXPIRE_MAKER',
  2: 'EXPIRE_TAKER',
  3: 'EXPIRE_BOTH',
};
const LIQUIDITY = { 1: 'MAKER', 2: 'TAKER' };
const POSITION_SIDE = { 1: 'LONG', 2: 'SHORT' };
const POSITION_STATUS = { 1: 'OPEN', 2: 'CLOSED', 3: 'UNSPECIFIED' };
const ACCOUNT_STATUS = { 1: 'ACTIVE', 2: 'LIQUIDATION' };
const REQUEST_STATUS = {
  0: 'UNSPECIFIED',
  1: 'PENDING',
  2: 'PROCESSED',
  3: 'REJECTED',
  4: 'SUCCESS',
};
const REQUEST_TYPE = { 0: 'UNSPECIFIED', 1: 'MODIFY_ORDER' };
const ASSET_KIND = {
  0: 'UNSPECIFIED',
  1: 'PERPETUAL_FUTURE',
  2: 'OPTION',
  3: 'SPOT',
};
const FUNDING_SOURCE = {
  0: 'UNSPECIFIED',
  1: 'PARADEX',
  2: 'BINANCE',
  3: 'BYBIT',
  4: 'OKX',
  5: 'DERIBIT',
  6: 'DERIVE',
  7: 'HYPERLIQUID',
  8: 'LIGHTER',
  9: 'DATABENTO',
  10: 'PUBLISHER',
  11: 'PYTH',
  12: 'STORK',
};
const ORDER_FLAGS = [
  'REDUCE_ONLY',
  'STOP_CONDITION_BELOW_TRIGGER',
  'STOP_CONDITION_ABOVE_TRIGGER',
  'INTERACTIVE',
  'TARGET_STRATEGY_VWAP',
  'MMP',
];
/** By bit. Bit 7 is set for a flag the schema has no bit for. */
const FILL_FLAGS = [
  'interactive',
  'rpi',
  'fastfill',
  undefined,
  undefined,
  undefined,
  undefined,
  'UNKNOWN',
];

/** Reads fields in order, never past the part it was told to stop at. */
class Reader {
  private readonly view: DataView;
  private offset = HEADER_LENGTH;
  private end: number;

  constructor(
    private readonly bytes: Uint8Array,
    blockLength: number,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.end = HEADER_LENGTH + blockLength;
    if (this.end > bytes.byteLength) {
      throw new SbeDecodeError('message is shorter than its header says');
    }
  }

  private take(size: number): number {
    const at = this.offset;
    if (at + size > this.end) throw new SbeDecodeError('message is too short');
    this.offset += size;
    return at;
  }

  /** Whether the fixed part holds another `size` bytes. */
  has(size: number): boolean {
    return this.offset + size <= this.end;
  }

  u8(): number {
    return this.view.getUint8(this.take(1));
  }

  u16(): number {
    return this.view.getUint16(this.take(2), true);
  }

  i16(): number {
    return this.view.getInt16(this.take(2), true);
  }

  u64(): bigint {
    return this.view.getBigUint64(this.take(8), true);
  }

  i64(): bigint {
    return this.view.getBigInt64(this.take(8), true);
  }

  /** A decimal as a string; `''` for none. */
  decimal(places = 8): string {
    const mantissa = this.i64();
    return mantissa === NULL_INT64 ? '' : decimalString(mantissa, places);
  }

  /** A decimal added in a later schema version. */
  addedDecimal(places = 8): string {
    return this.has(8) ? this.decimal(places) : '';
  }

  /** A time in microseconds, as milliseconds. */
  ms(): number {
    return Number(this.i64() / 1000n);
  }

  oneOf(names: Readonly<Record<number, string>>): string {
    return names[this.u8()] ?? 'UNKNOWN';
  }

  flags(names: ReadonlyArray<string | undefined>): string[] {
    const bits = this.u8();
    return names.filter(
      (name, i): name is string => name != null && (bits & (1 << i)) !== 0,
    );
  }

  address(): string {
    const at = this.take(32);
    const hex = Array.from(this.bytes.subarray(at, at + 32), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    return `0x${hex.replace(/^0+(?=.)/, '')}`;
  }

  /** Moves past the fixed part, to the groups and texts after it. */
  endBlock(): void {
    this.offset = this.end;
    this.end = this.bytes.byteLength;
  }

  /** A repeating group. Must be called after {@link endBlock}. */
  group<T>(read: (entry: Reader) => T): T[] {
    const length = this.u16();
    const count = this.u16();
    const out: T[] = [];
    for (let i = 0; i < count; i++) {
      const start = this.take(length);
      const entry = new Reader(this.bytes, 0);
      entry.offset = start;
      entry.end = start + length;
      out.push(read(entry));
    }
    return out;
  }

  /** A text; `''` if the message ends before it (an older server). */
  text(): string {
    if (this.offset === this.end) return '';
    const length = this.u8();
    const at = this.take(length);
    return new TextDecoder().decode(this.bytes.subarray(at, at + length));
  }
}

function decimalString(mantissa: bigint, places: number): string {
  const negative = mantissa < 0n;
  const digits = (negative ? -mantissa : mantissa)
    .toString()
    .padStart(places + 1, '0');
  const fraction = digits.slice(-places).replace(/0+$/, '');
  const whole = digits.slice(0, -places);
  return `${negative ? '-' : ''}${whole}${fraction === '' ? '' : `.${fraction}`}`;
}

/** Drops the fields that are `''`, which the JSON feed leaves out. */
function present(fields: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== ''),
  );
}

function trade(r: Reader): SbeMessage {
  r.i64(); // ts, the same as created_at
  r.i64(); // seq, not in the JSON feed
  const numericId = r.i64();
  const side = r.oneOf(SIDE);
  const price = r.decimal();
  const size = r.decimal();
  const createdAt = r.ms();
  const tradeType = r.oneOf(FILL_TYPE);
  r.endBlock();
  const market = r.text();
  const id = r.text();
  return {
    base: 'trades',
    market,
    data: {
      // The numeric id is too small for a trade id and wraps.
      id: id === '' ? numericId.toString() : id,
      market,
      side,
      size,
      price,
      created_at: createdAt,
      trade_type: tradeType,
    },
  };
}

function bbo(r: Reader): SbeMessage {
  const lastUpdatedAt = r.ms();
  const seqNo = Number(r.i64());
  const bid = r.decimal();
  const bidSize = r.decimal();
  const ask = r.decimal();
  const askSize = r.decimal();
  r.endBlock();
  const market = r.text();
  return {
    base: 'bbo',
    market,
    data: {
      market,
      seq_no: seqNo,
      ask,
      ask_size: askSize,
      bid,
      bid_size: bidSize,
      last_updated_at: lastUpdatedAt,
    },
  };
}

interface Level {
  readonly side: string;
  readonly price: string;
  readonly size: string;
}

function book(r: Reader): SbeMessage {
  const lastUpdatedAt = r.ms();
  const seqNo = Number(r.i64());
  const snapshot = r.u8() === 0;
  const best = (name: string, side: string): Record<string, Level> => {
    const price = r.decimal();
    const size = r.decimal();
    return price === '' ? {} : { [name]: { side, price, size } };
  };
  const interactive = {
    ...best('best_bid_interactive', 'BUY'),
    ...best('best_ask_interactive', 'SELL'),
  };
  const relativeSpread = r.decimal();
  const api = {
    ...best('best_bid_api', 'BUY'),
    ...best('best_ask_api', 'SELL'),
  };
  r.endBlock();
  const level =
    (side: string) =>
    (entry: Reader): Level => ({
      side,
      price: entry.decimal(),
      size: entry.decimal(),
    });
  const levels = [...r.group(level('BUY')), ...r.group(level('SELL'))];
  const market = r.text();
  return {
    base: 'order_book',
    market,
    data: {
      seq_no: seqNo,
      market,
      last_updated_at: lastUpdatedAt,
      update_type: snapshot ? 's' : 'd',
      inserts: snapshot ? levels : [],
      // A removed level has size 0. A new level and a changed one look the
      // same, so both are updates.
      updates: snapshot ? [] : levels.filter((l) => l.size !== '0'),
      deletes: snapshot ? [] : levels.filter((l) => l.size === '0'),
      ...interactive,
      ...api,
      ...present({ relative_spread: relativeSpread }),
    },
  };
}

function marketSummary(r: Reader): SbeMessage {
  const createdAt = r.ms();
  r.i64(); // seq, always 0
  const markPrice = r.decimal();
  const underlyingPrice = r.decimal();
  const lastTradedPrice = r.decimal();
  const volume24h = r.decimal();
  const openInterest = r.decimal();
  const roundedFundingRate = r.decimal();
  const bid = r.decimal();
  const ask = r.decimal();
  const totalVolume = r.decimal();
  const priceChangeRate24h = r.decimal();
  const ivs = {
    mark_iv: r.decimal(),
    bid_iv: r.decimal(),
    ask_iv: r.decimal(),
    last_iv: r.decimal(),
  };
  const greeks = present({
    delta: r.decimal(),
    gamma: r.decimal(),
    vega: r.decimal(),
    theta: r.decimal(),
    rho: r.decimal(),
    volga: r.decimal(),
    vanna: r.decimal(),
  });
  const futureFundingRate = r.decimal();
  const externalFairPrice = r.decimal();
  const bidSize = r.decimal();
  const askSize = r.decimal();
  const forwardRate = r.addedDecimal();
  const riskFreeRate = r.addedDecimal();
  const fundingRate = r.addedDecimal(12);
  const settlementTwapEstimate = r.addedDecimal();
  r.endBlock();
  const market = r.text();
  return {
    base: 'markets_summary',
    market,
    data: {
      symbol: market,
      mark_price: markPrice,
      last_traded_price: lastTradedPrice,
      bid,
      bid_size: bidSize,
      ask,
      ask_size: askSize,
      volume_24h: volume24h,
      total_volume: totalVolume,
      created_at: createdAt,
      underlying_price: underlyingPrice,
      open_interest: openInterest,
      funding_rate: fundingRate === '' ? roundedFundingRate : fundingRate,
      price_change_rate_24h: priceChangeRate24h,
      ...present({
        ...ivs,
        future_funding_rate: futureFundingRate,
        external_fair_price: externalFairPrice,
        forward_rate: forwardRate,
        risk_free_rate: riskFreeRate,
        settlement_twap_estimate: settlementTwapEstimate,
      }),
      ...(Object.keys(greeks).length > 0 ? { greeks } : {}),
    },
  };
}

function fundingData(r: Reader): SbeMessage {
  r.i64(); // ts, the same as created_at
  r.i64(); // seq, always 0
  const fundingRate = r.decimal();
  const fundingIndex = r.decimal();
  const createdAt = r.ms();
  const fundingPremium = r.decimal();
  const fundingRate8h = r.decimal();
  const fundingPeriodHours = r.i16();
  const impactPremiumRate = r.addedDecimal();
  r.endBlock();
  const market = r.text();
  return {
    base: 'funding_data',
    market,
    data: {
      market,
      funding_index: fundingIndex,
      funding_premium: fundingPremium,
      funding_rate: fundingRate,
      funding_rate_8h: fundingRate8h,
      funding_period_hours: fundingPeriodHours,
      created_at: createdAt,
      ...present({ impact_premium_rate: impactPremiumRate }),
    },
  };
}

function fundingRateComparison(r: Reader): SbeMessage {
  r.i64(); // ts, the same as last_updated_at
  const lastUpdatedAt = r.ms();
  const hourlyFundingRate = r.decimal(12);
  const assetKind = r.oneOf(ASSET_KIND);
  const source = r.oneOf(FUNDING_SOURCE);
  r.endBlock();
  const market = r.text();
  return {
    base: 'funding_rate_comparison',
    market,
    data: {
      asset_kind: `ASSET_KIND_${assetKind}`,
      symbol: market,
      source: `SOURCE_${source}`,
      last_updated_at: lastUpdatedAt,
      hourly_funding_rate: hourlyFundingRate,
    },
  };
}

function order(r: Reader): SbeMessage {
  r.i64(); // ts, the same as last_updated_at
  const seqNo = Number(r.i64());
  const status = r.oneOf(ORDER_STATUS);
  const side = r.oneOf(SIDE);
  const type = r.oneOf(ORDER_TYPE);
  const instruction = r.oneOf(INSTRUCTION);
  const price = r.decimal();
  const triggerPrice = r.decimal();
  const size = r.decimal();
  const remainingSize = r.decimal();
  const avgFillPrice = r.decimal();
  const createdAt = r.ms();
  const lastUpdatedAt = r.ms();
  const account = r.address();
  const receivedAt = r.ms();
  const publishedAt = r.ms();
  const stp = r.oneOf(STP);
  const flags = r.flags(ORDER_FLAGS);
  const request = r.has(2)
    ? {
        status: r.oneOf(REQUEST_STATUS),
        request_type: r.oneOf(REQUEST_TYPE),
      }
    : undefined;
  r.endBlock();
  const id = r.text();
  const clientId = r.text();
  const market = r.text();
  const cancelReason = r.text();
  const requestId = r.text();
  const requestMessage = r.text();
  return {
    base: 'orders',
    market,
    data: {
      id,
      account,
      market,
      side,
      type,
      size,
      remaining_size: remainingSize,
      price,
      status,
      created_at: createdAt,
      last_updated_at: lastUpdatedAt,
      cancel_reason: cancelReason,
      client_id: clientId,
      seq_no: seqNo,
      instruction,
      avg_fill_price: avgFillPrice,
      stp,
      received_at: receivedAt,
      published_at: publishedAt,
      flags,
      trigger_price: triggerPrice,
      // Absent only when both are UNSPECIFIED: the server sets them apart.
      ...(request != null &&
      (request.status !== 'UNSPECIFIED' ||
        request.request_type !== 'UNSPECIFIED')
        ? {
            request_info: {
              id: requestId,
              message: requestMessage,
              ...request,
            },
          }
        : {}),
    },
  };
}

function fill(r: Reader): SbeMessage {
  r.i64(); // ts, the same as created_at
  r.i64(); // seq, the same as orderbook_seq_no
  const fillType = r.oneOf(FILL_TYPE);
  const side = r.oneOf(SIDE);
  const liquidity = r.oneOf(LIQUIDITY);
  const price = r.decimal();
  const size = r.decimal();
  const fee = r.decimal();
  const realizedPnl = r.decimal();
  const createdAt = r.ms();
  const account = r.address();
  const underlyingPrice = r.decimal();
  const realizedFunding = r.decimal();
  const flags = r.has(1) ? r.flags(FILL_FLAGS) : [];
  const orderbookSeqNo = r.has(8) ? Number(r.u64()) : 0;
  r.endBlock();
  const id = r.text();
  const orderId = r.text();
  const clientId = r.text();
  r.text(); // trade id, always empty
  const market = r.text();
  const feeCurrency = r.text();
  return {
    base: 'fills',
    market,
    data: {
      id,
      side,
      liquidity,
      market,
      order_id: orderId,
      price,
      size,
      fee,
      fee_currency: feeCurrency,
      created_at: createdAt,
      client_id: clientId,
      fill_type: fillType,
      realized_pnl: realizedPnl,
      realized_funding: realizedFunding,
      account,
      underlying_price: underlyingPrice,
      flags,
      ...(orderbookSeqNo !== 0 ? { orderbook_seq_no: orderbookSeqNo } : {}),
    },
  };
}

function position(r: Reader): SbeMessage {
  r.i64(); // ts, the same as last_updated_at
  const seqNo = Number(r.i64());
  const side = r.oneOf(POSITION_SIDE);
  const size = r.decimal();
  const averageEntryPrice = r.decimal();
  const unrealizedPnl = r.decimal();
  const realizedPnl = r.decimal();
  r.i64(); // mark price, always empty
  const liquidationPrice = r.decimal();
  const leverage = r.decimal();
  const lastUpdatedAt = r.ms();
  const account = r.address();
  const averageEntryPriceUsd = r.decimal();
  const cost = r.decimal();
  const costUsd = r.decimal();
  const cachedFundingIndex = r.decimal();
  const unrealizedFundingPnl = r.decimal();
  const status = r.oneOf(POSITION_STATUS);
  r.endBlock();
  const market = r.text();
  const lastFillId = r.text();
  return {
    base: 'positions',
    market,
    data: {
      account,
      market,
      status,
      side,
      // The message has the size without its sign; the JSON feed signs it.
      size: side === 'SHORT' && size !== '0' ? `-${size}` : size,
      average_entry_price: averageEntryPrice,
      average_entry_price_usd: averageEntryPriceUsd,
      unrealized_pnl: unrealizedPnl,
      unrealized_funding_pnl: unrealizedFundingPnl,
      cost,
      cost_usd: costUsd,
      cached_funding_index: cachedFundingIndex,
      last_updated_at: lastUpdatedAt,
      last_fill_id: lastFillId,
      seq_no: seqNo,
      liquidation_price: liquidationPrice,
      leverage,
      realized_positional_pnl: realizedPnl,
    },
  };
}

function account(r: Reader): SbeMessage {
  r.i64(); // ts, the same as updated_at
  const seqNo = Number(r.i64());
  const totalCollateral = r.decimal();
  const freeCollateral = r.decimal();
  const initialMargin = r.decimal();
  const maintenanceMargin = r.decimal();
  const accountValue = r.decimal();
  r.i64(); // unrealized PnL, always empty
  const updatedAt = r.ms();
  const address = r.address();
  const marginCushion = r.decimal();
  const status = r.oneOf(ACCOUNT_STATUS);
  const lastSeenNotification = r.has(8) ? r.ms() : 0;
  r.endBlock();
  const settlementAsset = r.text();
  return {
    base: 'account',
    market: undefined,
    data: {
      account: address,
      initial_margin_requirement: initialMargin,
      maintenance_margin_requirement: maintenanceMargin,
      account_value: accountValue,
      total_collateral: totalCollateral,
      free_collateral: freeCollateral,
      margin_cushion: marginCushion,
      settlement_asset: settlementAsset,
      updated_at: updatedAt,
      status,
      seq_no: seqNo,
      last_seen_notification: lastSeenNotification,
    },
  };
}

const MESSAGES: Readonly<
  Record<number, ((r: Reader) => SbeMessage) | undefined>
> = {
  1: trade,
  2: bbo,
  3: book,
  4: marketSummary,
  5: fundingData,
  6: fundingRateComparison,
  20: order,
  21: fill,
  22: position,
  23: account,
};
/** Heartbeat and subscribed: nothing to hand to a subscriber. */
const CONTROL_MESSAGES = new Set([40, 41]);

/** Channels whose messages are binary, so carry no channel name. */
const BINARY_BASES = new Set([
  'trades',
  'bbo',
  'order_book',
  'markets_summary',
  'funding_data',
  'funding_rate_comparison',
  'orders',
  'fills',
  'positions',
  'account',
]);

/** Whether `bytes` is a binary message rather than text sent as bytes. */
export function isSbeFrame(bytes: Uint8Array): boolean {
  // The schema id. A zero byte never occurs in JSON text.
  return (
    bytes.byteLength >= HEADER_LENGTH &&
    (bytes[4] ?? 0) + (bytes[5] ?? 0) * 256 === SCHEMA_ID
  );
}

/**
 * Reads one message; `undefined` for a control message.
 *
 * @throws SbeDecodeError if it is malformed or of a type not known here.
 */
export function decodeSbe(bytes: Uint8Array): SbeMessage | undefined {
  if (!isSbeFrame(bytes)) {
    throw new SbeDecodeError('not a Paradex binary message');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const blockLength = view.getUint16(0, true);
  const templateId = view.getUint16(2, true);
  if (CONTROL_MESSAGES.has(templateId)) return undefined;
  const read = MESSAGES[templateId];
  if (read == null) {
    throw new SbeDecodeError(`unknown message type ${templateId}`);
  }
  return read(new Reader(bytes, blockLength));
}

/** The market a channel of binary messages covers; `undefined` for all. */
function channelMarket(channel: string): string | undefined {
  const name = channel.split('.')[1]?.split('@')[0];
  return name == null || name === 'ALL' ? undefined : name;
}

function channelBase(channel: string): string {
  return channel.split('.')[0]?.split('@')[0] ?? channel;
}

/**
 * Account channels that take a market. The SDK subscribes to their `.ALL`
 * channel once and filters by market itself, so `orders.ALL` and
 * `orders.BTC-USD-PERP` can be open together.
 */
const SHARED_BASES = new Set(['orders', 'fills']);

/** The channel the server is asked for to serve `channel`. */
export function subscriptionChannel(channel: string): string {
  const base = channelBase(channel);
  return SHARED_BASES.has(base) ? `${base}.ALL` : channel;
}

/**
 * Whether a text message the server sent on `sent` is one that `channel`
 * delivers: the same channel, or the shared `.ALL` channel serving it with
 * a matching market.
 */
export function channelDeliversText(
  channel: string,
  sent: string,
  data: unknown,
): boolean {
  if (channel === sent) return true;
  if (subscriptionChannel(channel) !== sent) return false;
  const market = channelMarket(channel);
  return (
    market == null ||
    (data as { market?: unknown } | null | undefined)?.market === market
  );
}

/** Whether `message` is one that `channel` delivers. */
export function channelDelivers(channel: string, message: SbeMessage): boolean {
  if (channelBase(channel) !== message.base) return false;
  const market = channelMarket(channel);
  return market == null || message.market == null || market === message.market;
}

/**
 * Whether the messages of two channels can't be told apart on one
 * connection: binary ones that share a market.
 */
export function channelsOverlap(a: string, b: string): boolean {
  const base = channelBase(a);
  if (a === b || base !== channelBase(b) || !BINARY_BASES.has(base)) {
    return false;
  }
  const [marketA, marketB] = [channelMarket(a), channelMarket(b)];
  return marketA == null || marketB == null || marketA === marketB;
}
