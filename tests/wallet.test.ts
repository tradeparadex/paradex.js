import { ethers } from 'ethers';

import type { Eip712TypedData } from '../src/eip712';
import {
  walletEvmOwnerSigner,
  walletFromEip1193,
  walletFromEthers,
  walletFromPrivy,
  walletOwnerSigner,
  WalletRejectedError,
} from '../src/wallet';

const TYPED: Eip712TypedData = {
  domain: { name: 'Paradex Session', version: '1', chainId: 11155111 },
  primaryType: 'Ping',
  types: { Ping: [{ name: 'value', type: 'string' }] },
  message: { value: 'x' },
};

function provider(
  handler: (method: string, params?: readonly unknown[]) => unknown,
): { request: jest.Mock } {
  return {
    request: jest.fn(
      async ({
        method,
        params,
      }: {
        method: string;
        params?: readonly unknown[];
      }) => handler(method, params),
    ),
  };
}

describe('walletFromEip1193', () => {
  test('connects, reads the chain and signs typed data and text', async () => {
    const p = provider((method) => {
      if (method === 'eth_requestAccounts') return ['0x' + '1'.repeat(40)];
      if (method === 'eth_chainId') return '0xaa36a7';
      return '0xsig';
    });
    const wallet = walletFromEip1193({ provider: p });
    expect(wallet.kind).toBe('injected');
    expect(await wallet.getAddress()).toBe('0x' + '1'.repeat(40));
    await wallet.getAddress();
    expect(await wallet.getChainId()).toBe(11155111);
    await wallet.signTypedData(TYPED);
    await wallet.signMessage('hi');
    await wallet.signMessage(new Uint8Array([0xab, 0x01]));
    const calls = p.request.mock.calls.map(([c]) => c);
    // The address is requested once and reused.
    expect(
      calls.filter((c) => c.method === 'eth_requestAccounts'),
    ).toHaveLength(1);
    const typed = calls.find((c) => c.method === 'eth_signTypedData_v4');
    expect(
      JSON.parse(String(typed?.params[1])).types.EIP712Domain,
    ).toHaveLength(3);
    const signs = calls.filter((c) => c.method === 'personal_sign');
    expect(signs.map((c) => c.params)).toEqual([
      ['0x6869', '0x' + '1'.repeat(40)],
      ['0xab01', '0x' + '1'.repeat(40)],
    ]);
  });

  test('turns a user rejection into WalletRejectedError', async () => {
    const p = provider(() => {
      throw Object.assign(new Error('User rejected'), { code: 4001 });
    });
    const wallet = walletFromEip1193({
      provider: p,
      address: '0x' + '2'.repeat(40),
    });
    await expect(wallet.signMessage('x')).rejects.toBeInstanceOf(
      WalletRejectedError,
    );
  });

  test('refuses a bad address, a bad chain id and a non-string signature', async () => {
    expect(() =>
      walletFromEip1193({ provider: provider(() => null), address: '0x12' }),
    ).toThrow(/20-byte/);
    const wallet = walletFromEip1193({
      provider: provider((m) => (m === 'eth_chainId' ? 'nope' : 1)),
      address: '0x' + '2'.repeat(40),
    });
    await expect(wallet.getChainId()).rejects.toThrow(/chain id/);
    await expect(wallet.signMessage('x')).rejects.toThrow(/non-string/);
  });
});

describe('walletFromPrivy', () => {
  test('passes the access token on, and none for an empty one', async () => {
    const p = provider(() => '0xsig');
    const tokens = ['privy-token', null];
    const wallet = walletFromPrivy({
      provider: p,
      address: '0x' + '3'.repeat(40),
      getAccessToken: async () => tokens.shift() ?? null,
    });
    expect(wallet.kind).toBe('privy');
    expect(await wallet.getPrivyAccessToken?.()).toBe('privy-token');
    expect(await wallet.getPrivyAccessToken?.()).toBeUndefined();
  });
});

describe('walletFromEthers', () => {
  test('signs typed data and messages that recover to the key', async () => {
    const key = ethers.Wallet.createRandom();
    const wallet = walletFromEthers({ signer: key, chainId: 11155111 });
    expect(await wallet.getChainId()).toBe(11155111);
    const sig = await wallet.signTypedData(TYPED);
    expect(
      ethers.verifyTypedData(
        TYPED.domain,
        TYPED.types as Record<string, ethers.TypedDataField[]>,
        TYPED.message,
        sig,
      ),
    ).toBe(key.address);
    const bytes = new Uint8Array(32).fill(7);
    const evm = walletEvmOwnerSigner(wallet);
    expect(ethers.verifyMessage(bytes, await evm.signMessage(bytes))).toBe(
      key.address,
    );
    const owner = walletOwnerSigner(wallet);
    expect(await owner.getAddress?.()).toBe(key.address);
  });

  test('needs a chain id without a provider', async () => {
    const wallet = walletFromEthers({ signer: ethers.Wallet.createRandom() });
    await expect(wallet.getChainId()).rejects.toThrow(/chainId/);
  });
});

test('refuses to sign after the user switches wallet accounts', async () => {
  let current = '0x' + '1'.repeat(40);
  const p = provider((method) => {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') {
      return [current];
    }
    return '0xsig';
  });
  const wallet = walletFromEip1193({ provider: p });
  expect(await wallet.signMessage('x')).toBe('0xsig');
  current = '0x' + '2'.repeat(40);
  await expect(wallet.signMessage('x')).rejects.toThrow(/switched/);
  await expect(wallet.signTypedData(TYPED)).rejects.toThrow(/switched/);
});

test('signs for a chosen account that is not the selected one', async () => {
  const chosen = '0x' + '2'.repeat(40);
  let allowed = ['0x' + '1'.repeat(40), chosen];
  const p = provider((method) =>
    method === 'eth_accounts' ? allowed : '0xsig',
  );
  const wallet = walletFromEip1193({ provider: p, address: chosen });
  expect(await wallet.signMessage('x')).toBe('0xsig');
  allowed = ['0x' + '1'.repeat(40)];
  await expect(wallet.signMessage('x')).rejects.toThrow(/switched away/);
});
