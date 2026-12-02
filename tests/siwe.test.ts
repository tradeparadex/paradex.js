import { ethers } from 'ethers';

import {
  base64Ascii,
  buildSiweMessage,
  checksumAddress,
  recoverPersonalSignPublicKey,
  siweNonce,
} from '../src/siwe';

describe('checksumAddress', () => {
  test('matches the EIP-55 vectors', () => {
    for (const address of [
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
      '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    ]) {
      expect(checksumAddress(address.toLowerCase())).toBe(address);
    }
  });

  test('refuses a non-address', () => {
    expect(() => checksumAddress('0x1234')).toThrow(/20-byte/);
  });
});

describe('buildSiweMessage', () => {
  test('formats an ERC-4361 message', () => {
    const message = buildSiweMessage({
      domain: 'app.testnet.paradex.trade',
      address: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
      statement: 'Paradex Auth',
      chainId: 11155111,
      nonce: 'abcdef0123456789abcdef0123456789',
      issuedAt: 1764633600,
      expirationTime: 1764633900,
    });
    expect(message).toBe(
      [
        'app.testnet.paradex.trade wants you to sign in with your Ethereum account:',
        '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
        '',
        'Paradex Auth',
        '',
        'URI: https://app.testnet.paradex.trade',
        'Version: 1',
        'Chain ID: 11155111',
        'Nonce: abcdef0123456789abcdef0123456789',
        'Issued At: 2025-12-02T00:00:00Z',
        'Expiration Time: 2025-12-02T00:05:00Z',
      ].join('\n'),
    );
  });

  test('leaves out the expiry when none is given', () => {
    const message = buildSiweMessage({
      domain: 'app.paradex.trade',
      address: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
      statement: 'Paradex Onboarding',
      chainId: 1,
      nonce: siweNonce(),
      issuedAt: 1764633600,
    });
    expect(message).not.toContain('Expiration Time');
  });

  test('refuses a domain with a path and a short nonce', () => {
    const base = {
      domain: 'app.paradex.trade',
      address: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
      statement: 'Paradex Auth',
      chainId: 1,
      nonce: siweNonce(),
      issuedAt: 1,
    };
    expect(() =>
      buildSiweMessage({ ...base, domain: 'evil.example/app.paradex.trade' }),
    ).toThrow(/host name/);
    expect(() => buildSiweMessage({ ...base, nonce: 'abc' })).toThrow(/nonce/);
  });
});

test('siweNonce is 32 hex characters and random', () => {
  const a = siweNonce();
  expect(a).toMatch(/^[0-9a-f]{32}$/);
  expect(siweNonce()).not.toBe(a);
});

test('base64Ascii encodes ASCII and refuses anything else', () => {
  expect(base64Ascii('a\nb')).toBe(Buffer.from('a\nb').toString('base64'));
  expect(() => base64Ascii('é')).toThrow(/ASCII/);
});

describe('recoverPersonalSignPublicKey', () => {
  test("recovers the signer's uncompressed key", async () => {
    const wallet = ethers.Wallet.createRandom();
    const signature = await wallet.signMessage('hello');
    expect(
      recoverPersonalSignPublicKey('hello', signature, wallet.address),
    ).toBe(wallet.signingKey.publicKey);
  });

  test('refuses another signer and a contract signature', async () => {
    const wallet = ethers.Wallet.createRandom();
    const signature = await wallet.signMessage('hello');
    expect(() =>
      recoverPersonalSignPublicKey(
        'hello',
        signature,
        ethers.Wallet.createRandom().address,
      ),
    ).toThrow(/recovers to/);
    expect(() =>
      recoverPersonalSignPublicKey('hello', `${signature}00`, wallet.address),
    ).toThrow(/65-byte/);
  });
});
