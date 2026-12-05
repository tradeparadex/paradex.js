import { ethers } from 'ethers';

import { BuilderAppError, describeApiError } from '../src/api-errors';
import {
  BuilderApp,
  estimateBuilderFee,
  type BuilderAppParams,
  type BuilderOrder,
  type BuilderSessionScope,
} from '../src/builder-app';
import { EvmOwnerClient } from '../src/evm-owner-client';
import { memorySessionStorage } from '../src/session-key';
import type { HttpRequest, HttpResponse } from '../src/session-transport';
import { canonicalFelt } from '../src/session-typed-data';
import { walletFromEthers, type ParadexWallet } from '../src/wallet';

import { configFactory } from './factories/paradex-config';
import { jwtFor, MAIN, mockTransport } from './mocks/session';

const BUILDER = '0xb1';
const API = 'https://api.testnet.paradex.trade';
const NOW = Math.floor(Date.now() / 1000);

interface Server {
  /** Grants the status route reports as revoked. */
  revoked: Set<string>;
  exists: boolean;
  signerType: string;
  sessions: unknown[];
  approvals: unknown[];
  override?: (req: HttpRequest) => HttpResponse | undefined;
}

function respond(server: Server, req: HttpRequest): HttpResponse {
  const over = server.override?.(req);
  if (over != null) return over;
  const url = new URL(req.url);
  const path = url.pathname;
  if (req.method === 'GET' && path === '/v1/onboarding') {
    return {
      status: 200,
      body: {
        address: MAIN,
        exists: server.exists,
        account_signer_type: server.signerType,
      },
    };
  }
  if (req.method === 'POST' && path === '/v2/sessions') {
    const body = JSON.parse(req.body ?? '{}');
    server.sessions.push({ body, headers: req.headers });
    return {
      status: 200,
      body: {
        grant_id: `0xg${server.sessions.length}`,
        expires_at: body.grant.expiresAt * 1000,
        accounts: [body.grant.account, ...body.grant.subaccounts],
      },
    };
  }
  const status = path.match(/^\/v2\/sessions\/(.+)\/status$/);
  if (req.method === 'GET' && status != null) {
    const id = status[1] ?? '';
    return {
      status: 200,
      body: {
        grant_id: id,
        state: server.revoked.has(id) ? 'revoked' : 'active',
      },
    };
  }
  const grant = path.match(/^\/v2\/sessions\/([^/]+)$/);
  if (req.method === 'DELETE' && grant != null) {
    server.revoked.add(grant[1] ?? '');
    return { status: 204, body: '' };
  }
  if (req.method === 'GET' && path === '/v1/system/time') {
    return { status: 200, body: { server_time: NOW * 1000 } };
  }
  if (req.method === 'POST' && path === '/v2/builders/approvals') {
    const body = JSON.parse(req.body ?? '{}');
    server.approvals.push(body);
    return {
      status: 200,
      body: {
        accounts: [MAIN],
        approval: {
          builder: { account: BUILDER, name: null },
          status: 'active',
          max_fee_rate: body.approval.builder.maxFeeRate,
          expires_at: body.approval.builder.expiresAt * 1000,
          approved_at: NOW * 1000,
          revoked_at: 0,
        },
      },
    };
  }
  if (req.method === 'POST' && path.startsWith('/v1/auth/')) {
    return {
      status: 200,
      body: {
        jwt_token: jwtFor(
          req.headers['PARADEX-STARKNET-ACCOUNT'] ?? '',
          NOW + 300,
        ),
      },
    };
  }
  if (req.method === 'POST' && path === '/v2/auth') {
    return { status: 200, body: { jwt_token: jwtFor(MAIN, NOW + 300) } };
  }
  if (req.method === 'POST' && path === '/v1/orders') {
    const body = JSON.parse(req.body ?? '{}');
    return { status: 201, body: { id: 'o1', status: 'NEW', ...body } };
  }
  if (req.method === 'GET' && path === '/v1/fills') {
    return {
      status: 200,
      body: {
        results: [{ id: 'f1', builder: BUILDER, builder_fee: '0.05' }],
        next: 'c2',
        prev: null,
      },
    };
  }
  if (
    req.method === 'GET' &&
    (path === '/v1/orders' || path === '/v2/builders/approvals')
  ) {
    return { status: 200, body: { results: [] } };
  }
  if (req.method === 'DELETE') return { status: 204, body: '' };
  if (req.method === 'GET' && path === '/v1/account/info') {
    return {
      status: 200,
      body: {
        account: MAIN,
        onboarding_status: 'ONBOARDING',
        is_deployed: false,
      },
    };
  }
  return { status: 404, body: { error: 'NOT_FOUND', message: path } };
}

