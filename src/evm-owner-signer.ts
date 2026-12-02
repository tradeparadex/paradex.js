import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import type { ethers } from 'ethers';
import * as Starknet from 'starknet';

import type { Eip1193Provider } from './session-owner-signer.js';
import type { Hex } from './types.js';

/**
 * The EVM wallet that owns an EVM-owned (EIP-191) Paradex account.
 *
 * The account contract (Argent v0.5, `Eip191` owner) accepts a transaction
 * when the owner wallet `personal_sign`s its 32-byte Starknet transaction
 * hash, so this is all the SDK needs from the wallet. No Stark key is
 * derived or used.
 *
 * Adapters: {@link evmOwnerSignerFromEthers}, {@link evmOwnerSignerFromViem},
 * {@link evmOwnerSignerFromEip1193}. A custom signer (an MPC or embedded
 * wallet API) must sign the 32 bytes as bytes, not their hex spelling as
 * text.
 */
export interface EvmOwnerSigner {
  /** The owner wallet's address. */
  readonly getAddress: () => Promise<string>;
  /**
   * EIP-191 `personal_sign` over `message`, the 32 raw bytes of the
   * transaction hash: the wallet signs
   * `keccak256("\x19Ethereum Signed Message:\n32" ‖ message)`.
   * Must return a 65-byte `r‖s‖v` hex signature.
   */
  readonly signMessage: (message: Uint8Array) => Promise<string>;
}

/** Uses an ethers v6 `Signer` (e.g. `Wallet`, `BrowserProvider.getSigner()`). */
export function evmOwnerSignerFromEthers(
  signer: ethers.Signer,
): EvmOwnerSigner {
  return {
    getAddress: async () => await signer.getAddress(),
    // A Uint8Array is signed as bytes; a string would be signed as UTF-8.
    signMessage: async (message) => await signer.signMessage(message),
  };
}

/** The subset of a viem `WalletClient` (or `LocalAccount`) used here. */
export interface ViemMessageSigner {
  readonly signMessage: (args: {
    // viem takes an `Account` or an address here.
    readonly account?: any;
    readonly message: { readonly raw: Hex };
  }) => Promise<string>;
}

export interface EvmOwnerSignerFromViemParams {
  /** A viem `WalletClient`, or a `LocalAccount` such as `privateKeyToAccount`. */
  readonly client: ViemMessageSigner;
  /** The owner wallet address, or the viem `Account` to sign with. */
  readonly account: string | { readonly address: string };
}

/** Uses a viem `WalletClient` or `LocalAccount`. */
export function evmOwnerSignerFromViem({
  client,
  account,
}: EvmOwnerSignerFromViemParams): EvmOwnerSigner {
  const address = typeof account === 'string' ? account : account.address;
  return {
    getAddress: async () => address,
    signMessage: async (message) =>
      await client.signMessage({
        account,
        message: { raw: bytesToHex(message) },
      }),
  };
}

export interface EvmOwnerSignerFromEip1193Params {
  readonly provider: Eip1193Provider;
  /** The owner wallet address. Defaults to the wallet's first account. */
  readonly address?: string;
}

/**
 * Uses an injected wallet (`window.ethereum`), a Privy embedded wallet's
 * EIP-1193 provider, or any other EIP-1193 provider, via `personal_sign`.
 */
export function evmOwnerSignerFromEip1193({
  provider,
  address,
}: EvmOwnerSignerFromEip1193Params): EvmOwnerSigner {
  const getAddress = async (): Promise<string> => {
    if (address != null) return address;
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    const first = Array.isArray(accounts) ? accounts[0] : undefined;
    if (typeof first !== 'string') {
      throw new Error('Wallet returned no accounts');
    }
    return first;
  };
  return {
    getAddress,
    signMessage: async (message) => {
      const signature = await provider.request({
        method: 'personal_sign',
        params: [bytesToHex(message), await getAddress()],
      });
      if (typeof signature !== 'string') {
        throw new Error('Wallet returned a non-string signature');
      }
      return signature;
    },
  };
}

/**
 * A Starknet `SignerInterface` for an Argent v0.5 account whose owner is an
 * `Eip191` signer. Signs invoke transactions only.
 *
 * Each signature is checked to recover to `ownerAddress` before it is
 * returned, so a wallet that signs the wrong bytes fails here with a clear
 * error instead of as an on-chain validation failure.
 *
 * @internal Use `Client.fromEvmOwner()`.
 */
