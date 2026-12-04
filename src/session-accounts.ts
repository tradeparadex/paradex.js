import BigNumber from 'bignumber.js';

import {
  binaryFrame,
  channelDelivers,
  channelDeliversText,
  channelsOverlap,
  decodeSbe,
  isSbeFrame,
  subscriptionChannel,
  withSbeParams,
  type SbeMessage,
} from './sbe.js';
import {
  buildAuthTypedData,
  buildOrderTypedData,
  jwtExpiry,
  SESSION_AUTH_MAX_TTL,
  sessionAuthPath,
  type SessionOrder,
} from './session-auth.js';
import { SESSIONS_PATH, type Session } from './session-connector.js';
import {
  defaultApiUrl,
  defaultWebSocketFactory,
  defaultWsUrl,
  fetchTransport,
  SessionApiError,
  type HttpRequest,
  type HttpTransport,
  type WebSocketFactory,
  type WebSocketLike,
} from './session-transport.js';
import {
  assertGrantActive,
  canonicalFelt,
  grantAccounts,
  nowSeconds,
  SessionGrantError,
  type SessionEnvironment,
} from './session-typed-data.js';

/** setTimeout's delay is a signed 32-bit millisecond count. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const WS_OPEN = 1;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
/** `/auth` is rate-limited per IP; `start()` mints this many at a time. */
const START_CONCURRENCY = 10;

export type GrantState = 'active' | 'revoked' | 'expired';

export interface GrantStatus {
  readonly grant_id: string;
  readonly state: GrantState;
  readonly expires_at?: number;
  readonly revoked_at?: number | null;
  readonly accounts?: readonly string[];
  readonly scopes?: readonly string[];
  readonly label?: string;
}

export interface SessionAccountsParams {
  readonly session: Pick<Session, 'grant' | 'key' | 'grantId'>;
  /**
   * Optional: the grant carries its environment and chain. When given, a
   * grant for anything else is refused.
   */
  readonly environment?: SessionEnvironment;
  readonly paradexChain?: string;
  readonly transport?: HttpTransport;
  readonly apiUrl?: string;
  readonly wsUrl?: string;
  readonly webSocketFactory?: WebSocketFactory;
  /** Refresh a JWT this many seconds before it expires. Defaults to 60. */
  readonly refreshMarginSeconds?: number;
  /** Websocket RPC timeout. Defaults to 10 s. */
  readonly rpcTimeoutMs?: number;
  /** Seconds since the epoch. */
  readonly now?: () => number;
  /**
   * Called once when the grant is revoked or expires. The key record stays
   * in storage until `connector.forget(session)` deletes it; do that here, or
   * `restore()` keeps returning the ended session until it expires.
   */
  readonly onDropped?: (reason: SessionGrantError) => void;
  /**
   * Called when a websocket message can't be read, once for each kind on a
   * connection. Defaults to `console.error`.
   */
  readonly onMessageError?: (error: Error) => void;
}

export interface SessionRequest {
  readonly method: HttpRequest['method'];
  /** Path below the API root, e.g. `/v1/orders`. */
  readonly path: string;
  readonly body?: unknown;
}

export interface RevokeOptions {
  /**
   * Also cancel the session's resting orders, TWAPs and untriggered stops on
   * every account. Defaults to `true`.
   */
  readonly cancelOrders?: boolean;
}

export type SubscriptionHandler = (data: unknown) => void;

/**
 * A grant's state from `GET /v2/sessions/{grant_id}/status`, which needs no
 * token, so it still answers once the session's tokens are refused. A 404
 * with `NOT_FOUND` means the grant is gone (`revoked`); `undefined` means
 * the state could not be read (an unrouted 404, a 5xx, no network).
 */
export async function fetchGrantState(
  transport: HttpTransport,
  apiUrl: string,
  grantId: string,
): Promise<GrantState | undefined> {
  let response;
  try {
    response = await transport({
      method: 'GET',
      url: `${apiUrl}${SESSIONS_PATH}/${encodeURIComponent(grantId)}/status`,
      headers: {},
    });
  } catch {
    return undefined;
  }
  let state: unknown;
  if (response.status === 404) {
    const error = (response.body as { error?: unknown } | null)?.error;
    if (error === 'NOT_FOUND') state = 'revoked';
  } else if (response.status >= 200 && response.status < 300) {
    state = (response.body as Partial<GrantStatus> | null)?.state;
  }
  return state === 'active' || state === 'revoked' || state === 'expired'
    ? state
    : undefined;
}

