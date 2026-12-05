import * as Starknet from 'starknet';

import { SessionAccounts, type GrantState } from '../src/session-accounts';
import { buildOrderTypedData } from '../src/session-auth';
import { SessionKey } from '../src/session-key';
import {
  SessionApiError,
  type HttpRequest,
  type HttpResponse,
} from '../src/session-transport';
import {
  createSessionGrant,
  SessionGrantError,
  type SessionGrant,
} from '../src/session-typed-data';

import sbeFrames from './fixtures/sbe-frames.json';
import {
  authResponder,
  LIMITS,
  MAIN,
  MockSocket,
  mockTransport,
  PARADEX_CHAIN,
  SUB,
  verifyStark,
} from './mocks/session';

const T0 = 1760000000;
const GRANT_ID = '0xgrant';
const DETAILS_URL = `https://api.testnet.paradex.trade/v2/sessions/${GRANT_ID}`;
const STATUS_URL = `${DETAILS_URL}/status`;
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** Lets real async work (WebCrypto) settle while timers are faked. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !condition(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(condition()).toBe(true);
}

let key: SessionKey;
beforeAll(async () => {
  key = await SessionKey.generate();
});

let socketFactory: (url: string) => MockSocket;
beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'],
  });
  jest.setSystemTime(T0 * 1000);
  MockSocket.reset();
  socketFactory = (url) => new MockSocket(url);
});

afterEach(() => {
  jest.useRealTimers();
});

function grantFor(overrides: Partial<SessionGrant> = {}): SessionGrant {
  return {
    ...createSessionGrant({
      limits: LIMITS,
      paradexChain: PARADEX_CHAIN,
      environment: 'testnet',
      account: MAIN,
      sessionKey: key.publicKey,
      subaccounts: [SUB],
      issuedAt: T0,
    }),
    ...overrides,
  };
}

type Route = (
  req: HttpRequest,
) => HttpResponse | undefined | Promise<HttpResponse | undefined>;

interface Harness {
  readonly accounts: SessionAccounts;
  readonly transport: jest.Mock<Promise<HttpResponse>, [HttpRequest]>;
  readonly onDropped: jest.Mock;
  readonly authCalls: (account?: string) => HttpRequest[];
  readonly calls: (suffix: string) => HttpRequest[];
  /** What GET /v2/sessions/{grant_id}/status reports; 'gone' answers 404. */
  readonly server: { state: GrantState | 'gone' };
}

