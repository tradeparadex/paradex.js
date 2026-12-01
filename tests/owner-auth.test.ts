import { ethers } from 'ethers';

import { OwnerAuth } from '../src/owner-auth';
import type { HttpRequest, HttpResponse } from '../src/session-transport';
import { walletFromEthers, type ParadexWallet } from '../src/wallet';

import { jwtFor, MAIN, mockTransport } from './mocks/session';

const NOW = 1764633600;

interface Setup {
  auth: OwnerAuth;
  key: ethers.HDNodeWallet;
  transport: jest.Mock<Promise<HttpResponse>, [HttpRequest]>;
  advance: (seconds: number) => void;
}

function firstRequest(
  transport: jest.Mock<Promise<HttpResponse>, [HttpRequest]>,
): HttpRequest {
  const req = transport.mock.calls[0]?.[0];
  if (req == null) throw new Error('no request sent');
  return req;
}

function setup(
  respond: (req: HttpRequest) => HttpResponse,
  wallet?: ParadexWallet,
): Setup {
  const key = ethers.Wallet.createRandom();
  const w = wallet ?? walletFromEthers({ signer: key, chainId: 11155111 });
  const transport = mockTransport(respond);
  let now = NOW;
  const auth = new OwnerAuth({
    wallet: w,
    apiUrl: 'https://api.testnet.paradex.trade',
    siweDomain: 'app.testnet.paradex.trade',
    ethereumChainId: 11155111,
    transport,
    now: () => now,
  });
  return {
    auth,
    key,
    transport,
    advance: (s: number) => {
      now += s;
    },
  };
}

function siwe(req: HttpRequest): string {
  return Buffer.from(
    req.headers['PARADEX-SIWE-MESSAGE'] ?? '',
    'base64',
  ).toString();
}

describe('OwnerAuth.login', () => {
  test('signs SIWE "Paradex Auth" and caches the token until near expiry', async () => {
    const { auth, key, transport, advance } = setup(() => ({
      status: 200,
      body: { jwt_token: jwtFor(MAIN, NOW + 300) },
    }));
    const token = await auth.login(MAIN);
    expect(await auth.login(MAIN)).toBe(token);
    expect(transport).toHaveBeenCalledTimes(1);

    const req = firstRequest(transport);
    expect(req.method).toBe('POST');
    expect(req.url).toBe(
      'https://api.testnet.paradex.trade/v2/auth?token_usage=interactive',
    );
    expect(req.headers['PARADEX-STARKNET-ACCOUNT']).toBe(MAIN);
    const message = siwe(req);
    expect(message).toContain(
      `app.testnet.paradex.trade wants you to sign in with your Ethereum account:\n${key.address}\n\nParadex Auth\n`,
    );
    expect(message).toContain('Chain ID: 11155111');
    expect(message).toContain('Expiration Time: 2025-12-02T00:05:00Z');
    expect(
      ethers.verifyMessage(message, req.headers['PARADEX-EVM-SIGNATURE'] ?? ''),
    ).toBe(key.address);

    advance(271);
    await auth.login(MAIN);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  test('shares one prompt between concurrent callers', async () => {
    const { auth, transport } = setup(() => ({
      status: 200,
      body: { jwt_token: jwtFor(MAIN, NOW + 300) },
    }));
    await Promise.all([auth.login(MAIN), auth.login(MAIN)]);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('throws the API error and a missing token', async () => {
    const refused = setup(() => ({
      status: 401,
      body: { error: 'EVM_SIGNATURE_VERIFICATION_FAILED', message: 'domain' },
    }));
    await expect(refused.auth.login(MAIN)).rejects.toMatchObject({
      status: 401,
      code: 'EVM_SIGNATURE_VERIFICATION_FAILED',
    });
    const empty = setup(() => ({ status: 200, body: {} }));
    await expect(empty.auth.login(MAIN)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  test('refuses a wallet that signs something else before sending', async () => {
    const key = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const wallet: ParadexWallet = {
      ...walletFromEthers({ signer: key, chainId: 1 }),
      signMessage: async (m) => await other.signMessage(m),
    };
    const { auth, transport } = setup(
      () => ({ status: 200, body: {} }),
      wallet,
    );
    await expect(auth.login(MAIN)).rejects.toThrow(/recovers to/);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('OwnerAuth.onboard', () => {
  test('sends SIWE "Paradex Onboarding", the public key and referral fields', async () => {
    const { auth, key, transport } = setup(() => ({ status: 200, body: '' }));
    await auth.onboard(MAIN, {
      referralCode: 'friend',
      marketingCode: 'launch:abc',
      utm: { source: 'x', campaign: 'y' },
    });
    const req = firstRequest(transport);
    expect(req.url).toBe('https://api.testnet.paradex.trade/v2/onboarding');
    expect(siwe(req)).toContain('\n\nParadex Onboarding\n');
    expect(siwe(req)).not.toContain('Expiration Time');
    expect(req.headers['PARADEX-PRIVY-ACCESS-TOKEN']).toBeUndefined();
    expect(JSON.parse(req.body ?? '{}')).toEqual({
      public_key: key.signingKey.publicKey,
      referral_code: 'friend',
      marketing_code: 'launch:abc',
      utm: { source: 'x', campaign: 'y' },
    });
  });

  test('sends a Privy wallet access token', async () => {
    const key = ethers.Wallet.createRandom();
    const wallet: ParadexWallet = {
      ...walletFromEthers({ signer: key, chainId: 1 }),
      kind: 'privy',
      getPrivyAccessToken: async () => 'privy-1',
    };
    const { auth, transport } = setup(
      () => ({ status: 200, body: '' }),
      wallet,
    );
    await auth.onboard(MAIN);
    const req = firstRequest(transport);
    expect(req.headers['PARADEX-PRIVY-ACCESS-TOKEN']).toBe('privy-1');
    expect(JSON.parse(req.body ?? '{}')).toEqual({
      public_key: key.signingKey.publicKey,
    });
  });

  test('throws the rate limit as an API error', async () => {
    const { auth } = setup(() => ({
      status: 429,
      body: { error: 'ONBOARDING_RATE_LIMITED', message: 'later' },
    }));
    await expect(auth.onboard(MAIN)).rejects.toMatchObject({
      status: 429,
      code: 'ONBOARDING_RATE_LIMITED',
    });
  });
});
