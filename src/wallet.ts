import type { ethers } from 'ethers';

import { toEthSignTypedDataV4, type Eip712TypedData } from './eip712.js';
import type { EvmOwnerSigner } from './evm-owner-signer.js';
import type {
  Eip1193Provider,
  SessionOwnerSigner,
} from './session-owner-signer.js';
import type { Hex } from './types.js';

/**
 * The user's EVM wallet, as a builder app holds it: an injected wallet
 * (MetaMask, Rabby, …), a Privy embedded wallet, or a key in Node.
 *
 * One wallet signs everything the builder flow needs: the session grant and
 * builder approvals (EIP-712), the owner login and onboarding messages (SIWE,
 * EIP-191 text) and withdrawals (EIP-191 over a transaction hash's bytes).
 * Only EOAs are supported: every signature must be 65 bytes.
 *
 * @experimental
 */
export interface ParadexWallet {
  readonly kind: 'injected' | 'privy' | 'local';
  /** The wallet's address. */
  getAddress: () => Promise<string>;
  /** The chain the wallet is on; it becomes `signature_chain_id`. */
  getChainId: () => Promise<number>;
  /** `eth_signTypedData_v4`. Returns a 65-byte `r‖s‖v` hex signature. */
  signTypedData: (typedData: Eip712TypedData) => Promise<string>;
  /**
   * EIP-191 `personal_sign`. A string is signed as UTF-8 text, a
   * `Uint8Array` as raw bytes.
   */
  signMessage: (message: string | Uint8Array) => Promise<string>;
  /**
   * A Privy access token for this wallet's user, sent as
   * `PARADEX-PRIVY-ACCESS-TOKEN` when a new account is opened, so a verified
   * Privy user skips the minimum-balance check. Only Privy wallets have it.
   */
  getPrivyAccessToken?: () => Promise<string | undefined>;
}

/** Error a wallet raises when the user rejects a prompt (EIP-1193 `4001`). */
export class WalletRejectedError extends Error {
  readonly walletError: unknown;
  constructor(cause: unknown) {
    super('The user rejected the wallet request');
    this.name = 'WalletRejectedError';
    this.walletError = cause;
  }
}

function isUserRejection(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 4001 || code === 'ACTION_REJECTED';
}

async function walletCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isUserRejection(error)) throw new WalletRejectedError(error);
    throw error;
  }
}