interface CachedToken {
  readonly token: string;
  readonly mintedAt: number;
  readonly expiresAt: number;
}

type Timer = ReturnType<typeof setTimeout>;

function hasOnBehalfOf(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOnBehalfOf);
  if (value != null && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, v]) =>
        key.toLowerCase().startsWith('on_behalf_of') || hasOnBehalfOf(v),
    );
  }
  return false;
}

function pathMentionsOnBehalfOf(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return true;
  }
  return decoded.toLowerCase().includes('on_behalf_of');
}

/** Codes the server gives `/auth` for a session that no longer exists. */
const SESSION_GONE_CODES: readonly string[] = [
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
];

/**
 * `/auth` refusals that mean "this session key was not accepted". They
 * trigger a status check; only the grant's status ever drops a session.
 */
/**
 * The server no longer has the grant, as opposed to a 404 for an unrouted
 * path, whose body names no `NOT_FOUND` error.
 */
function isGrantNotFound(error: unknown): boolean {
  return (
    error instanceof SessionApiError &&
    error.status === 404 &&
    error.code === 'NOT_FOUND'
  );
}

function isAuthRefusal(error: SessionApiError): boolean {
  return (
    error.status === 401 ||
    error.status === 403 ||
    (error.code != null && SESSION_GONE_CODES.includes(error.code))
  );
}

/**
 * Trades every account a grant lists with one session key: a JWT per account
 * (`POST /v1/auth/{session_public_key}` with `PARADEX-STARKNET-ACCOUNT`,
 * signed by the session key), one
 * websocket per account, and requests routed by account. Sessions never use
 * `on_behalf_of`; each account authenticates as itself.
 *
 * When the grant expires or is revoked, every account is dropped: tokens are
 * discarded, sockets closed, and later calls throw. Whenever the server
 * refuses a session token or the session key, the grant's state is re-checked
 * with `GET /v2/sessions/{grant_id}/status`; any other answer is transient.
 *
 * @experimental
 */
export class SessionAccounts {
  readonly accounts: readonly string[];
  private readonly params: SessionAccountsParams;
  private readonly transport: HttpTransport;
  private readonly apiUrl: string;
  private readonly wsUrl: string;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly refreshMargin: number;
  private readonly now: () => number;
  private readonly tokens = new Map<string, CachedToken>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly refreshTimers = new Map<string, Timer>();
  private readonly sockets = new Map<string, AccountSocket>();
  private statusCheck: Promise<GrantState | undefined> | undefined;
  private expiryTimer: Timer | undefined;
  private dropped: SessionGrantError | undefined;
  private closed = false;

  constructor(params: SessionAccountsParams) {
    const { grant, key } = params.session;
    if (
      (params.environment != null &&
        grant.environment !== params.environment) ||
      (params.paradexChain != null &&
        grant.paradexChain !== params.paradexChain)
    ) {
      throw new SessionGrantError(
        'ENVIRONMENT_MISMATCH',
        `grant is for ${grant.environment}/${grant.paradexChain}, not ${params.environment ?? grant.environment}/${params.paradexChain ?? grant.paradexChain}`,
      );
    }
    if (grant.sessionKey !== key.publicKey) {
      throw new SessionGrantError(
        'INVALID_FIELD',
        'sessionKey: the grant names a different session key',
      );
    }
    this.params = params;
    this.now = params.now ?? nowSeconds;
    assertGrantActive(grant, this.now());
    this.accounts = grantAccounts(grant);
    this.transport = params.transport ?? fetchTransport;
    this.apiUrl = params.apiUrl ?? defaultApiUrl(grant.environment);
    this.wsUrl = withSbeParams(params.wsUrl ?? defaultWsUrl(grant.environment));
    this.webSocketFactory = params.webSocketFactory ?? defaultWebSocketFactory;
    this.refreshMargin = params.refreshMarginSeconds ?? 60;
    this.scheduleExpiry();
  }