export function createEip191StarknetSigner(
  owner: EvmOwnerSigner,
  ownerAddress: string,
): Starknet.SignerInterface {
  const unsupported = (what: string) => async (): Promise<never> => {
    throw new Error(`EVM owner signer cannot sign ${what}`);
  };
  return {
    getPubKey: async () => '0x0',
    signMessage: unsupported('Starknet typed data'),
    signDeployAccountTransaction: unsupported('deploy account transactions'),
    signDeclareTransaction: unsupported('declare transactions'),
    async signTransaction(transactions, details) {
      if (!('resourceBounds' in details)) {
        throw new Error('EVM owner signer signs V3 transactions only');
      }
      const compiledCalldata = Starknet.transaction.getExecuteCalldata(
        transactions,
        details.cairoVersion,
      );
      const txHash = Starknet.hash.calculateInvokeTransactionHash({
        senderAddress: details.walletAddress,
        version: details.version,
        compiledCalldata,
        chainId: details.chainId,
        nonce: details.nonce,
        accountDeploymentData: details.accountDeploymentData,
        nonceDataAvailabilityMode: Starknet.stark.intDAM(
          details.nonceDataAvailabilityMode,
        ),
        feeDataAvailabilityMode: Starknet.stark.intDAM(
          details.feeDataAvailabilityMode,
        ),
        resourceBounds: details.resourceBounds,
        tip: details.tip,
        paymasterData: details.paymasterData,
      });
      const signature = await owner.signMessage(txHashBytes(txHash));
      return formatEip191Signature(ownerAddress, txHash, signature);
    },
  };
}

/** The transaction hash as 32 big-endian bytes, the message the contract checks. */
export function txHashBytes(txHash: Starknet.BigNumberish): Uint8Array {
  const hex = BigInt(txHash).toString(16).padStart(64, '0');
  if (hex.length !== 64) throw new Error('Transaction hash exceeds 32 bytes');
  return hexToBytes(hex);
}

/**
 * Encodes a 65-byte EVM signature as the Argent v0.5 account signature:
 * `[1, Eip191 = 3, eth_address, r.low, r.high, s.low, s.high, y_parity]`
 * (one owner signature, no guardian).
 *
 * A high-s signature is converted to its low-s form. Throws unless the
 * signature recovers to `ownerAddress` over the EIP-191 hash of `txHash`.
 */
export function formatEip191Signature(
  ownerAddress: string,
  txHash: Starknet.BigNumberish,
  signatureHex: string,
): string[] {
  const sig = signatureHex.replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{130}$/.test(sig)) {
    throw new Error(
      'Owner signature must be a 65-byte EOA signature; contract wallets are not supported',
    );
  }
  const r = BigInt(`0x${sig.slice(0, 64)}`);
  let s = BigInt(`0x${sig.slice(64, 128)}`);
  const v = parseInt(sig.slice(128, 130), 16);
  let yParity = v >= 27 ? v - 27 : v;
  if (yParity !== 0 && yParity !== 1) {
    throw new Error(`Owner signature has an invalid v: ${v}`);
  }
  // The account accepts only low-s. A high-s signature is the same signature
  // as (n - s) with the other parity, so convert it rather than fail on chain.
  const n = secp256k1.CURVE.n;
  if (s > n / 2n) {
    s = n - s;
    yParity ^= 1;
  }

  const recovered = recoverEip191Address(txHashBytes(txHash), r, s, yParity);
  if (recovered.toLowerCase() !== ownerAddress.toLowerCase()) {
    throw new Error(
      `Owner signature recovers to ${recovered}, not the account owner ${ownerAddress}. ` +
        'The wallet must personal_sign the 32 hash bytes, not their hex text.',
    );
  }

  const rU = Starknet.uint256.bnToUint256(r);
  const sU = Starknet.uint256.bnToUint256(s);
  return [
    '0x1',
    '0x3',
    Starknet.num.toHex(ownerAddress),
    Starknet.num.toHex(rU.low),
    Starknet.num.toHex(rU.high),
    Starknet.num.toHex(sU.low),
    Starknet.num.toHex(sU.high),
    Starknet.num.toHex(yParity),
  ];
}

function recoverEip191Address(
  message: Uint8Array,
  r: bigint,
  s: bigint,
  recovery: number,
): string {
  const prefix = new TextEncoder().encode(
    `\x19Ethereum Signed Message:\n${message.length}`,
  );
  const digest = keccak_256(new Uint8Array([...prefix, ...message]));
  const publicKey = new secp256k1.Signature(r, s)
    .addRecoveryBit(recovery)
    .recoverPublicKey(digest)
    .toRawBytes(false);
  const address = keccak_256(publicKey.slice(1)).slice(-20);
  return bytesToHex(address);
}

function bytesToHex(bytes: Uint8Array): Hex {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