const open: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const session of open.splice(0)) session.close();
});

/** Closes every session a test opened, so no expiry timer outlives it. */
function track(app: BuilderApp): BuilderApp {
  const openSession = app.openSession.bind(app);
  const restoreSession = app.restoreSession.bind(app);
  app.openSession = async (options) => {
    const session = await openSession(options);
    open.push(session);
    return session;
  };
  app.restoreSession = async (options) => {
    const session = await restoreSession(options);
    if (session != null) open.push(session);
    return session;
  };
  return app;
}

interface Setup {
  app: BuilderApp;
  key: ethers.HDNodeWallet;
  server: Server;
  transport: jest.Mock<Promise<HttpResponse>, [HttpRequest]>;
  storage: ReturnType<typeof memorySessionStorage>;
  requests: (method: string, path: string) => HttpRequest[];
}

async function setup(
  overrides: Partial<BuilderAppParams> & { server?: Partial<Server> } = {},
): Promise<Setup> {
  const key = ethers.Wallet.createRandom();
  const server: Server = {
    revoked: new Set(),
    exists: true,
    signerType: 'eip191',
    sessions: [],
    approvals: [],
    ...overrides.server,
  };
  const transport = mockTransport((req) => respond(server, req));
  const storage = memorySessionStorage();
  const wallet =
    overrides.wallet ?? walletFromEthers({ signer: key, chainId: 11155111 });
  let clock = NOW;
  const app = track(
    await BuilderApp.connect({
      environment: 'testnet',
      wallet,
      // Each grant gets its own second, as real sessions opened apart do.
      now: () => clock++,
      builder: { account: BUILDER, feeRate: '0.0005', maxFeeRate: '0.001' },
      config: configFactory(),
      storage,
      transport,
      ...overrides,
    }),
  );
  const requests = (method: string, path: string): HttpRequest[] =>
    transport.mock.calls
      .map(([r]) => r)
      .filter((r) => r.method === method && new URL(r.url).pathname === path);
  return { app, key, server, transport, storage, requests };
}