  /** Why the accounts were dropped, if they were. */
  get dropReason(): SessionGrantError | undefined {
    return this.dropped;
  }

  /**
   * Mints a JWT for every listed account, at most 10 at a time to stay
   * inside the server's per-IP `/auth` rate limit.
   */
  async start(): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < this.accounts.length) {
        const account = this.accounts[next++];
        if (account != null) await this.getJwt(account);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(START_CONCURRENCY, this.accounts.length) },
        worker,
      ),
    );
  }

  /** A valid JWT for `account`, minted or refreshed as needed. */
  async getJwt(account: string): Promise<string> {
    const id = this.resolveAccount(account);
    const cached = this.tokens.get(id);
    if (cached != null && !this.needsRefresh(cached)) return cached.token;
    return await this.mint(id);
  }

  /** Authenticated REST call as `account`. */
  async request(account: string, req: SessionRequest): Promise<unknown> {
    // The path is appended to the API root; anything but an absolute path
    // could point the bearer token at another host.
    if (!/^\/[A-Za-z0-9]/.test(req.path) || req.path.includes('//')) {
      throw new Error('request path must be an absolute API path like /v1/x');
    }
    if (hasOnBehalfOf(req.body) || pathMentionsOnBehalfOf(req.path)) {
      throw new Error('Sessions never use on_behalf_of; route by account');
    }
    const id = this.resolveAccount(account);
    const token = await this.getJwt(id);
    let result = await this.send(req, token);
    // Only a 401 means the token was refused; a 403 is about the request.
    if (result instanceof SessionApiError && result.status === 401) {
      await this.confirmActive();
      // The token may have expired in flight: mint once and retry. Another
      // request may already have replaced it; keep that one.
      if (this.tokens.get(id)?.token === token) this.tokens.delete(id);
      result = await this.send(req, await this.getJwt(id));
      if (result instanceof SessionApiError && result.status === 401) {
        await this.confirmActive();
      }
    }
    if (result instanceof SessionApiError) throw result;
    return result;
  }

  /** Signs `order` with the session key for `account` and submits it. */
  async placeOrder(account: string, order: SessionOrder): Promise<unknown> {
    const id = this.resolveAccount(account);
    const timestamp = Date.now();
    const typedData = buildOrderTypedData(
      this.params.session.grant.paradexChain,
      order,
      timestamp,
    );
    const signature = await this.params.session.key.signTypedData(
      typedData,
      id,
    );
    return await this.request(id, {
      method: 'POST',
      path: '/v1/orders',
      body: {
        market: order.market,
        side: order.side,
        type: order.type,
        size: order.size,
        // A market order signs price 0, and the server refuses one that
        // sends a price.
        ...(order.type === 'MARKET' ? {} : { price: order.price }),
        instruction: order.instruction ?? 'GTC',
        signature: JSON.stringify(signature),
        signature_timestamp: timestamp,
        ...(order.clientId != null ? { client_id: order.clientId } : {}),
        ...(order.reduceOnly === true ? { flags: ['REDUCE_ONLY'] } : {}),
        ...(order.builder != null
          ? {
              builder: order.builder,
              // Canonical spelling ("0.000500000" -> "0.0005"): the server
              // refuses more than 8 decimal places, and the signature covers
              // the scaled value, so either spelling signs the same.
              builder_fee_rate: new BigNumber(
                order.builderFeeRate ?? '',
              ).toFixed(),
            }
          : {}),
      },
    });
  }

  async cancelOrder(account: string, orderId: string): Promise<unknown> {
    return await this.request(account, {
      method: 'DELETE',
      path: `/v1/orders/${encodeURIComponent(orderId)}`,
    });
  }

  /** The grant's details (`GET /v2/sessions/{grant_id}`). */
  async status(): Promise<GrantStatus> {
    return (await this.request(this.accounts[0] ?? '', {
      method: 'GET',
      path: this.grantPath(),
    })) as GrantStatus;
  }

  /**
   * Revokes the grant on the server (every account under it) and drops
   * every account locally.
   *
   * With `cancelOrders` (the default) the server also cancels the session's
   * resting orders, TWAPs and untriggered stops on every account. Once the
   * grant is revoked this key can no longer cancel anything, so a bot or
   * builder session cancels by default. The Paradex app's own sign-out does
   * the opposite, because orders placed through it are the owner's own
   * trading.
   *
   * With `cancelOrders: false`, a grant without a builder signs out: its
   * resting orders, TWAPs and stops keep working. A builder grant still has
   * its TWAPs and untriggered stops cancelled, and keeps only its resting
   * orders.
   *
   * A 404 `NOT_FOUND` means the server no longer has the grant, so it counts
   * as revoked and drops the session too. Any other refusal (a 403, a 404
   * for an unrouted path, a 5xx) throws and leaves the session live, so the
   * call can be retried.
   */
  async revoke({ cancelOrders = true }: RevokeOptions = {}): Promise<void> {
    const query = cancelOrders ? '?cancel_orders=true' : '';
    try {
      await this.request(this.accounts[0] ?? '', {
        method: 'DELETE',
        path: `${this.grantPath()}${query}`,
      });
    } catch (error) {
      if (!isGrantNotFound(error)) throw error;
    }
    this.drop(new SessionGrantError('GRANT_REVOKED', 'session revoked'));
  }

  /**
   * Subscribes to a channel on `account`'s socket, opening and authenticating
   * it if needed. Returns an unsubscribe function; the socket closes once its
   * last subscription is gone.
   *
   * Handlers get the objects the JSON feed sends. Some fields are not in the
   * binary messages the server sends, such as a fill's builder fee: read
   * those from the REST API. `orders.*` and `fills.*` channels share one
   * `.ALL` subscription, so `orders.ALL` and `orders.BTC-USD-PERP` can be
   * open together. Two market channels of one kind that share a market,
   * such as `trades.ALL` and `trades.BTC-USD-PERP`, can't.
   */
  async subscribe(
    account: string,
    channel: string,
    handler: SubscriptionHandler,
  ): Promise<() => void> {
    const id = this.resolveAccount(account);
    let socket = this.sockets.get(id);
    if (socket == null) {
      socket = new AccountSocket(this, id, this.params.rpcTimeoutMs);
      this.sockets.set(id, socket);
    }
    return await socket.subscribe(channel, handler);
  }

  /** Closes sockets and timers. The session itself stays valid. */
  close(): void {
    this.closed = true;
    this.teardown();
  }

  /** @internal */
  createWebSocket(): WebSocketLike {
    const ws = this.webSocketFactory(this.wsUrl);
    ws.binaryType = 'arraybuffer';
    return ws;
  }

  /** @internal A websocket message that could not be read. */
  messageError(error: Error): void {
    if (this.params.onMessageError != null) this.params.onMessageError(error);
    else console.error(`Paradex websocket: ${error.message}`);
  }

  /** @internal */
  get isLive(): boolean {
    return !this.closed && this.dropped == null;
  }

  /** @internal Drops every account. Idempotent. */
  drop(reason: SessionGrantError): void {
    if (this.dropped != null) return;
    this.dropped = reason;
    this.teardown();
    this.params.onDropped?.(reason);
  }

  /** @internal The cached JWT for `account`, if any. */
  cachedToken(account: string): string | undefined {
    return this.tokens.get(account)?.token;
  }

  /** @internal The socket for `account` has no subscriptions left. */
  socketIdle(account: string, socket: AccountSocket): void {
    if (this.sockets.get(account) !== socket) return;
    this.sockets.delete(account);
    this.clearRefresh(account);
    socket.close();
  }

  /**
   * @internal Called when the server refused a session token or the session
   * key. Asks the server whether the grant is still active; drops every
   * account and throws if it is not.
   */
  async confirmActive(): Promise<void> {
    this.statusCheck ??= this.checkGrantState().finally(() => {
      this.statusCheck = undefined;
    });
    await this.statusCheck;
    if (this.dropped != null) throw this.dropped;
  }

  /**
   * `GET /v2/sessions/{grant_id}/status` needs no token, so it still answers
   * once the session's tokens are refused. A 404 with `NOT_FOUND` means the
   * grant is gone; any other 404 (e.g. an unrouted path) is transient.
   */
  private async checkGrantState(): Promise<GrantState | undefined> {
    const state = await fetchGrantState(
      this.transport,
      this.apiUrl,
      this.params.session.grantId,
    );
    if (state === 'revoked') {
      this.drop(new SessionGrantError('GRANT_REVOKED', 'session revoked'));
    } else if (state === 'expired') {
      this.drop(new SessionGrantError('GRANT_EXPIRED', 'session expired'));
    }
    // Anything else is transient: callers fail this attempt, and sockets
    // retry with backoff.
    return state;
  }

  private grantPath(): string {
    return `${SESSIONS_PATH}/${encodeURIComponent(this.params.session.grantId)}`;
  }

  private async send(
    req: SessionRequest,
    token: string,
  ): Promise<SessionApiError | unknown> {
    const response = await this.transport({
      method: req.method,
      url: `${this.apiUrl}${req.path}`,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(req.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
    });
    if (response.status >= 200 && response.status < 300) return response.body;
    return new SessionApiError(response.status, response.body);
  }

  private teardown(): void {
    this.tokens.clear();
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    this.refreshTimers.clear();
    if (this.expiryTimer != null) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    for (const socket of this.sockets.values()) socket.close();
    this.sockets.clear();
  }

  private assertLive(): void {
    if (this.dropped != null) throw this.dropped;
    if (this.closed) throw new Error('SessionAccounts is closed');
    try {
      assertGrantActive(this.params.session.grant, this.now());
    } catch (error) {
      // Only expiry ends the session; a skewed local clock does not.
      if (
        error instanceof SessionGrantError &&
        error.code === 'GRANT_EXPIRED'
      ) {
        this.drop(error);
        throw error;
      }
    }
  }

  private resolveAccount(account: string): string {
    this.assertLive();
    let id: string;
    try {
      id = canonicalFelt(account);
    } catch {
      id = account;
    }
    if (!this.accounts.includes(id)) {
      throw new SessionGrantError(
        'ACCOUNT_NOT_IN_GRANT',
        `${account} is not listed in the grant`,
      );
    }
    return id;
  }

  /**
   * A token needs refreshing within the margin before it expires. Tokens cut
   * short by the grant's own expiry are kept to the end: re-minting cannot
   * extend them, and the expiry timer drops everything at that point.
   */
  private needsRefresh(token: CachedToken): boolean {
    const now = this.now();
    if (token.expiresAt >= this.params.session.grant.expiresAt) {
      return now >= token.expiresAt;
    }
    const margin = Math.min(
      this.refreshMargin,
      Math.floor((token.expiresAt - token.mintedAt) / 2),
    );
    return now >= token.expiresAt - margin;
  }

  private async mint(account: string): Promise<string> {
    const pending = this.inflight.get(account);
    if (pending != null) return await pending;
    const promise = this.doMint(account).finally(() => {
      this.inflight.delete(account);
    });
    this.inflight.set(account, promise);
    return await promise;
  }

  private async doMint(account: string): Promise<string> {
    const { grant, key } = this.params.session;
    const now = this.now();
    const expiration = Math.min(now + SESSION_AUTH_MAX_TTL, grant.expiresAt);
    const typedData = buildAuthTypedData(
      this.params.session.grant.paradexChain,
      now,
      expiration,
    );
    const signature = await key.signTypedData(typedData, account);
    // No `token_usage` parameter: the server derives it from the grant. The
    // key goes in the path, or the server checks the account's main key.
    const response = await this.transport({
      method: 'POST',
      url: `${this.apiUrl}${sessionAuthPath(key.publicKey)}`,
      headers: {
        'PARADEX-STARKNET-ACCOUNT': account,
        'PARADEX-STARKNET-SIGNATURE': JSON.stringify(signature),
        'PARADEX-TIMESTAMP': String(now),
        'PARADEX-SIGNATURE-EXPIRATION': String(expiration),
      },
    });
    if (response.status < 200 || response.status >= 300) {
      const error = new SessionApiError(response.status, response.body);
      if (isAuthRefusal(error)) await this.confirmActive();
      throw error;
    }
    const token = (response.body as { jwt_token?: unknown } | null)?.jwt_token;
    if (typeof token !== 'string' || token === '') {
      throw new SessionApiError(response.status, {
        error: 'INVALID_RESPONSE',
        message: '/auth returned no jwt_token',
      });
    }
    // The grant may have been dropped while /auth was in flight.
    this.assertLive();
    const expiresAt = Math.min(jwtExpiry(token) ?? expiration, expiration);
    const cached = { token, mintedAt: now, expiresAt };
    this.tokens.set(account, cached);
    const socket = this.sockets.get(account);
    if (socket != null) {
      this.scheduleRefresh(account);
      // A REST call may have minted this token; move the socket onto it.
      void socket.reauthenticate(token);
    }
    return token;
  }

  private clearRefresh(account: string): void {
    const existing = this.refreshTimers.get(account);
    if (existing != null) clearTimeout(existing);
    this.refreshTimers.delete(account);
  }

  /** @internal Keeps an account's socket authenticated across JWT expiry. */
  scheduleRefresh(account: string): void {
    this.clearRefresh(account);
    const token = this.tokens.get(account);
    // A token that runs to the grant's expiry is never refreshed.
    if (
      token == null ||
      token.expiresAt >= this.params.session.grant.expiresAt
    ) {
      return;
    }
    const margin = Math.min(
      this.refreshMargin,
      Math.floor((token.expiresAt - token.mintedAt) / 2),
    );
    const delayMs = Math.max(
      1000,
      (token.expiresAt - margin - this.now()) * 1000,
    );
    this.refreshTimers.set(
      account,
      setTimeout(
        () => {
          this.refreshTimers.delete(account);
          if (!this.isLive) return;
          this.tokens.delete(account);
          void this.getJwt(account)
            .then(async (fresh) => {
              await this.sockets.get(account)?.reauthenticate(fresh);
            })
            .catch(() => {
              // Restart the socket; its reconnect path retries /auth with
              // backoff. Drops have already torn everything down.
              this.sockets.get(account)?.restart();
            });
        },
        Math.min(delayMs, MAX_TIMER_DELAY_MS),
      ),
    );
  }

  private scheduleExpiry(): void {
    const remainingMs =
      (this.params.session.grant.expiresAt - this.now()) * 1000;
    this.expiryTimer = setTimeout(
      () => {
        this.expiryTimer = undefined;
        if (!this.isLive) return;
        if (this.now() >= this.params.session.grant.expiresAt) {
          this.drop(
            new SessionGrantError('GRANT_EXPIRED', 'session grant expired'),
          );
        } else {
          this.scheduleExpiry();
        }
      },
      Math.max(0, Math.min(remainingMs, MAX_TIMER_DELAY_MS)),
    );
  }
}