function setup(
  options: {
    readonly grant?: SessionGrant;
    readonly route?: Route;
    readonly jwtTtl?: number;
    readonly rpcTimeoutMs?: number;
    readonly wsUrl?: string;
    readonly onMessageError?: (error: Error) => void;
  } = {},
): Harness {
  const auth = authResponder(key, options.jwtTtl);
  const server: { state: GrantState | 'gone' } = { state: 'active' };
  const transport = mockTransport(async (req) => {
    const routed = await options.route?.(req);
    if (routed != null) return routed;
    if (req.url.includes('/v1/auth/')) {
      // As the server does: a revoked or expired session key gets a 400.
      if (server.state === 'active') return auth(req);
      return {
        status: 400,
        body: {
          error:
            server.state === 'expired' ? 'SESSION_EXPIRED' : 'SESSION_REVOKED',
        },
      };
    }
    if (req.url === STATUS_URL && req.method === 'GET') {
      return server.state === 'gone'
        ? { status: 404, body: { error: 'NOT_FOUND' } }
        : { status: 200, body: { state: server.state } };
    }
    if (req.url === DETAILS_URL && req.method === 'GET') {
      return { status: 200, body: { grant_id: GRANT_ID, state: server.state } };
    }
    return { status: 200, body: { ok: true } };
  });
  const onDropped = jest.fn();
  const accounts = new SessionAccounts({
    session: { grant: options.grant ?? grantFor(), key, grantId: GRANT_ID },
    environment: 'testnet',
    paradexChain: PARADEX_CHAIN,
    transport,
    webSocketFactory: (url) => socketFactory(url),
    rpcTimeoutMs: options.rpcTimeoutMs,
    wsUrl: options.wsUrl,
    onMessageError: options.onMessageError,
    now: nowSeconds,
    onDropped,
  });
  const requests = (): HttpRequest[] =>
    transport.mock.calls.map(([req]) => req);
  const authCalls = (account?: string): HttpRequest[] =>
    requests().filter(
      (req) =>
        req.url.includes('/v1/auth/') &&
        (account == null ||
          req.headers['PARADEX-STARKNET-ACCOUNT'] === account),
    );
  const calls = (suffix: string): HttpRequest[] =>
    requests().filter((req) => req.url.endsWith(suffix));
  return { accounts, transport, onDropped, authCalls, calls, server };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

function expectCode(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(SessionGrantError);
  expect((error as SessionGrantError).code).toBe(code);
}

describe('construction refusals', () => {
  test('wrong environment', () => {
    for (const grant of [
      grantFor({ environment: 'mainnet' }),
      grantFor({ paradexChain: 'PRIVATE_SN_PARACLEAR_MAINNET' }),
    ]) {
      let error: unknown;
      try {
        setup({ grant });
      } catch (e) {
        error = e;
      }
      expectCode(error, 'ENVIRONMENT_MISMATCH');
    }
  });

  test('environment and chain default to the grant', async () => {
    const grant = grantFor({ environment: 'mainnet' });
    const transport = mockTransport(authResponder(key));
    const accounts = new SessionAccounts({
      session: { grant, key, grantId: GRANT_ID },
      transport,
      now: nowSeconds,
    });
    await accounts.getJwt(MAIN);
    expect(transport.mock.calls[0]?.[0].url).toBe(
      `https://api.prod.paradex.trade/v1/auth/${key.publicKey}`,
    );
  });

  test('expired grant', () => {
    let error: unknown;
    try {
      setup({ grant: grantFor({ expiresAt: T0 }) });
    } catch (e) {
      error = e;
    }
    expectCode(error, 'GRANT_EXPIRED');
  });

  test('grant for another key', () => {
    expect(() => setup({ grant: grantFor({ sessionKey: '0x5' }) })).toThrow(
      /different session key/,
    );
  });
});

describe('JWTs', () => {
  test('mints one JWT per listed account, each signed by the session key for that account', async () => {
    const { accounts, authCalls } = setup();
    expect(accounts.accounts).toEqual([MAIN, SUB]);
    await accounts.start();
    expect(authCalls()).toHaveLength(2);
    for (const account of [MAIN, SUB]) {
      const [req] = authCalls(account);
      expect(req?.method).toBe('POST');
      // The subkey form: plain /v1/auth checks the account's main key.
      expect(req?.url).toBe(
        `https://api.testnet.paradex.trade/v1/auth/${key.publicKey}`,
      );
      expect(req?.headers['PARADEX-TIMESTAMP']).toBe(String(T0));
      // ≤ 15 minutes.
      expect(req?.headers['PARADEX-SIGNATURE-EXPIRATION']).toBe(
        String(T0 + 900),
      );
      // Exactly these headers and no query parameters.
      expect(Object.keys(req?.headers ?? {}).sort()).toEqual([
        'PARADEX-SIGNATURE-EXPIRATION',
        'PARADEX-STARKNET-ACCOUNT',
        'PARADEX-STARKNET-SIGNATURE',
        'PARADEX-TIMESTAMP',
      ]);
      expect(req?.body).toBeUndefined();
    }
  });

  test('the /auth expiry never passes the grant expiry', async () => {
    const { accounts, authCalls } = setup({
      grant: grantFor({ expiresAt: T0 + 120 }),
    });
    await accounts.getJwt(MAIN);
    expect(authCalls(MAIN)[0]?.headers['PARADEX-SIGNATURE-EXPIRATION']).toBe(
      String(T0 + 120),
    );
  });

  test('caches, refreshes near expiry, and dedupes concurrent mints', async () => {
    const { accounts, authCalls } = setup({ jwtTtl: 300 });
    const [a, b] = await Promise.all([
      accounts.getJwt(MAIN),
      accounts.getJwt(MAIN),
    ]);
    expect(a).toBe(b);
    expect(authCalls(MAIN)).toHaveLength(1);
    expect(await accounts.getJwt(MAIN)).toBe(a);

    jest.setSystemTime((T0 + 241) * 1000); // inside the 60 s margin
    const refreshed = await accounts.getJwt(MAIN);
    expect(refreshed).not.toBe(a);
    expect(authCalls(MAIN)).toHaveLength(2);
  });

  test('accepts non-canonical forms of a listed account and refuses others', async () => {
    const { accounts } = setup();
    await accounts.getJwt('0x0011');
    expectCode(await caught(accounts.getJwt('0x12')), 'ACCOUNT_NOT_IN_GRANT');
    expectCode(
      await caught(accounts.getJwt('not-an-address')),
      'ACCOUNT_NOT_IN_GRANT',
    );
  });

  test('a bad /auth response is an error, not a drop', async () => {
    const { accounts, onDropped } = setup({
      route: (req) =>
        req.url.includes('/v1/auth/') ? { status: 200, body: {} } : undefined,
    });
    await expect(accounts.getJwt(MAIN)).rejects.toThrow(/no jwt_token/);
    const failing = setup({
      route: (req) =>
        req.url.includes('/v1/auth/')
          ? { status: 500, body: { error: 'SERVER_ERROR' } }
          : undefined,
    });
    await expect(failing.accounts.getJwt(MAIN)).rejects.toThrow('SERVER_ERROR');
    expect(onDropped).not.toHaveBeenCalled();
    expect(failing.onDropped).not.toHaveBeenCalled();
  });
});

describe('start', () => {
  test('mints at most 10 JWTs at a time', async () => {
    const subaccounts = Array.from(
      { length: 32 },
      (_, i) => `0x${(0x100 + i).toString(16)}`,
    );
    let active = 0;
    let peak = 0;
    // Hold the first logins until 10 are in flight, so the peak does not
    // depend on how fast each worker signs.
    let open!: () => void;
    const full = new Promise<void>((resolve) => {
      open = resolve;
    });
    const h = setup({
      grant: grantFor({ subaccounts }),
      route: async (req) => {
        if (!req.url.includes('/v1/auth/')) return undefined;
        peak = Math.max(peak, ++active);
        if (active === 10) open();
        await full;
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return undefined;
      },
    });
    await h.accounts.start();
    expect(h.authCalls()).toHaveLength(33);
    expect(peak).toBe(10);
  });
});

describe('REST routing', () => {
  test('sends each request with its own account JWT', async () => {
    const { accounts, transport } = setup();
    await accounts.request(MAIN, { method: 'GET', path: '/v1/balance' });
    await accounts.request(SUB, { method: 'GET', path: '/v1/balance' });
    const [main, sub] = transport.mock.calls
      .map(([req]) => req)
      .filter((req) => req.url.endsWith('/v1/balance'));
    const mainJwt = await accounts.getJwt(MAIN);
    const subJwt = await accounts.getJwt(SUB);
    expect(mainJwt).not.toBe(subJwt);
    expect(main?.headers.Authorization).toBe(`Bearer ${mainJwt}`);
    expect(sub?.headers.Authorization).toBe(`Bearer ${subJwt}`);
    expect(main?.body).toBeUndefined();
  });

  test.each([
    [
      'body',
      {
        method: 'POST',
        path: '/v1/orders',
        body: { on_behalf_of_account: SUB },
      },
    ],
    [
      'nested body',
      {
        method: 'POST',
        path: '/v1/orders/batch',
        body: [{ a: { on_behalf_of_account: SUB } }],
      },
    ],
    [
      'query',
      { method: 'GET', path: `/v1/orders?on_behalf_of_account=${SUB}` },
    ],
    [
      'percent-encoded query',
      { method: 'GET', path: `/v1/orders?ON%5Fbehalf%5Fof_account=${SUB}` },
    ],
    ['malformed escape', { method: 'GET', path: '/v1/orders?x=%E0%A4%A' }],
    [
      'upper-case key',
      { method: 'POST', path: '/v1/orders', body: { ON_BEHALF_OF_ACCOUNT: 1 } },
    ],
  ] as const)('refuses on_behalf_of in the %s', async (_name, req) => {
    const { accounts, transport } = setup();
    await expect(accounts.request(MAIN, req)).rejects.toThrow(
      /never use on_behalf_of/,
    );
    expect(transport).not.toHaveBeenCalled();
  });

  test.each(['@evil.example/v1/x', 'v1/x', '//evil.example/x', '/v1//x', ''])(
    'refuses path %p that could leave the API host',
    async (path) => {
      const { accounts, transport } = setup();
      await expect(
        accounts.request(MAIN, { method: 'GET', path }),
      ).rejects.toThrow(/absolute API path/);
      expect(transport).not.toHaveBeenCalled();
    },
  );

  test('retries once with a fresh JWT after a plain 401', async () => {
    let first = true;
    const { accounts, authCalls } = setup({
      route: (req) => {
        if (req.url.endsWith('/v1/positions') && first) {
          first = false;
          return { status: 401, body: { error: 'TOKEN_EXPIRED' } };
        }
        return undefined;
      },
    });
    expect(
      await accounts.request(MAIN, { method: 'GET', path: '/v1/positions' }),
    ).toEqual({ ok: true });
    expect(authCalls(MAIN)).toHaveLength(2);
  });

  test('a late 401 on an old token keeps the token another request minted', async () => {
    let releaseLate: () => void = () => {};
    const late = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    const old = { token: '' };
    let refusals = 0;
    const h = setup({
      route: async (req) => {
        if (!req.url.endsWith('/v1/x')) return undefined;
        if (req.headers.Authorization !== `Bearer ${old.token}`) {
          return undefined;
        }
        if (refusals++ === 1) await late;
        return { status: 401, body: { error: 'TOKEN_EXPIRED' } };
      },
    });
    old.token = await h.accounts.getJwt(MAIN);
    jest.setSystemTime((T0 + 5) * 1000);
    const first = h.accounts.request(MAIN, { method: 'GET', path: '/v1/x' });
    const second = h.accounts.request(MAIN, { method: 'GET', path: '/v1/x' });
    expect(await first).toEqual({ ok: true });
    releaseLate();
    expect(await second).toEqual({ ok: true });
    // One mint at start, one after the first 401; the late 401 reuses it.
    expect(h.authCalls(MAIN)).toHaveLength(2);
  });

  test('surfaces non-401 errors', async () => {
    const { accounts } = setup({
      route: (req) =>
        req.url.endsWith('/v1/orders')
          ? { status: 400, body: { error: 'ORDER_REJECTED', message: 'no' } }
          : undefined,
    });
    await expect(
      accounts.request(MAIN, { method: 'POST', path: '/v1/orders', body: {} }),
    ).rejects.toThrow('ORDER_REJECTED: no');
  });

  test('places orders signed by the session key for the routed account', async () => {
    const { accounts, transport } = setup();
    await accounts.placeOrder(SUB, {
      market: 'BTC-USD-PERP',
      side: 'BUY',
      type: 'LIMIT',
      size: '0.5',
      price: '65000.25',
      clientId: 'c-1',
      reduceOnly: true,
    });
    const req = transport.mock.calls
      .map(([r]) => r)
      .find((r) => r.url.endsWith('/v1/orders'));
    const body = JSON.parse(req?.body ?? '{}') as Record<string, unknown>;
    const signature = JSON.parse(String(body.signature)) as string[];
    expect(body).toMatchObject({
      market: 'BTC-USD-PERP',
      side: 'BUY',
      type: 'LIMIT',
      size: '0.5',
      price: '65000.25',
      instruction: 'GTC',
      client_id: 'c-1',
      flags: ['REDUCE_ONLY'],
      signature_timestamp: T0 * 1000,
    });
    expect(Object.keys(body).some((k) => k.startsWith('on_behalf_of'))).toBe(
      false,
    );
    expect(req?.headers.Authorization).toBe(
      `Bearer ${await accounts.getJwt(SUB)}`,
    );
    const typedData = buildOrderTypedData(
      PARADEX_CHAIN,
      {
        market: 'BTC-USD-PERP',
        side: 'BUY',
        type: 'LIMIT',
        size: '0.5',
        price: '65000.25',
      },
      T0 * 1000,
    );
    const hash = Starknet.typedData.getMessageHash(typedData, SUB);
    expect(verifyStark(key.publicKey, hash, signature)).toBe(true);
    // Signed for SUB, so it does not verify for MAIN.
    const mainHash = Starknet.typedData.getMessageHash(typedData, MAIN);
    expect(verifyStark(key.publicKey, mainHash, signature)).toBe(false);
  });

  test('places builder orders signed as BuilderOrder', async () => {
    const { accounts, transport } = setup();
    const order = {
      market: 'BTC-USD-PERP',
      side: 'BUY',
      type: 'LIMIT',
      size: '0.5',
      price: '65000.25',
      builder: '0x5b0b',
      builderFeeRate: '0.000500000',
    } as const;
    await accounts.placeOrder(SUB, order);
    const req = transport.mock.calls
      .map(([r]) => r)
      .find((r) => r.url.endsWith('/v1/orders'));
    const body = JSON.parse(req?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      builder: '0x5b0b',
      builder_fee_rate: '0.0005',
    });
    const typedData = buildOrderTypedData(PARADEX_CHAIN, order, T0 * 1000);
    expect(typedData.primaryType).toBe('BuilderOrder');
    const hash = Starknet.typedData.getMessageHash(typedData, SUB);
    const signature = JSON.parse(String(body.signature)) as string[];
    expect(verifyStark(key.publicKey, hash, signature)).toBe(true);
  });

  test('refuses a builder without a fee rate before sending', async () => {
    const { accounts, transport } = setup();
    const before = transport.mock.calls.length;
    await expect(
      accounts.placeOrder(SUB, {
        market: 'BTC-USD-PERP',
        side: 'BUY',
        type: 'MARKET',
        size: '1',
        builder: '0x5b0b',
      }),
    ).rejects.toThrow(/together/);
    expect(
      transport.mock.calls
        .slice(before)
        .some(([r]) => r.url.endsWith('/v1/orders')),
    ).toBe(false);
  });

  test('market orders sign price 0 and send none; cancel routes by account', async () => {
    const { accounts, transport } = setup();
    await accounts.placeOrder(MAIN, {
      market: 'ETH-USD-PERP',
      side: 'SELL',
      type: 'MARKET',
      size: '1',
      // Callers may pass one; it is ignored.
      price: '100',
      instruction: 'IOC',
    });
    await accounts.cancelOrder(SUB, 'order/1');
    const calls = transport.mock.calls.map(([r]) => r);
    const order = JSON.parse(
      calls.find((r) => r.url.endsWith('/v1/orders'))?.body ?? '{}',
    );
    // The server refuses a market order that sends a price.
    expect(order).not.toHaveProperty('price');
    // Signed with price 0, whatever price the caller passed.
    const typedData = buildOrderTypedData(
      PARADEX_CHAIN,
      { market: 'ETH-USD-PERP', side: 'SELL', type: 'MARKET', size: '1' },
      Number(order.signature_timestamp),
    );
    expect(
      verifyStark(
        key.publicKey,
        Starknet.typedData.getMessageHash(typedData, MAIN),
        JSON.parse(String(order.signature)) as string[],
      ),
    ).toBe(true);
    expect(order.instruction).toBe('IOC');
    expect(order.flags).toBeUndefined();
    const cancel = calls.find((r) => r.method === 'DELETE');
    expect(cancel?.url).toBe(
      'https://api.testnet.paradex.trade/v1/orders/order%2F1',
    );
    expect(cancel?.headers.Authorization).toBe(
      `Bearer ${await accounts.getJwt(SUB)}`,
    );
  });
});