describe('BuilderApp.connect', () => {
  test('reads the account without prompting the wallet', async () => {
    const { app, key, requests } = await setup();
    expect(app.account).toEqual({ address: canonicalFelt(MAIN), exists: true });
    expect(app.ownerAddress).toBe(key.address);
    const [lookup] = requests('GET', '/v1/onboarding');
    expect(new URL(lookup?.url ?? '').searchParams.get('eth_address')).toBe(
      key.address,
    );
  });

  test.each([
    [{ account: 'nope', feeRate: '0.0005' }, /builder/],
    [{ account: BUILDER, feeRate: '0' }, /above 0/],
    [{ account: BUILDER, feeRate: '0.000000001' }, /8 decimal/],
    [
      { account: BUILDER, feeRate: '0.001', maxFeeRate: '0.0005' },
      /maxFeeRate/,
    ],
    [{ account: BUILDER, feeRate: '0.001', maxFeeRate: 'abc' }, /maxFeeRate/],
    [
      { account: BUILDER, feeRate: '0.001', maxFeeRate: '0.000000001' },
      /maxFeeRate/,
    ],
  ])('refuses builder %j', async (builder, error) => {
    await expect(setup({ builder })).rejects.toThrow(error);
  });

  test('refuses a Stark-owned account with a coded error', async () => {
    const error: unknown = await setup({
      server: { signerType: 'starknet' },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BuilderAppError);
    expect(describeApiError(error)).toMatchObject({
      code: 'STARK_OWNED_ACCOUNT',
      retryable: false,
      hint: expect.stringMatching(/Paradex app/),
    });
  });
});

describe('sessions', () => {
  test('a new wallet opens its account with the builder grant and the Privy token', async () => {
    const key = ethers.Wallet.createRandom();
    const wallet: ParadexWallet = {
      ...walletFromEthers({ signer: key, chainId: 11155111 }),
      kind: 'privy',
      getPrivyAccessToken: async () => 'privy-1',
    };
    const { app, server } = await setup({ wallet, server: { exists: false } });
    expect(app.account.exists).toBe(false);
    const session = await app.openSession({ label: 'My app' });
    const sent = server.sessions[0] as {
      body: {
        grant: Record<string, any>;
        signature: string;
        referral_code?: string;
      };
      headers: Record<string, string>;
    };
    expect(sent.headers['PARADEX-PRIVY-ACCESS-TOKEN']).toBe('privy-1');
    expect(sent.body.grant.builder).toEqual({
      account: BUILDER,
      maxFeeRate: '0.001',
      expiresAt: 0,
    });
    expect(sent.body.referral_code).toBeUndefined();
    expect(sent.body.grant.label).toBe('My app');
    expect(app.account.exists).toBe(true);
    expect(session.account).toBe(canonicalFelt(MAIN));
  });

  test('an existing account sends no Privy token', async () => {
    const key = ethers.Wallet.createRandom();
    const getPrivyAccessToken = jest.fn(async () => 'privy-1');
    const wallet: ParadexWallet = {
      ...walletFromEthers({ signer: key, chainId: 11155111 }),
      getPrivyAccessToken,
    };
    const { app, server } = await setup({ wallet });
    await app.openSession();
    expect(getPrivyAccessToken).not.toHaveBeenCalled();
    const sent = server.sessions[0] as { headers: Record<string, string> };
    expect(sent.headers['PARADEX-PRIVY-ACCESS-TOKEN']).toBeUndefined();
  });

  test('places orders with the builder fee and reads fills and account info', async () => {
    const { app, requests } = await setup();
    const session = await app.openSession();
    await session.placeOrder({
      market: 'BTC-USD-PERP',
      side: 'BUY',
      type: 'LIMIT',
      size: '0.01',
      price: '60000',
    });
    await session.placeOrder({
      market: 'BTC-USD-PERP',
      side: 'SELL',
      type: 'MARKET',
      size: '0.01',
      builderFeeRate: '0.00080000',
    });
    const orders = requests('POST', '/v1/orders').map((r) =>
      JSON.parse(r.body ?? '{}'),
    );
    expect(orders.map((o) => [o.builder, o.builder_fee_rate])).toEqual([
      [BUILDER, '0.0005'],
      [BUILDER, '0.0008'],
    ]);

    const fills = await session.listFills({
      market: 'BTC-USD-PERP',
      pageSize: 50,
      cursor: 'c1',
    });
    expect(fills).toEqual({
      results: [{ id: 'f1', builder: BUILDER, builder_fee: '0.05' }],
      next: 'c2',
      prev: null,
    });
    const [fillReq] = requests('GET', '/v1/fills');
    expect(new URL(fillReq?.url ?? '').search).toBe(
      '?market=BTC-USD-PERP&cursor=c1&page_size=50',
    );
    await expect(session.listFills({ pageSize: 0 })).rejects.toThrow(
      /pageSize/,
    );

    expect(await session.listOpenOrders()).toEqual([]);
    expect(await session.accountInfo()).toMatchObject({
      onboarding_status: 'ONBOARDING',
      is_deployed: false,
    });
    await session.cancelOrder('o1');
    await session.cancelOrderByClientId('my id');
    await session.cancelAllOrders({ market: 'ETH-USD-PERP' });
    expect(
      countPaths(requests, 'DELETE', [
        '/v1/orders/o1',
        '/v1/orders/by_client_id/my%20id',
        '/v1/orders',
      ]),
    ).toEqual([1, 1, 1]);
    session.close();
  });

  test('restores the newest session that approves this builder', async () => {
    const { app } = await setup();
    const first = await app.openSession();
    const second = await app.openSession();
    const restored = await app.restoreSession();
    expect(restored?.session.key.publicKey).toBe(second.session.key.publicKey);
    expect(first.session.key.publicKey).not.toBe(second.session.key.publicKey);
    await app.forgetSession(second);
    await app.forgetSession(first);
    expect(await app.restoreSession()).toBeUndefined();
  });

  test('grants only trade by default', async () => {
    const { app, server } = await setup();
    await app.openSession();
    const sent = server.sessions[0] as {
      body: { grant: { scopes: string[] } };
    };
    expect(sent.body.grant.scopes).toEqual(['trade']);
  });

  test('grants trade:rfq when asked, and restores that session', async () => {
    const { app, server } = await setup();
    const rfq = await app.openSession({ scopes: ['trade', 'trade:rfq'] });
    const sent = server.sessions[0] as {
      body: { grant: { scopes: string[]; builder: { account: string } } };
    };
    expect(sent.body.grant.scopes).toEqual(['trade', 'trade:rfq']);
    expect(sent.body.grant.builder.account).toBe(BUILDER);

    const restored = await app.restoreSession({ scopes: ['trade:rfq'] });
    expect(restored?.session.key.publicKey).toBe(rfq.session.key.publicKey);
    expect(restored?.session.grant.scopes).toEqual(['trade', 'trade:rfq']);
    expect((await app.restoreSession())?.session.key.publicKey).toBe(
      rfq.session.key.publicKey,
    );
  });

  test('restoring with scopes skips a session without them', async () => {
    const { app } = await setup();
    const rfq = await app.openSession({ scopes: ['trade', 'trade:rfq'] });
    const plain = await app.openSession();
    expect((await app.restoreSession())?.session.key.publicKey).toBe(
      plain.session.key.publicKey,
    );
    expect(
      (await app.restoreSession({ scopes: ['trade:rfq'] }))?.session.key
        .publicKey,
    ).toBe(rfq.session.key.publicKey);
    await app.forgetSession(rfq);
    expect(await app.restoreSession({ scopes: ['trade:rfq'] })).toBeUndefined();
  });

  test('never restores a stored session without trade', async () => {
    const { app, storage } = await setup();
    await app.openSession({ scopes: ['trade', 'trade:rfq'] });
    // openSession refuses such a grant, but storage may hold one written
    // by other code.
    for (const record of await storage.list()) {
      if (record.grant == null) continue;
      await storage.put({
        ...record,
        grant: { ...record.grant, scopes: ['trade:rfq'] },
      });
    }
    expect(await app.restoreSession()).toBeUndefined();
    expect(await app.restoreSession({ scopes: ['trade:rfq'] })).toBeUndefined();
  });

  test.each([
    [['trade:rfq'], 'INVALID_FIELD'],
    [['trade', 'trade:block'], 'SCOPE_NOT_ALLOWED'],
    [['trade', 'account:settings'], 'SCOPE_NOT_ALLOWED'],
  ])('refuses scopes %j before the wallet prompt', async (scopes, code) => {
    const key = ethers.Wallet.createRandom();
    const base = walletFromEthers({ signer: key, chainId: 11155111 });
    const signTypedData = jest.fn(base.signTypedData);
    const { app, server } = await setup({
      wallet: { ...base, signTypedData },
    });
    await expect(
      // Plain JavaScript callers can pass any scope.
      app.openSession({ scopes: scopes as unknown as BuilderSessionScope[] }),
    ).rejects.toMatchObject({ code });
    expect(signTypedData).not.toHaveBeenCalled();
    expect(server.sessions).toHaveLength(0);
  });

  test('ignores a stored session for another builder', async () => {
    const { app, storage, transport } = await setup();
    await app.openSession();
    const other = track(
      await BuilderApp.connect({
        environment: 'testnet',
        wallet: app.wallet,
        builder: { account: '0xb2', feeRate: '0.0005' },
        config: configFactory(),
        storage,
        transport,
      }),
    );
    expect(await other.restoreSession()).toBeUndefined();
  });
});

function countPaths(
  requests: (method: string, path: string) => HttpRequest[],
  method: string,
  paths: string[],
): number[] {
  return paths.map((p) => requests(method, p).length);
}

describe('approvals', () => {
  test('approves the builder without a session, signed by the owner', async () => {
    const { app, key, server } = await setup();
    const approval = await app.approveBuilder({ ttlSeconds: 86400 });
    expect(approval).toMatchObject({ status: 'active', max_fee_rate: '0.001' });
    const body = server.approvals[0] as {
      approval: Record<string, any>;
      signature: string;
      signature_chain_id: number;
    };
    expect(body.approval.issuedAt).toBe(NOW);
    expect(body.approval.builder.expiresAt).toBe(NOW + 86400);
    expect(body.signature_chain_id).toBe(11155111);
    expect(body.approval.account).toBe(canonicalFelt(MAIN));
    expect(key.address).toMatch(/^0x/);
  });

  test('lists and revokes with one owner login', async () => {
    const { app, requests } = await setup();
    await app.listApprovals({ includeInactive: true });
    await app.revokeApproval();
    await app.revokeApproval('0xb2');
    expect(requests('POST', '/v2/auth')).toHaveLength(1);
    const [list] = requests('GET', '/v2/builders/approvals');
    expect(list?.url).toBe(
      `${API}/v2/builders/approvals?include_inactive=true`,
    );
    expect(list?.headers.Authorization).toMatch(/^Bearer /);
    expect(
      requests('DELETE', `/v2/builders/approvals/${BUILDER}`),
    ).toHaveLength(1);
    expect(requests('DELETE', '/v2/builders/approvals/0xb2')).toHaveLength(1);
    const siwe = Buffer.from(
      requests('POST', '/v2/auth')[0]?.headers['PARADEX-SIWE-MESSAGE'] ?? '',
      'base64',
    ).toString();
    expect(siwe.startsWith('app.testnet.paradex.trade wants you')).toBe(true);
  });

  test('an injected wallet is sent to the Paradex app unless the builder opts in', async () => {
    const key = ethers.Wallet.createRandom();
    const injected: ParadexWallet = {
      ...walletFromEthers({ signer: key, chainId: 11155111 }),
      kind: 'injected',
    };
    const { app, requests } = await setup({ wallet: injected });
    expect(app.canManageApprovals).toBe(false);
    expect(app.approvalsSettingsUrl).toBe(
      'https://app.testnet.paradex.trade/settings/builder-approvals',
    );
    const error: unknown = await app.listApprovals().catch((e: unknown) => e);
    expect(describeApiError(error).code).toBe('OWNER_LOGIN_NEEDS_PARADEX_APP');
    expect((error as Error).message).toMatch(/Listing and revoking approvals/);
    await expect(app.revokeApproval()).rejects.toBeInstanceOf(BuilderAppError);
    expect(requests('POST', '/v2/auth')).toHaveLength(0);

    const optedIn = await setup({
      wallet: injected,
      allowCrossSiteOwnerLogin: true,
    });
    expect(optedIn.app.canManageApprovals).toBe(true);
    await optedIn.app.listApprovals();
    expect(optedIn.requests('POST', '/v2/auth')).toHaveLength(1);
  });

  test('enables RFQ with the owner login it shares with approvals', async () => {
    const { app, requests } = await setup({
      server: {
        override: (req) =>
          req.method === 'POST' &&
          new URL(req.url).pathname === '/v1/account/paradigm/enable'
            ? {
                status: 200,
                body: {
                  account: MAIN,
                  subkey_public_key: '0x5b',
                  status: 'ENABLED',
                },
              }
            : undefined,
      },
    });
    await app.listApprovals();
    expect(await app.enableRfq()).toEqual({
      account: MAIN,
      subkey_public_key: '0x5b',
      status: 'ENABLED',
    });
    expect(await app.enableRfq()).toEqual(await app.enableRfq());
    expect(requests('POST', '/v2/auth')).toHaveLength(1);
    const enables = requests('POST', '/v1/account/paradigm/enable');
    expect(enables).toHaveLength(3);
    const [login] = requests('POST', '/v2/auth');
    expect(login?.headers['PARADEX-STARKNET-ACCOUNT']).toBe(
      canonicalFelt(MAIN),
    );
    expect(enables[0]?.headers.Authorization).toBe(
      `Bearer ${jwtFor(MAIN, NOW + 300)}`,
    );
    expect(enables[0]?.body).toBeUndefined();
  });

  test('enables RFQ on a sub-account with its own owner login', async () => {
    const SUB = '0x5ab';
    const { app, requests } = await setup({
      server: {
        override: (req) =>
          req.method === 'POST' && new URL(req.url).pathname === '/v2/auth'
            ? {
                status: 200,
                body: {
                  jwt_token: jwtFor(
                    req.headers['PARADEX-STARKNET-ACCOUNT'] ?? '',
                    NOW + 300,
                  ),
                },
              }
            : req.method === 'POST' &&
                req.url.endsWith('/v1/account/paradigm/enable')
              ? { status: 200, body: { account: SUB, status: 'ENABLED' } }
              : undefined,
      },
    });
    await app.enableRfq();
    await app.enableRfq({ account: '0x05AB' });
    const logins = requests('POST', '/v2/auth').map(
      (r) => r.headers['PARADEX-STARKNET-ACCOUNT'],
    );
    expect(logins).toEqual([canonicalFelt(MAIN), canonicalFelt(SUB)]);
    const enables = requests('POST', '/v1/account/paradigm/enable');
    expect(enables[1]?.headers.Authorization).toBe(
      `Bearer ${jwtFor(canonicalFelt(SUB), NOW + 300)}`,
    );
  });

  test('an injected wallet cannot enable RFQ unless the builder opts in', async () => {
    const key = ethers.Wallet.createRandom();
    const injected: ParadexWallet = {
      ...walletFromEthers({ signer: key, chainId: 11155111 }),
      kind: 'injected',
    };
    const enabled = (req: HttpRequest): HttpResponse | undefined =>
      req.method === 'POST' && req.url.endsWith('/v1/account/paradigm/enable')
        ? { status: 200, body: { account: MAIN, status: 'ENABLED' } }
        : undefined;
    const { app, requests } = await setup({
      wallet: injected,
      server: { override: enabled },
    });
    const error: unknown = await app.enableRfq().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BuilderAppError);
    expect(describeApiError(error).code).toBe('OWNER_LOGIN_NEEDS_PARADEX_APP');
    expect((error as Error).message).toMatch(/Enabling RFQ/);
    expect(requests('POST', '/v2/auth')).toHaveLength(0);
    expect(requests('POST', '/v1/account/paradigm/enable')).toHaveLength(0);

    const optedIn = await setup({
      wallet: injected,
      allowCrossSiteOwnerLogin: true,
      server: { override: enabled },
    });
    expect(await optedIn.app.enableRfq()).toEqual({
      account: MAIN,
      status: 'ENABLED',
    });
    expect(optedIn.requests('POST', '/v2/auth')).toHaveLength(1);
  });

  test('surfaces TOKEN_LIMIT_REACHED from enabling RFQ', async () => {
    const { app } = await setup({
      server: {
        override: (req) =>
          req.url.endsWith('/v1/account/paradigm/enable')
            ? {
                status: 400,
                body: {
                  error: 'TOKEN_LIMIT_REACHED',
                  message: 'subkey limit reached',
                },
              }
            : undefined,
      },
    });
    await expect(app.enableRfq()).rejects.toMatchObject({
      status: 400,
      code: 'TOKEN_LIMIT_REACHED',
    });
  });

  test('turns a missing approval in the response into INVALID_RESPONSE', async () => {
    const { app } = await setup({
      server: {
        override: (req) =>
          req.method === 'POST' && req.url.endsWith('/v2/builders/approvals')
            ? { status: 200, body: {} }
            : undefined,
      },
    });
    await expect(app.approveBuilder()).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  test('surfaces BUILDER_CODES_NOT_ENABLED', async () => {
    const { app } = await setup({
      server: {
        override: (req) =>
          req.method === 'POST' && req.url.endsWith('/v2/builders/approvals')
            ? {
                status: 403,
                body: { error: 'BUILDER_CODES_NOT_ENABLED', message: 'off' },
              }
            : undefined,
      },
    });
    await expect(app.approveBuilder()).rejects.toMatchObject({
      status: 403,
      code: 'BUILDER_CODES_NOT_ENABLED',
    });
  });
});

describe('onboarding, withdraw and stats', () => {
  test('onboard opens the account and re-reads it', async () => {
    const { app, server, requests } = await setup({
      server: { exists: false },
    });
    server.override = (req) => {
      if (req.url.endsWith('/v2/onboarding')) {
        server.exists = true;
        return { status: 200, body: '' };
      }
      return undefined;
    };
    expect(await app.onboard({ referralCode: 'r' })).toEqual({
      address: canonicalFelt(MAIN),
      exists: true,
    });
    expect(requests('GET', '/v1/onboarding')).toHaveLength(2);
  });

  test('withdraws through StarkGate to the owner by default', async () => {
    const withdraw = jest.fn(async () => ({ hash: '0xtx' as const }));
    const create = jest.spyOn(EvmOwnerClient, 'create').mockResolvedValue({
      getReceivableAmount: async () => ({
        receivableAmount: '9.9',
        receivableAmountChain: '9900000',
        socializedLossFactor: '0.01',
      }),
      withdraw,
    } as unknown as EvmOwnerClient);
    try {
      const { app } = await setup();
      expect(await app.withdraw({ amount: '10' })).toEqual({ hash: '0xtx' });
      await app.withdraw({ amount: '1', bridgeCall: [] });
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        accountAddress: canonicalFelt(MAIN),
      });
      const [token, amount, call] = withdraw.mock.calls[0] as unknown as [
        string,
        string,
        { entrypoint: string; calldata: string[] },
      ];
      expect([token, amount, call.entrypoint]).toEqual([
        'USDC',
        '10',
        'initiate_token_withdraw',
      ]);
      expect(call.calldata[1]).toBe(app.ownerAddress);
      expect(BigInt(call.calldata[2] ?? '0')).toBe(9900000n);
    } finally {
      create.mockRestore();
    }
  });

  test('reads builder stats and the leaderboard', async () => {
    const { app, requests } = await setup({
      server: {
        override: (req) =>
          req.url.includes('/v1/builders/')
            ? { status: 200, body: { results: [{ window: '7d' }] } }
            : undefined,
      },
    });
    expect(await app.builderStats()).toEqual([{ window: '7d' }]);
    await app.leaderboard('30d');
    expect(requests('GET', `/v1/builders/${BUILDER}/stats`)).toHaveLength(1);
    expect(requests('GET', '/v1/builders/leaderboard')[0]?.url).toBe(
      `${API}/v1/builders/leaderboard?window=30d`,
    );
  });
});