interface PendingCall {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: Timer;
}

interface RpcMessage {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly params?: { readonly channel?: unknown; readonly data?: unknown };
}

/** Whether one server channel's messages could pass for the other's. */
function conflicts(a: string, b: string): boolean {
  return a === b || channelsOverlap(a, b);
}

/** One authenticated websocket for one account. */
class AccountSocket {
  private ws: WebSocketLike | undefined;
  private ready: Promise<void> | undefined;
  private readonly handlers = new Map<string, Set<SubscriptionHandler>>();
  /**
   * Server subscriptions (see `subscriptionChannel`) sent on the current
   * connection, settled or pending.
   */
  private readonly subscribed = new Map<string, Promise<void>>();
  /** Unsubscribed server channels whose messages may still be on the way. */
  private readonly closing = new Map<string, Promise<void>>();
  private readonly pending = new Map<number, PendingCall>();
  private readonly reported = new Set<string>();
  private nextId = 1;
  private reconnectAttempts = 0;
  private reconnectTimer: Timer | undefined;
  private closed = false;
  /** The token this connection last authenticated with. */
  private authedToken: string | undefined;

  constructor(
    private readonly owner: SessionAccounts,
    private readonly account: string,
    private readonly rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ) {}

  async subscribe(
    channel: string,
    handler: SubscriptionHandler,
  ): Promise<() => void> {
    const wire = subscriptionChannel(channel);
    let set = this.handlers.get(channel);
    if (set == null) {
      // Binary messages don't name their channel, and the server sends one
      // per subscription.
      const other = [...this.handlers.keys()].find((c) =>
        channelsOverlap(subscriptionChannel(c), wire),
      );
      if (other != null) {
        throw new Error(
          `Cannot subscribe to ${channel} together with ${other}: their messages can't be told apart. Unsubscribe from ${other} first.`,
        );
      }
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    try {
      await this.connect();
      await Promise.all(
        [...this.closing]
          .filter(([other]) => conflicts(other, wire))
          .map(async ([, done]) => {
            await done;
          }),
      );
      // The socket may have dropped while waiting.
      await this.connect();
      await this.ensureSubscribed(wire);
    } catch (error) {
      this.removeHandler(channel, handler, false);
      throw error;
    }
    return () => {
      this.removeHandler(channel, handler, true);
    };
  }

  async reauthenticate(token: string): Promise<void> {
    // Not authenticated yet (open() will use the newest token), or already
    // on this token.
    if (this.ws?.readyState !== WS_OPEN || this.authedToken == null) return;
    if (this.authedToken === token) return;
    this.authedToken = token;
    try {
      await this.call('auth', { bearer: token });
    } catch {
      void this.owner.confirmActive().catch(() => {});
      this.restart();
    }
  }

  /** Drops the connection; the reconnect path takes over. */
  restart(): void {
    this.ws?.close();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer != null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.rejectPending(new Error('socket closed'));
    const ws = this.ws;
    this.ws = undefined;
    this.ready = undefined;
    ws?.close(1000, 'closed');
  }

  private removeHandler(
    channel: string,
    handler: SubscriptionHandler,
    unsubscribe: boolean,
  ): void {
    const current = this.handlers.get(channel);
    if (current?.delete(handler) !== true || current.size > 0) return;
    this.handlers.delete(channel);
    const wire = subscriptionChannel(channel);
    // Another channel may still need the server subscription.
    if (this.wires().has(wire)) return;
    const wasSubscribed = this.subscribed.delete(wire);
    if (this.handlers.size === 0) {
      this.owner.socketIdle(this.account, this);
    } else if (
      unsubscribe &&
      wasSubscribed &&
      this.ws?.readyState === WS_OPEN
    ) {
      const done: Promise<void> = this.call('unsubscribe', { channel: wire })
        .then(
          () => {},
          () => {},
        )
        .then(() => {
          if (this.closing.get(wire) === done) this.closing.delete(wire);
        });
      this.closing.set(wire, done);
    }
  }

  /** The server channels the open handlers need. */
  private wires(): Set<string> {
    return new Set([...this.handlers.keys()].map(subscriptionChannel));
  }

  private async ensureSubscribed(channel: string): Promise<void> {
    let pending = this.subscribed.get(channel);
    if (pending == null) {
      pending = this.call('subscribe', { channel }).then(() => undefined);
      this.subscribed.set(channel, pending);
      pending.catch(() => {
        if (this.subscribed.get(channel) === pending) {
          this.subscribed.delete(channel);
        }
      });
    }
    await pending;
  }

  private async connect(): Promise<void> {
    if (this.closed) throw new Error('socket closed');
    this.ready ??= this.open();
    await this.ready;
  }

  private async open(): Promise<void> {
    const ws = this.owner.createWebSocket();
    this.ws = ws;
    this.subscribed.clear();
    this.closing.clear();
    this.reported.clear();
    this.authedToken = undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          resolve();
        };
        ws.onerror = () => {
          reject(new Error('websocket error'));
        };
        ws.onclose = () => {
          reject(new Error('websocket closed before opening'));
        };
      });
    } catch (error) {
      if (this.ws === ws) this.ws = undefined;
      this.ready = undefined;
      throw error;
    }
    ws.onmessage = (event) => {
      this.onMessage(event.data);
    };
    ws.onclose = () => {
      this.onClose(ws);
    };
    ws.onerror = null;

    try {
      const token = await this.owner.getJwt(this.account);
      await this.call('auth', { bearer: token });
      this.authedToken = token;
    } catch (error) {
      this.ready = undefined;
      ws.close();
      void this.owner.confirmActive().catch(() => {});
      throw error;
    }
    this.owner.scheduleRefresh(this.account);
    // A REST call may have minted a newer token while `auth` was in flight.
    const latest = this.owner.cachedToken(this.account);
    if (latest != null && latest !== this.authedToken) {
      void this.reauthenticate(latest);
    }
    this.reconnectAttempts = 0;
    if (this.reconnectTimer != null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    // Every connection carries every channel, including ones a pending
    // reconnect would have restored.
    for (const wire of this.wires()) {
      this.ensureSubscribed(wire).catch(() => {});
    }
  }

  private async call(method: string, params: unknown): Promise<unknown> {
    const ws = this.ws;
    if (ws == null || ws.readyState !== WS_OPEN) {
      throw new Error('websocket is not open');
    }
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`websocket ${method} timed out`));
        // A silent connection is not trustworthy; start over.
        this.restart();
      }, this.rpcTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
    });
  }

  private onMessage(data: unknown): void {
    const bytes = binaryFrame(data);
    if (bytes != null && isSbeFrame(bytes)) {
      this.onBinaryMessage(bytes);
      return;
    }
    let message: RpcMessage;
    try {
      message = JSON.parse(
        bytes != null ? new TextDecoder().decode(bytes) : String(data),
      ) as RpcMessage;
    } catch {
      this.reportUnreadable(
        typeof data === 'string' || bytes != null
          ? 'message is not JSON'
          : 'message is neither text nor an ArrayBuffer; the webSocketFactory must honour binaryType',
      );
      return;
    }
    if (typeof message.id === 'number' && this.pending.has(message.id)) {
      const call = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (call != null) clearTimeout(call.timer);
      if (message.error != null) call?.reject(message.error);
      else call?.resolve(message.result);
      return;
    }
    if (message.error != null) {
      // An unsolicited error may mean the session was revoked.
      void this.owner.confirmActive().catch(() => {});
      return;
    }
    const sent = message.params?.channel;
    if (message.method === 'subscription' && typeof sent === 'string') {
      const data = message.params?.data;
      const handlers = [...this.handlers]
        .filter(([channel]) => channelDeliversText(channel, sent, data))
        .flatMap(([, set]) => [...set]);
      for (const handler of handlers) handler(data);
    }
  }

  private onBinaryMessage(bytes: Uint8Array): void {
    let message: SbeMessage | undefined;
    try {
      message = decodeSbe(bytes);
    } catch (error) {
      this.reportUnreadable(
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    if (message == null) return;
    const { data } = message;
    // Copied, as a handler may subscribe or unsubscribe.
    const handlers = [...this.handlers]
      .filter(
        ([channel]) =>
          channelDelivers(channel, message) &&
          // Not a late message of the channel this one waits on.
          ![...this.closing.keys()].some((other) =>
            conflicts(other, subscriptionChannel(channel)),
          ),
      )
      .flatMap(([, set]) => [...set]);
    for (const handler of handlers) handler(data);
  }

  /** Reports each kind of unreadable message once, not once a message. */
  private reportUnreadable(reason: string): void {
    if (this.reported.has(reason)) return;
    this.reported.add(reason);
    this.owner.messageError(new Error(reason));
  }

  private onClose(ws: WebSocketLike): void {
    if (this.ws !== ws) return;
    this.ws = undefined;
    this.ready = undefined;
    this.subscribed.clear();
    this.authedToken = undefined;
    this.rejectPending(new Error('websocket closed'));
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (
      this.closed ||
      !this.owner.isLive ||
      this.handlers.size === 0 ||
      this.reconnectTimer != null
    ) {
      return;
    }
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** this.reconnectAttempts,
      RECONNECT_MAX_MS,
    );
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.resubscribe();
    }, delay);
  }

  private async resubscribe(): Promise<void> {
    if (this.closed || !this.owner.isLive) return;
    try {
      await this.connect();
      await Promise.all(
        [...this.wires()].map(async (wire) => {
          await this.ensureSubscribed(wire);
        }),
      );
    } catch {
      this.scheduleReconnect();
    }
  }

  private rejectPending(error: Error): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }
}