describe('revocation', () => {
  test.each([
    ['/v1/rfqs', 403, 'REQUEST_NOT_ALLOWED'],
    ['/v1/rfqs/123/execute', 403, 'INVALID_TOKEN_SCOPE'],
    ['/v1/rfqs/drafts', 400, 'NOT_ONBOARDED'],
  ])(
    'an RFQ refusal (%s) keeps the server code, without a drop',
    async (path, status, code) => {
      const h = setup({
        route: (req) =>
          req.url.includes('/v1/rfqs')
            ? { status, body: { error: code, message: 'refused' } }
            : undefined,
      });
      const error = await caught(
        h.accounts.request(MAIN, { method: 'POST', path, body: {} }),
      );
      expect(error).toBeInstanceOf(SessionApiError);
      expect(error).toMatchObject({ status, code });
      expect(h.calls('/status')).toHaveLength(0);
      expect(h.authCalls(MAIN)).toHaveLength(1);
      expect(h.onDropped).not.toHaveBeenCalled();
    },
  );

  test('RFQ calls succeed for a session the server lets through', async () => {
    const h = setup({
      route: (req) =>
        req.url.endsWith('/v1/rfqs')
          ? { status: 200, body: { rfq_id: 'r1' } }
          : undefined,
    });
    await expect(
      h.accounts.request(MAIN, { method: 'POST', path: '/v1/rfqs', body: {} }),
    ).resolves.toEqual({ rfq_id: 'r1' });
  });

  test('a 403 elsewhere is passed through and does not trigger a status check', async () => {
    const h = setup({
      route: (req) =>
        req.url.endsWith('/v1/account/margin')
          ? { status: 403, body: { error: 'SCOPE_REQUIRED' } }
          : undefined,
    });
    const error = await caught(
      h.accounts.request(MAIN, {
        method: 'POST',
        path: '/v1/account/margin',
        body: {},
      }),
    );
    expect(error).toMatchObject({ status: 403, code: 'SCOPE_REQUIRED' });
    expect(h.calls('/status')).toHaveLength(0);
    expect(h.onDropped).not.toHaveBeenCalled();
  });

  test('a refused token is checked against the grant status; revoked drops every account', async () => {
    const h = setup({
      route: (req) =>
        req.url.endsWith('/v1/orders')
          ? { status: 401, body: { error: 'UNAUTHORIZED' } }
          : undefined,
    });
    await h.accounts.start();
    await h.accounts.subscribe(MAIN, 'orders.ALL', jest.fn());
    await h.accounts.subscribe(SUB, 'orders.ALL', jest.fn());
    h.server.state = 'revoked';
    const error = await caught(
      h.accounts.request(SUB, { method: 'POST', path: '/v1/orders', body: {} }),
    );
    expectCode(error, 'GRANT_REVOKED');
    // The status check carries no token.
    expect(h.calls('/status')[0]?.headers).toEqual({});
    expect(h.onDropped).toHaveBeenCalledTimes(1);
    expect(h.accounts.dropReason).toBe(error);
    expect(MockSocket.instances.every((ws) => ws.readyState === 3)).toBe(true);

    const before = h.transport.mock.calls.length;
    for (const account of [MAIN, SUB]) {
      expectCode(await caught(h.accounts.getJwt(account)), 'GRANT_REVOKED');
      expectCode(
        await caught(h.accounts.subscribe(account, 'x', jest.fn())),
        'GRANT_REVOKED',
      );
    }
    expect(h.transport.mock.calls.length).toBe(before);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(MockSocket.instances).toHaveLength(2);
  });

  test('an expired status drops with GRANT_EXPIRED', async () => {
    const h = setup({
      route: (req) =>
        req.url.endsWith('/v1/x') ? { status: 401, body: {} } : undefined,
    });
    await h.accounts.start();
    h.server.state = 'expired';
    expectCode(
      await caught(h.accounts.request(MAIN, { method: 'GET', path: '/v1/x' })),
      'GRANT_EXPIRED',
    );
    expect(h.onDropped).toHaveBeenCalledTimes(1);
  });

  test('an active status keeps the session: retry with a fresh JWT', async () => {
    let first = true;
    const h = setup({
      route: (req) => {
        if (req.url.endsWith('/v1/positions') && first) {
          first = false;
          return { status: 401, body: { error: 'TOKEN_EXPIRED' } };
        }
        return undefined;
      },
    });
    expect(
      await h.accounts.request(MAIN, { method: 'GET', path: '/v1/positions' }),
    ).toEqual({ ok: true });
    expect(h.authCalls(MAIN)).toHaveLength(2);
    expect(h.calls('/status')).toHaveLength(1);
    expect(h.onDropped).not.toHaveBeenCalled();
  });

  test('a refused /auth on one account drops every account when the grant is revoked', async () => {
    const h = setup();
    await h.accounts.getJwt(MAIN);
    h.server.state = 'revoked';
    expectCode(await caught(h.accounts.getJwt(SUB)), 'GRANT_REVOKED');
    expect(h.onDropped).toHaveBeenCalledTimes(1);
  });

  test('a refused /auth with no token yet still finds a revoked grant', async () => {
    const h = setup();
    h.server.state = 'revoked';
    expectCode(await caught(h.accounts.getJwt(MAIN)), 'GRANT_REVOKED');
    expect(h.onDropped).toHaveBeenCalledTimes(1);
  });

  test('an unknown grant (404) counts as revoked', async () => {
    const h = setup();
    h.server.state = 'gone';
    expectCode(await caught(h.accounts.getJwt(MAIN)), 'GRANT_REVOKED');
  });

  test.each([
    ['revoked', 'GRANT_REVOKED'],
    ['expired', 'GRANT_EXPIRED'],
  ] as const)(
    'a 400 from /auth when the session is %s checks status and drops',
    async (state, code) => {
      const h = setup();
      h.server.state = state;
      expectCode(await caught(h.accounts.start()), code);
      expect(h.calls('/status')).toHaveLength(1);
      expect(h.onDropped).toHaveBeenCalledTimes(1);
      expectCode(
        await caught(
          h.accounts.request(MAIN, { method: 'GET', path: '/v1/x' }),
        ),
        code,
      );
    },
  );

  test('a 404 that is not a missing grant does not drop the session', async () => {
    const h = setup({
      route: (req) =>
        req.url === STATUS_URL
          ? { status: 404, body: { message: 'Not Found' } }
          : undefined,
    });
    h.server.state = 'revoked';
    const error = await caught(h.accounts.getJwt(MAIN));
    expect(error).toBeInstanceOf(SessionApiError);
    expect(h.calls('/status')).toHaveLength(1);
    expect(h.onDropped).not.toHaveBeenCalled();
  });

  test('other 400s from /auth do not trigger a status check', async () => {
    const h = setup({
      route: (req) =>
        req.url.includes('/v1/auth/')
          ? { status: 400, body: { error: 'INVALID_TIMESTAMP' } }
          : undefined,
    });
    expect(await caught(h.accounts.getJwt(MAIN))).toMatchObject({
      status: 400,
    });
    expect(h.calls('/status')).toHaveLength(0);
    expect(h.onDropped).not.toHaveBeenCalled();
  });

  test('a refused /auth on an active grant is an error, not a drop', async () => {
    const h = setup({
      route: (req) =>
        req.url.includes('/v1/auth/')
          ? { status: 401, body: { error: 'INVALID_SIGNATURE' } }
          : undefined,
    });
    expect(await caught(h.accounts.getJwt(MAIN))).toMatchObject({
      status: 401,
    });
    expect(h.calls('/status')).toHaveLength(1);
    expect(h.onDropped).not.toHaveBeenCalled();
  });

  test('status check failures are transient', async () => {
    for (const status of [
      { status: 500, body: {} },
      { status: 200, body: { state: 'unknown' } },
    ]) {
      const h = setup({
        route: (req) => {
          if (req.url === STATUS_URL) return status;
          if (req.url.endsWith('/v1/x')) return { status: 401, body: {} };
          return undefined;
        },
      });
      const error = await caught(
        h.accounts.request(MAIN, { method: 'GET', path: '/v1/x' }),
      );
      expect(error).toMatchObject({ status: 401 });
      expect(h.onDropped).not.toHaveBeenCalled();
    }
    const throwing = setup({
      route: (req) => {
        if (req.url === STATUS_URL) throw new Error('offline');
        if (req.url.endsWith('/v1/x')) return { status: 401, body: {} };
        return undefined;
      },
    });
    await expect(
      throwing.accounts.request(MAIN, { method: 'GET', path: '/v1/x' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(throwing.onDropped).not.toHaveBeenCalled();
    // Three setups with real signing; slow on a loaded machine.
  }, 20_000);

  test('concurrent refusals share one status check', async () => {
    const h = setup({
      route: (req) =>
        req.url.endsWith('/v1/x') ? { status: 401, body: {} } : undefined,
    });
    await h.accounts.start();
    h.server.state = 'revoked';
    const results = await Promise.all([
      caught(h.accounts.request(MAIN, { method: 'GET', path: '/v1/x' })),
      caught(h.accounts.request(SUB, { method: 'GET', path: '/v1/x' })),
    ]);
    for (const e of results) expectCode(e, 'GRANT_REVOKED');
    expect(h.calls('/status')).toHaveLength(1);
  });

  test('status() reads and revoke() deletes the grant, then drops', async () => {
    const h = setup();
    expect(await h.accounts.status()).toMatchObject({ state: 'active' });
    await h.accounts.revoke();
    const del = h.transport.mock.calls
      .map(([req]) => req)
      .find((req) => req.method === 'DELETE');
    expect(del?.url).toBe(`${DETAILS_URL}?cancel_orders=true`);
    expect(del?.headers.Authorization).toMatch(/^Bearer /);
    expectCode(h.accounts.dropReason, 'GRANT_REVOKED');
    expect(h.onDropped).toHaveBeenCalledTimes(1);
  });

  test('revoke() of a grant the server no longer has (404 NOT_FOUND) drops', async () => {
    const h = setup({
      route: (req) =>
        req.method === 'DELETE'
          ? { status: 404, body: { error: 'NOT_FOUND' } }
          : undefined,
    });
    await h.accounts.revoke();
    expectCode(h.accounts.dropReason, 'GRANT_REVOKED');
    expect(h.onDropped).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a 403', { status: 403, body: { error: 'FORBIDDEN' } }],
    ['an unrouted 404', { status: 404, body: 'page not found' }],
    ['a 5xx', { status: 503, body: {} }],
  ])(
    'revoke() refused with %s throws and keeps the session',
    async (_, resp) => {
      const h = setup({
        route: (req) => (req.method === 'DELETE' ? resp : undefined),
      });
      const error = await caught(h.accounts.revoke());
      expect(error).toBeInstanceOf(SessionApiError);
      expect((error as SessionApiError).status).toBe(resp.status);
      expect(h.accounts.dropReason).toBeUndefined();
      expect(h.onDropped).not.toHaveBeenCalled();
    },
  );

  test('revoke({ cancelOrders: false }) signs out and leaves orders working', async () => {
    const h = setup();
    await h.accounts.revoke({ cancelOrders: false });
    const del = h.transport.mock.calls
      .map(([req]) => req)
      .find((req) => req.method === 'DELETE');
    expect(del?.url).toBe(DETAILS_URL);
    expectCode(h.accounts.dropReason, 'GRANT_REVOKED');
    expect(h.onDropped).toHaveBeenCalledTimes(1);
  });

  test('a websocket auth refusal checks status and drops when revoked', async () => {
    const h = setup();
    await h.accounts.getJwt(SUB);
    h.server.state = 'revoked';
    socketFactory = (url) => {
      const ws = new MockSocket(url);
      ws.respond = (msg) =>
        msg.method === 'auth'
          ? { id: msg.id, error: { code: 40110, message: 'refused' } }
          : { id: msg.id, result: {} };
      return ws;
    };
    await expect(
      h.accounts.subscribe(SUB, 'account', jest.fn()),
    ).rejects.toMatchObject({ message: 'refused' });
    await waitFor(() => h.onDropped.mock.calls.length === 1);
    expectCode(h.onDropped.mock.calls[0]?.[0], 'GRANT_REVOKED');
  });

  test('an unsolicited error frame checks status', async () => {
    const h = setup();
    await h.accounts.subscribe(MAIN, 'account', jest.fn());
    h.server.state = 'revoked';
    MockSocket.instances[0]?.receive({ error: { code: 1, message: 'x' } });
    await waitFor(() => h.onDropped.mock.calls.length === 1);
    expect(MockSocket.instances[0]?.readyState).toBe(3);
  });

  test('a mint that finishes after a drop is discarded', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { accounts } = setup({
      route: async (req) => {
        if (req.url.includes('/v1/auth/')) await gate;
        return undefined;
      },
    });
    const pending = accounts.getJwt(MAIN);
    accounts.drop(new SessionGrantError('GRANT_REVOKED', 'revoked'));
    release();
    expectCode(await caught(pending), 'GRANT_REVOKED');
  });
});

describe('binary messages', () => {
  const frame = (name: string): Buffer => {
    const found = sbeFrames.find((f) => f.name === name);
    return Buffer.from(found?.hex ?? '', 'hex');
  };

  test('asks for them and hands them to the channel they belong to', async () => {
    const { accounts } = setup();
    const onOrders = jest.fn();
    const onFills = jest.fn();
    const onOther = jest.fn();
    await accounts.subscribe(MAIN, 'orders.ALL', onOrders);
    await accounts.subscribe(MAIN, 'fills.BTC-USD-PERP', onFills);
    await accounts.subscribe(MAIN, 'fills.ETH-USD-PERP', onOther);
    const ws = MockSocket.instances[0];
    expect(ws?.url).toBe(
      'wss://ws.api.testnet.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=3',
    );
    expect(ws?.binaryType).toBe('arraybuffer');
    const order = frame('order');
    ws?.receiveBinary(
      order.buffer.slice(order.byteOffset, order.byteOffset + order.byteLength),
    );
    ws?.receiveBinary(frame('fill'));
    expect(onOrders).toHaveBeenCalledTimes(1);
    expect(onOrders.mock.calls[0]?.[0]).toMatchObject({
      id: 'o-1',
      status: 'OPEN',
    });
    expect(onFills).toHaveBeenCalledTimes(1);
    expect(onFills.mock.calls[0]?.[0]).toMatchObject({
      id: 'f-1',
      price: '48448.76',
    });
    expect(onOther).not.toHaveBeenCalled();
  });

  test('keeps a wsUrl that already asks for a version', async () => {
    const wsUrl = 'wss://h/v1?sbeSchemaId=1&sbeSchemaVersion=2';
    const { accounts } = setup({ wsUrl });
    await accounts.subscribe(MAIN, 'account', jest.fn());
    expect(MockSocket.instances[0]?.url).toBe(wsUrl);
  });

  test('refuses market channels it could not tell apart', async () => {
    const { accounts } = setup();
    const off = await accounts.subscribe(MAIN, 'trades.ALL', jest.fn());
    await expect(
      accounts.subscribe(MAIN, 'trades.BTC-USD-PERP', jest.fn()),
    ).rejects.toThrow(/trades.BTC-USD-PERP together with trades.ALL/);
    // The same channel twice, and another account's, are fine.
    const second = await accounts.subscribe(MAIN, 'trades.ALL', jest.fn());
    await accounts.subscribe(SUB, 'trades.BTC-USD-PERP', jest.fn());
    off();
    second();
    await accounts.subscribe(MAIN, 'trades.BTC-USD-PERP', jest.fn());
  });

  test('serves orders.* from one orders.ALL subscription, by market', async () => {
    const { accounts } = setup();
    const all = jest.fn();
    const btc = jest.fn();
    const eth = jest.fn();
    const offAll = await accounts.subscribe(MAIN, 'orders.ALL', all);
    const offBtc = await accounts.subscribe(MAIN, 'orders.BTC-USD-PERP', btc);
    const offEth = await accounts.subscribe(MAIN, 'orders.ETH-USD-PERP', eth);
    const ws = MockSocket.instances[0];
    const asks = (): unknown[] =>
      (ws?.sent ?? [])
        .filter((m) => m.method !== 'auth')
        .map((m) => [m.method, (m.params as { channel?: unknown }).channel]);
    expect(asks()).toEqual([['subscribe', 'orders.ALL']]);

    ws?.receiveBinary(frame('order'));
    expect([all, btc, eth].map((h) => h.mock.calls.length)).toEqual([1, 1, 0]);
    // A JSON message, which names the shared channel.
    const json = (market: string): unknown => ({
      jsonrpc: '2.0',
      method: 'subscription',
      params: { channel: 'orders.ALL', data: { id: 'o', market } },
    });
    ws?.receive(json('ETH-USD-PERP'));
    expect([all, btc, eth].map((h) => h.mock.calls.length)).toEqual([2, 1, 1]);

    offAll();
    offEth();
    expect(asks()).toEqual([['subscribe', 'orders.ALL']]);
    ws?.receive(json('BTC-USD-PERP'));
    expect(btc).toHaveBeenCalledTimes(2);
    expect(all).toHaveBeenCalledTimes(2);
    offBtc();
    // The account's socket is idle now, so it closes rather than
    // unsubscribing.
    expect(ws?.readyState).toBe(3);
  });

  test('unsubscribes the shared channel once no channel needs it', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const offAll = await accounts.subscribe(MAIN, 'fills.ALL', jest.fn());
    const offBtc = await accounts.subscribe(
      MAIN,
      'fills.BTC-USD-PERP',
      jest.fn(),
    );
    const ws = MockSocket.instances[0];
    offAll();
    expect(ws?.methods().slice(-1)).toEqual(['subscribe']);
    offBtc();
    expect(ws?.sent.slice(-1)[0]).toMatchObject({
      method: 'unsubscribe',
      params: { channel: 'fills.ALL' },
    });
  });

  test('resubscribes the shared channel once after a reconnect', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'orders.ALL', jest.fn());
    await accounts.subscribe(MAIN, 'orders.BTC-USD-PERP', jest.fn());
    MockSocket.instances[0]?.drop();
    await jest.advanceTimersByTimeAsync(2000);
    const next = MockSocket.instances[1];
    expect(
      (next?.sent ?? [])
        .filter((m) => m.method === 'subscribe')
        .map((m) => (m.params as { channel?: unknown }).channel),
    ).toEqual(['orders.ALL']);
  });

  test('hands a JSON message only to the channel it was sent on', async () => {
    const { accounts } = setup();
    const onAccount = jest.fn();
    await accounts.subscribe(MAIN, 'account', onAccount);
    const ws = MockSocket.instances[0];
    ws?.receive({
      jsonrpc: '2.0',
      method: 'subscription',
      params: { channel: 'positions', data: { market: 'BTC-USD-PERP' } },
    });
    expect(onAccount).not.toHaveBeenCalled();
    ws?.receive({
      jsonrpc: '2.0',
      method: 'subscription',
      params: { channel: 'account', data: { account: MAIN } },
    });
    expect(onAccount).toHaveBeenCalledTimes(1);
  });

  test('hands a market channel no JSON message of its .ALL channel', async () => {
    const { accounts } = setup();
    const onBtc = jest.fn();
    await accounts.subscribe(MAIN, 'trades.BTC-USD-PERP', onBtc);
    MockSocket.instances[0]?.receive({
      jsonrpc: '2.0',
      method: 'subscription',
      params: { channel: 'trades.ALL', data: { market: 'BTC-USD-PERP' } },
    });
    expect(onBtc).not.toHaveBeenCalled();
  });

  test('subscribes on a new connection if the socket drops while waiting', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const off = await accounts.subscribe(MAIN, 'trades.ALL', jest.fn());
    const first = MockSocket.instances[0];
    if (first != null) {
      const respond = first.respond;
      first.respond = (msg) =>
        msg.method === 'unsubscribe' ? undefined : respond(msg);
    }
    off();
    const handler = jest.fn();
    const pending = accounts.subscribe(MAIN, 'trades.BTC-USD-PERP', handler);
    await jest.advanceTimersByTimeAsync(0);
    // The unsubscribe never answers: the connection drops instead.
    first?.drop();
    await jest.advanceTimersByTimeAsync(0);
    await pending;
    const second = MockSocket.instances[1];
    expect(second?.sent).toContainEqual(
      expect.objectContaining({
        method: 'subscribe',
        params: { channel: 'trades.BTC-USD-PERP' },
      }),
    );
    second?.receiveBinary(frame('trade'));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('holds a channel back until the one it replaces has closed', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const off = await accounts.subscribe(MAIN, 'fills.ALL', jest.fn());
    const ws = MockSocket.instances[0];
    let closed: unknown;
    if (ws != null) {
      const respond = ws.respond;
      ws.respond = (msg) => {
        if (msg.method !== 'unsubscribe') return respond(msg);
        closed = { jsonrpc: '2.0', id: msg.id, result: {} };
        return undefined;
      };
    }
    off();
    const handler = jest.fn();
    const pending = accounts.subscribe(MAIN, 'fills.BTC-USD-PERP', handler);
    await jest.advanceTimersByTimeAsync(0);
    ws?.receiveBinary(frame('fill'));
    expect(handler).not.toHaveBeenCalled();
    expect(ws?.methods().slice(-1)).toEqual(['unsubscribe']);
    ws?.receive(closed);
    await pending;
    expect(ws?.methods().slice(-1)).toEqual(['subscribe']);
    ws?.receiveBinary(frame('fill'));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('a refused unsubscribe does not hold the next channel back', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const off = await accounts.subscribe(MAIN, 'fills.ALL', jest.fn());
    const ws = MockSocket.instances[0];
    if (ws != null) {
      ws.respond = (msg) =>
        msg.method === 'unsubscribe'
          ? { id: msg.id, error: { code: 1, message: 'x' } }
          : { id: msg.id, result: {} };
    }
    off();
    const handler = jest.fn();
    await accounts.subscribe(MAIN, 'fills.BTC-USD-PERP', handler);
    ws?.receiveBinary(frame('fill'));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('a handler may resubscribe without seeing the message again', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    let off = (): void => {};
    let calls = 0;
    const handler = (): void => {
      calls++;
      if (calls > 5) return;
      off();
      void accounts.subscribe(MAIN, 'orders.ALL', handler);
    };
    off = await accounts.subscribe(MAIN, 'orders.ALL', handler);
    MockSocket.instances[0]?.receiveBinary(frame('order'));
    expect(calls).toBe(1);
  });

  test('reports again on a new connection', async () => {
    const onMessageError = jest.fn();
    const { accounts } = setup({ onMessageError });
    await accounts.subscribe(MAIN, 'account', jest.fn());
    MockSocket.instances[0]?.receive('not json');
    MockSocket.instances[0]?.drop();
    await jest.advanceTimersByTimeAsync(2000);
    MockSocket.instances[1]?.receive('not json');
    expect(onMessageError).toHaveBeenCalledTimes(2);
  });

  test('reads text sent as bytes', async () => {
    const { accounts } = setup();
    const handler = jest.fn();
    await accounts.subscribe(MAIN, 'transfers', handler);
    MockSocket.instances[0]?.receiveBinary(
      Buffer.from(
        JSON.stringify({
          method: 'subscription',
          params: { channel: 'transfers', data: { id: 1 } },
        }),
      ),
    );
    expect(handler).toHaveBeenCalledWith({ id: 1 });
  });

  test('reports what it cannot read, once for each kind', async () => {
    const onMessageError = jest.fn();
    const { accounts } = setup({ onMessageError });
    const handler = jest.fn();
    await accounts.subscribe(MAIN, 'orders.ALL', handler);
    const ws = MockSocket.instances[0];
    const unknown = new Uint8Array([0, 0, 99, 0, 1, 0, 3, 0]);
    ws?.receiveBinary(unknown);
    ws?.receiveBinary(unknown);
    ws?.receiveBinary(frame('fill').subarray(0, -1));
    ws?.receiveBinary({ size: 3 });
    ws?.receive('not json');
    ws?.receiveBinary(new Uint8Array([0, 0, 40, 0, 1, 0, 3, 0]));
    expect(onMessageError.mock.calls.map(([e]: [Error]) => e.message)).toEqual([
      'unknown message type 99',
      'message is too short',
      expect.stringMatching(/must honour binaryType/),
      'message is not JSON',
    ]);
    ws?.receiveBinary(frame('order'));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('reports to the console by default', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'orders.ALL', jest.fn());
    MockSocket.instances[0]?.receive('not json');
    expect(log).toHaveBeenCalledWith('Paradex websocket: message is not JSON');
    log.mockRestore();
  });
});

describe('expiry', () => {
  test('grant expiry drops every account on a timer', async () => {
    const { accounts, onDropped } = setup({
      grant: grantFor({ expiresAt: T0 + 600 }),
    });
    await accounts.start();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    await jest.advanceTimersByTimeAsync(600_000);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expectCode(onDropped.mock.calls[0]?.[0], 'GRANT_EXPIRED');
    expect(MockSocket.instances[0]?.readyState).toBe(3);
    expectCode(await caught(accounts.getJwt(SUB)), 'GRANT_EXPIRED');
  });

  test('expiry is caught on use even before the timer fires', async () => {
    const { accounts, onDropped } = setup({
      grant: grantFor({ expiresAt: T0 + 600 }),
    });
    jest.setSystemTime((T0 + 600) * 1000);
    expectCode(await caught(accounts.getJwt(MAIN)), 'GRANT_EXPIRED');
    expect(onDropped).toHaveBeenCalledTimes(1);
  });

  test('a skewed local clock does not drop the session', async () => {
    const { accounts, onDropped } = setup();
    jest.setSystemTime((T0 - 3600) * 1000);
    await accounts.getJwt(MAIN);
    expect(onDropped).not.toHaveBeenCalled();
  });

  test('no /auth storm in the last minute of a grant', async () => {
    const h = setup({ grant: grantFor({ expiresAt: T0 + 30 }), jwtTtl: 300 });
    await h.accounts.subscribe(MAIN, 'account', jest.fn());
    // Use the token through the last seconds of the grant: inside the
    // refresh margin, but re-minting cannot extend it.
    for (const at of [T0, T0 + 5, T0 + 16, T0 + 25, T0 + 29]) {
      jest.setSystemTime(at * 1000);
      await h.accounts.getJwt(MAIN);
    }
    await jest.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.authCalls(MAIN)).toHaveLength(1);
    expect(MockSocket.instances[0]?.methods()).toEqual(['auth', 'subscribe']);
  });

  test('a short JWT is refreshed at half its life, not continuously', async () => {
    const h = setup({ jwtTtl: 40 });
    await h.accounts.getJwt(MAIN);
    jest.setSystemTime((T0 + 10) * 1000);
    await h.accounts.getJwt(MAIN);
    expect(h.authCalls(MAIN)).toHaveLength(1);
    jest.setSystemTime((T0 + 20) * 1000);
    await h.accounts.getJwt(MAIN);
    expect(h.authCalls(MAIN)).toHaveLength(2);
  });

  test('long grants re-arm the expiry timer past the 24.8-day timer limit', async () => {
    const { accounts, onDropped } = setup({
      grant: grantFor({ expiresAt: T0 + 30 * 86400 }),
    });
    await jest.advanceTimersByTimeAsync(2 ** 31 - 1);
    expect(onDropped).not.toHaveBeenCalled();
    // Whole-second clock: the re-armed timer lands within a second of expiry.
    await jest.advanceTimersByTimeAsync(30 * 86400 * 1000 - (2 ** 31 - 1));
    await jest.advanceTimersByTimeAsync(1000);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(accounts.dropReason?.code).toBe('GRANT_EXPIRED');
  });

  test('close stops sockets and timers without dropping', async () => {
    const { accounts, onDropped } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    accounts.close();
    expect(MockSocket.instances[0]?.readyState).toBe(3);
    await expect(accounts.getJwt(MAIN)).rejects.toThrow(/closed/);
    await jest.advanceTimersByTimeAsync(31 * 86400 * 1000);
    expect(onDropped).not.toHaveBeenCalled();
  });
});