describe('estimateBuilderFee', () => {
  test('0.5 BTC at 100,000 with a 5 bps fee is 25 USDC', async () => {
    expect(
      estimateBuilderFee({ size: '0.5', price: '100000', feeRate: '0.0005' }),
    ).toBe('25');
    const { app } = await setup();
    expect(app.estimateFee('0.5', '100000')).toBe('25');
    expect(app.estimateFee('0.5', '100000', '0.001')).toBe('50');
  });

  test('rounds up to 8 places and refuses bad input', () => {
    expect(
      estimateBuilderFee({
        size: '0.001',
        price: '1.23456789',
        feeRate: '0.0005',
      }),
    ).toBe('0.00000062');
    expect(() =>
      estimateBuilderFee({ size: '-1', price: '1', feeRate: '0.0005' }),
    ).toThrow(/non-negative/);
    expect(() =>
      estimateBuilderFee({ size: 'x', price: '1', feeRate: '0.0005' }),
    ).toThrow(/non-negative/);
  });
});

describe('restoring sessions', () => {
  test('skips and deletes a session the server reports revoked', async () => {
    const { app, server, storage } = await setup();
    const older = await app.openSession();
    const newer = await app.openSession();
    server.revoked.add(newer.session.grantId);
    const restored = await app.restoreSession();
    expect(restored?.session.grantId).toBe(older.session.grantId);
    expect(await storage.get(newer.session.key.publicKey)).toBeUndefined();
  });

  test('a revoked session is never restored again', async () => {
    const { app, storage } = await setup();
    const session = await app.openSession();
    await session.revoke();
    // Deleting the key is fire-and-forget; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await storage.get(session.session.key.publicKey)).toBeUndefined();
    expect(await app.restoreSession()).toBeUndefined();
  });

  test('keeps a session whose status cannot be read', async () => {
    const { app, server } = await setup();
    const session = await app.openSession();
    server.override = (req) =>
      req.url.endsWith('/status') ? { status: 503, body: '' } : undefined;
    expect((await app.restoreSession())?.session.grantId).toBe(
      session.session.grantId,
    );
  });

  test('skips a session whose ceiling is under the fee rate', async () => {
    const { app, storage, transport } = await setup();
    await app.openSession(); // ceiling 0.001
    const pricier = track(
      await BuilderApp.connect({
        environment: 'testnet',
        wallet: app.wallet,
        builder: { account: BUILDER, feeRate: '0.002' },
        config: configFactory(),
        storage,
        transport,
      }),
    );
    expect(await pricier.restoreSession()).toBeUndefined();
  });

  test('refuses a fee above the session ceiling or an order it cannot sign', async () => {
    const { app, requests } = await setup();
    const session = await app.openSession();
    const order = {
      market: 'BTC-USD-PERP',
      side: 'BUY',
      type: 'MARKET',
      size: '0.01',
    } as const;
    const error = await session
      .placeOrder({ ...order, builderFeeRate: '0.0011' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BuilderAppError);
    expect((error as Error).message).toMatch(
      /above the session's approved 0.001/,
    );
    expect(describeApiError(error)).toMatchObject({
      code: 'BUILDER_FEE_RATE_OVER_APPROVAL',
      hint: expect.stringMatching(/approved\. Reason: .*0\.0011.*0\.001/),
    });

    const invalid: ReadonlyArray<Partial<BuilderOrder>> = [
      { size: 'abc' },
      { type: 'LIMIT' },
      { type: 'LIMIT', price: '-1' },
      { builderFeeRate: 'abc' },
      { builderFeeRate: '0' },
    ];
    for (const override of invalid) {
      const bad = await session
        .placeOrder({ ...order, ...override })
        .catch((e: unknown) => e);
      expect(describeApiError(bad)).toMatchObject({
        code: 'INVALID_ORDER',
        hint: (bad as Error).message,
      });
      // The signing error it wraps, with its stack.
      expect((bad as { cause?: unknown }).cause).toBeInstanceOf(Error);
    }
    expect(requests('POST', '/v1/orders')).toHaveLength(0);
  });

  test('lists order history with its filters', async () => {
    const { app, requests, server } = await setup();
    server.override = (req) =>
      req.url.includes('/v1/orders-history')
        ? { status: 200, body: { results: [], next: null, prev: null } }
        : undefined;
    const session = await app.openSession();
    await session.listOrdersHistory({
      market: 'BTC-USD-PERP',
      status: 'CLOSED',
      side: 'BUY',
      clientId: 'c1',
      startAt: 1,
    });
    const [req] = requests('GET', '/v1/orders-history');
    expect(new URL(req?.url ?? '').search).toBe(
      '?market=BTC-USD-PERP&start_at=1&side=BUY&status=CLOSED&client_id=c1',
    );
  });
});