export function parseChainId(value: unknown): number {
  let n = Number.NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'bigint') n = Number(value);
  else if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value))
    n = Number(BigInt(value));
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Wallet returned an invalid chain id: ${String(value)}`);
  }
  return n;
}

function assertAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error('Wallet address must be a 0x-prefixed 20-byte address');
  }
  return address;
}

function asSignature(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Wallet returned a non-string signature');
  }
  return value;
}

export function bytesToHex(bytes: Uint8Array): Hex {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function messageHex(message: string | Uint8Array): Hex {
  return bytesToHex(
    typeof message === 'string' ? new TextEncoder().encode(message) : message,
  );
}

export interface WalletFromEip1193Params {
  readonly provider: Eip1193Provider;
  /** Defaults to the wallet's first account (`eth_requestAccounts`). */
  readonly address?: string;
}

function eip1193Wallet(
  kind: ParadexWallet['kind'],
  { provider, address }: WalletFromEip1193Params,
): ParadexWallet {
  let resolved: string | undefined =
    address != null ? assertAddress(address) : undefined;
  const getAddress = async (): Promise<string> => {
    if (resolved != null) return resolved;
    const accounts = await walletCall(
      async () => await provider.request({ method: 'eth_requestAccounts' }),
    );
    const first = Array.isArray(accounts) ? accounts[0] : undefined;
    if (typeof first !== 'string')
      throw new Error('Wallet returned no accounts');
    resolved = assertAddress(first);
    return resolved;
  };
  // A wallet the user switched to another account would sign for that
  // account (or refuse `from`): fail with a clear error instead.
  const signer = async (): Promise<string> => {
    const from = await getAddress();
    // A provider that cannot answer leaves the check to the wallet itself.
    const accounts = await provider
      .request({ method: 'eth_accounts' })
      .catch(() => undefined);
    if (!Array.isArray(accounts) || accounts.length === 0) return from;
    const allowed = accounts.filter((a): a is string => typeof a === 'string');
    // Without a chosen address the wallet follows its selected account, so
    // it must still be selected. A chosen address only has to stay allowed.
    const ok =
      address == null
        ? allowed[0]?.toLowerCase() === from.toLowerCase()
        : allowed.some((a) => a.toLowerCase() === from.toLowerCase());
    if (!ok) {
      throw new Error(
        `The wallet switched away from ${from} (now ${allowed[0] ?? 'none'}); connect again`,
      );
    }
    return from;
  };
  return {
    kind,
    getAddress,
    getChainId: async () =>
      parseChainId(await provider.request({ method: 'eth_chainId' })),
    signTypedData: async (typedData) => {
      const from = await signer();
      return asSignature(
        await walletCall(
          async () =>
            await provider.request({
              method: 'eth_signTypedData_v4',
              params: [from, toEthSignTypedDataV4(typedData)],
            }),
        ),
      );
    },
    signMessage: async (message) => {
      const from = await signer();
      return asSignature(
        await walletCall(
          async () =>
            await provider.request({
              method: 'personal_sign',
              params: [messageHex(message), from],
            }),
        ),
      );
    },
  };
}

/** An injected wallet (`window.ethereum`) or any EIP-1193 provider. */
export function walletFromEip1193(
  params: WalletFromEip1193Params,
): ParadexWallet {
  return eip1193Wallet('injected', params);
}

export interface WalletFromPrivyParams {
  /** `await privyWallet.getEthereumProvider()`. */
  readonly provider: Eip1193Provider;
  /** `privyWallet.address`. */
  readonly address: string;
  /** `getAccessToken` from `usePrivy()`. */
  readonly getAccessToken: () => Promise<string | null | undefined>;
}

/**
 * A Privy embedded wallet. Signing goes through its EIP-1193 provider; its
 * access token lets a new account skip the minimum-balance check.
 */
export function walletFromPrivy({
  provider,
  address,
  getAccessToken,
}: WalletFromPrivyParams): ParadexWallet {
  return {
    ...eip1193Wallet('privy', { provider, address }),
    getPrivyAccessToken: async () => {
      const token = await getAccessToken();
      return token != null && token !== '' ? token : undefined;
    },
  };
}

export interface WalletFromEthersParams {
  /** An ethers v6 signer, e.g. `new ethers.Wallet(key)`. */
  readonly signer: ethers.Signer;
  /**
   * The chain to sign for. Defaults to the signer's provider network; a
   * signer without a provider needs it.
   */
  readonly chainId?: number;
}

/** An ethers v6 signer: a key in Node scripts, tests and bots. */
export function walletFromEthers({
  signer,
  chainId,
}: WalletFromEthersParams): ParadexWallet {
  return {
    kind: 'local',
    getAddress: async () => assertAddress(await signer.getAddress()),
    getChainId: async () => {
      if (chainId != null) return parseChainId(chainId);
      const network = await signer.provider?.getNetwork();
      if (network == null) {
        throw new Error('Pass chainId for a signer without a provider');
      }
      return parseChainId(network.chainId);
    },
    signTypedData: async ({ domain, types, message }) =>
      await signer.signTypedData(
        domain,
        types as Record<string, ethers.TypedDataField[]>,
        message,
      ),
    signMessage: async (message) => await signer.signMessage(message),
  };
}

/** The wallet as the session connector's owner signer. */
export function walletOwnerSigner(wallet: ParadexWallet): SessionOwnerSigner {
  return {
    getChainId: wallet.getChainId,
    getAddress: wallet.getAddress,
    signTypedData: async ({ typedData }) =>
      await wallet.signTypedData(typedData),
  };
}

/** The wallet as an EVM-owned account's transaction signer. */
export function walletEvmOwnerSigner(wallet: ParadexWallet): EvmOwnerSigner {
  return {
    getAddress: wallet.getAddress,
    signMessage: async (message) => await wallet.signMessage(message),
  };
}