describe('websockets', () => {
  test('one socket per account, each authenticated with its own JWT', async () => {
    const { accounts } = setup();
    const mainHandler = jest.fn();
    const subHandler = jest.fn();
    await accounts.subscribe(MAIN, 'fills.ALL', mainHandler);
    await accounts.subscribe(SUB, 'fills.ALL', subHandler);
    const [mainWs, subWs] = MockSocket.instances;
    expect(MockSocket.instances).toHaveLength(2);
    expect(mainWs?.url).toBe(
      'wss://ws.api.testnet.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=3',
    );
    expect(mainWs?.methods()).toEqual(['auth', 'subscribe']);
    expect(mainWs?.sent[0]?.params).toEqual({
      bearer: await accounts.getJwt(MAIN),
    });
    expect(subWs?.sent[0]?.params).toEqual({
      bearer: await accounts.getJwt(SUB),
    });
    expect(mainWs?.sent[1]?.params).toEqual({ channel: 'fills.ALL' });

    mainWs?.receive({
      method: 'subscription',
      params: { channel: 'fills.ALL', data: { id: 'm' } },
    });
    subWs?.receive({
      method: 'subscription',
      params: { channel: 'fills.ALL', data: { id: 's' } },
    });
    expect(mainHandler).toHaveBeenCalledWith({ id: 'm' });
    expect(mainHandler).toHaveBeenCalledTimes(1);
    expect(subHandler).toHaveBeenCalledWith({ id: 's' });
    expect(subHandler).toHaveBeenCalledTimes(1);
  });

  test('shares a channel, unsubscribes after its last handler, closes when idle', async () => {
    const h = setup({ jwtTtl: 300, onMessageError: jest.fn() });
    const a = jest.fn();
    const b = jest.fn();
    const offA = await h.accounts.subscribe(MAIN, 'orders.ALL', a);
    const offB = await h.accounts.subscribe(MAIN, 'orders.ALL', b);
    const offC = await h.accounts.subscribe(MAIN, 'fills.ALL', jest.fn());
    const ws = MockSocket.instances[0];
    expect(ws?.methods()).toEqual(['auth', 'subscribe', 'subscribe']);
    offA();
    offA();
    ws?.receive({
      method: 'subscription',
      params: { channel: 'orders.ALL', data: 1 },
    });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledWith(1);
    offB();
    expect(ws?.methods()).toEqual([
      'auth',
      'subscribe',
      'subscribe',
      'unsubscribe',
    ]);
    offC();
    expect(ws?.readyState).toBe(3);
    // No refresh timer is left behind for an idle account.
    await jest.advanceTimersByTimeAsync(600_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.authCalls(MAIN)).toHaveLength(1);
    // Garbage frames are ignored.
    ws?.receive('not json');
  });

  test('concurrent subscribes share one subscribe RPC and its failure', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    if (ws == null) throw new Error('no socket');
    ws.respond = (msg) =>
      msg.method === 'subscribe'
        ? { id: msg.id, error: { code: 1, message: 'no such channel' } }
        : { id: msg.id, result: {} };
    const results = await Promise.all([
      caught(accounts.subscribe(MAIN, 'bogus', jest.fn())),
      caught(accounts.subscribe(MAIN, 'bogus', jest.fn())),
    ]);
    expect(results).toEqual([
      { code: 1, message: 'no such channel' },
      { code: 1, message: 'no such channel' },
    ]);
    expect(ws.methods().filter((m) => m === 'subscribe')).toHaveLength(2);
    // A later attempt subscribes afresh.
    ws.respond = (msg) => ({ id: msg.id, result: {} });
    await accounts.subscribe(MAIN, 'bogus', jest.fn());
    expect(ws.methods().filter((m) => m === 'subscribe')).toHaveLength(3);
  });

  test('a token minted by a REST call moves the socket onto it', async () => {
    const { accounts, authCalls } = setup({ jwtTtl: 300 });
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    const first = ws?.sent[0]?.params.bearer;
    // Inside the refresh margin, before the refresh timer: REST re-mints.
    jest.setSystemTime((T0 + 241) * 1000);
    const fresh = await accounts.getJwt(MAIN);
    expect(fresh).not.toBe(first);
    await waitFor(() => ws?.sent.length === 3);
    expect(ws?.methods()).toEqual(['auth', 'subscribe', 'auth']);
    expect(ws?.sent[2]?.params.bearer).toBe(fresh);
    // The refresh timer then finds the socket already on a fresh token and
    // only re-auths when it mints again.
    expect(authCalls(MAIN)).toHaveLength(2);
  });

  test('a token minted while the socket authenticates moves it onto that token', async () => {
    let held: { id: number } | undefined;
    socketFactory = (url) => {
      const ws = new MockSocket(url);
      const reply = ws.respond;
      ws.respond = (msg) => {
        if (msg.method === 'auth' && held == null) {
          held = msg;
          return undefined;
        }
        return reply(msg);
      };
      return ws;
    };
    const { accounts } = setup({ jwtTtl: 300 });
    const subscribed = accounts.subscribe(MAIN, 'account', jest.fn());
    await waitFor(() => held != null);
    const ws = MockSocket.instances[0];
    jest.setSystemTime((T0 + 241) * 1000);
    const fresh = await accounts.getJwt(MAIN);
    expect(ws?.sent[0]?.params.bearer).not.toBe(fresh);
    ws?.receive({ jsonrpc: '2.0', id: held?.id, result: {} });
    await subscribed;
    await waitFor(
      () => (ws?.methods().filter((m) => m === 'auth').length ?? 0) === 2,
    );
    const auths = ws?.sent.filter((m) => m.method === 'auth');
    expect(auths?.[1]?.params.bearer).toBe(fresh);
  });

  test('a socket opened on a cached JWT is still re-authenticated', async () => {
    const { accounts, authCalls } = setup({ jwtTtl: 300 });
    // A REST call caches the token before any socket exists.
    await accounts.getJwt(MAIN);
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    expect(authCalls(MAIN)).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(240_000);
    await waitFor(() => ws?.sent.length === 3);
    expect(authCalls(MAIN)).toHaveLength(2);
    expect(ws?.methods()).toEqual(['auth', 'subscribe', 'auth']);
  });

  test('re-authenticates the socket before the JWT expires', async () => {
    const { accounts, authCalls } = setup({ jwtTtl: 300 });
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    const firstToken = ws?.sent[0]?.params.bearer;
    await jest.advanceTimersByTimeAsync(240_000);
    await waitFor(() => ws?.sent.length === 3);
    expect(authCalls(MAIN)).toHaveLength(2);
    expect(ws?.methods()).toEqual(['auth', 'subscribe', 'auth']);
    expect(ws?.sent[2]?.params.bearer).not.toBe(firstToken);
    expect(MockSocket.instances).toHaveLength(1);
  });

  test('a failed refresh restarts the socket instead of going quiet', async () => {
    let failAuth = false;
    const h = setup({
      jwtTtl: 300,
      route: (req) =>
        failAuth && req.url.includes('/v1/auth/')
          ? { status: 503, body: {} }
          : undefined,
    });
    await h.accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    failAuth = true;
    await jest.advanceTimersByTimeAsync(240_000);
    await waitFor(() => ws?.readyState === 3);
    failAuth = false;
    await jest.advanceTimersByTimeAsync(1000);
    await waitFor(() => MockSocket.instances[1]?.sent.length === 2);
    expect(MockSocket.instances[1]?.methods()).toEqual(['auth', 'subscribe']);
  });

  test('a failed re-auth reconnects', async () => {
    const { accounts } = setup({ jwtTtl: 300 });
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    if (ws == null) throw new Error('no socket');
    ws.respond = (msg) =>
      msg.method === 'auth'
        ? { id: msg.id, error: { code: 1, message: 'nope' } }
        : { id: msg.id, result: {} };
    await jest.advanceTimersByTimeAsync(240_000);
    await waitFor(() => ws.readyState === 3);
    await jest.advanceTimersByTimeAsync(1000);
    await waitFor(() => MockSocket.instances.length === 2);
  });

  test('reconnects with backoff, re-authenticates and resubscribes once per channel', async () => {
    const { accounts } = setup();
    const handler = jest.fn();
    await accounts.subscribe(MAIN, 'orders.ALL', handler);
    await accounts.subscribe(MAIN, 'fills.ALL', handler);
    MockSocket.instances[0]?.drop();
    // A user subscribe while the reconnect is pending opens the socket early.
    await accounts.subscribe(MAIN, 'orders.ALL', jest.fn());
    await jest.advanceTimersByTimeAsync(5000);
    expect(MockSocket.instances).toHaveLength(2);
    const ws = MockSocket.instances[1];
    expect(ws?.methods().filter((m) => m === 'auth')).toHaveLength(1);
    expect(
      ws?.sent
        .filter((m) => m.method === 'subscribe')
        .map((m) => m.params.channel)
        .sort(),
    ).toEqual(['fills.ALL', 'orders.ALL']);
    ws?.receive({
      method: 'subscription',
      params: { channel: 'fills.ALL', data: 2 },
    });
    expect(handler).toHaveBeenCalledWith(2);
  });

  test('backs off when reconnects keep failing', async () => {
    const { accounts } = setup();
    await accounts.subscribe(MAIN, 'orders.ALL', jest.fn());
    let failing = true;
    socketFactory = (url) => {
      const ws = new MockSocket(url);
      if (failing) {
        ws.readyState = 2;
        queueMicrotask(() => {
          ws.close();
        });
      }
      return ws;
    };
    MockSocket.instances[0]?.drop();
    await jest.advanceTimersByTimeAsync(1000);
    expect(MockSocket.instances).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1999);
    expect(MockSocket.instances).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(MockSocket.instances).toHaveLength(3);
    failing = false;
    await jest.advanceTimersByTimeAsync(4000);
    expect(MockSocket.instances).toHaveLength(4);
    expect(MockSocket.instances[3]?.methods()).toEqual(['auth', 'subscribe']);
  });

  test('a plain auth failure leaves the session alone', async () => {
    const { accounts, onDropped } = setup();
    let reject = true;
    socketFactory = (url) => {
      const ws = new MockSocket(url);
      ws.respond = (msg) =>
        reject && msg.method === 'auth'
          ? { id: msg.id, error: { code: 1, message: 'busy' } }
          : { id: msg.id, result: {} };
      return ws;
    };
    await expect(
      accounts.subscribe(MAIN, 'account', jest.fn()),
    ).rejects.toMatchObject({ message: 'busy' });
    reject = false;
    await accounts.subscribe(MAIN, 'account', jest.fn());
    expect(MockSocket.instances.at(-1)?.methods()).toEqual([
      'auth',
      'subscribe',
    ]);
    expect(onDropped).not.toHaveBeenCalled();
  });

  test('a socket that errors before opening rejects the subscribe', async () => {
    const { accounts } = setup();
    socketFactory = (url) => {
      const ws = new MockSocket(url);
      ws.readyState = 2;
      queueMicrotask(() => {
        ws.onerror?.({});
      });
      return ws;
    };
    await expect(
      accounts.subscribe(MAIN, 'account', jest.fn()),
    ).rejects.toThrow('websocket error');
  });

  test('an unanswered RPC times out and restarts the socket', async () => {
    const { accounts } = setup({ rpcTimeoutMs: 5000 });
    await accounts.subscribe(MAIN, 'account', jest.fn());
    const ws = MockSocket.instances[0];
    if (ws == null) throw new Error('no socket');
    ws.respond = () => undefined;
    const pending = caught(accounts.subscribe(MAIN, 'fills.ALL', jest.fn()));
    await jest.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual(new Error('websocket subscribe timed out'));
    expect(ws.readyState).toBe(3);
    await jest.advanceTimersByTimeAsync(1000);
    expect(MockSocket.instances).toHaveLength(2);
  });
});
