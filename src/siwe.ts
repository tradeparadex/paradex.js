import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';

import type { Hex } from './types.js';
import { bytesToHex } from './wallet.js';

/**
 * Sign-In with Ethereum (ERC-4361) messages, as Paradex's EVM owner login
 * (`POST /v2/auth`) and onboarding (`POST /v2/onboarding`) take them.
 */

export const SIWE_AUTH_STATEMENT = 'Paradex Auth';
export const SIWE_ONBOARDING_STATEMENT = 'Paradex Onboarding';
/** The server refuses an auth message valid for longer than this. */
export const SIWE_AUTH_MAX_TTL = 300;

export interface SiweMessageParams {
  /** The Paradex app host the server accepts, e.g. `app.paradex.trade`. */
  readonly domain: string;
  readonly address: string;
  readonly statement: string;
  readonly chainId: number;
  readonly nonce: string;
  /** Seconds since the epoch. */
  readonly issuedAt: number;
  /** Seconds since the epoch. */
  readonly expirationTime?: number;
}

/** EIP-55 mixed-case checksum spelling of an address. */
export function checksumAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error('address must be a 0x-prefixed 20-byte address');
  }
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(lower))).slice(2);
  let out = '0x';
  for (let i = 0; i < lower.length; i++) {
    const c = lower.charAt(i);
    out += parseInt(hash.charAt(i), 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

/** A 32-hex-character nonce (the server needs at least 16 characters). */
export function siweNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes).slice(2);
}

function isoSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Formats an ERC-4361 message. */
export function buildSiweMessage(params: SiweMessageParams): string {
  if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(params.domain)) {
    throw new Error('domain must be a host name');
  }
  if (!/^[A-Za-z0-9]{8,}$/.test(params.nonce)) {
    throw new Error('nonce must be at least 8 alphanumeric characters');
  }
  const lines = [
    `${params.domain} wants you to sign in with your Ethereum account:`,
    checksumAddress(params.address),
    '',
    params.statement,
    '',
    `URI: https://${params.domain}`,
    'Version: 1',
    `Chain ID: ${params.chainId}`,
    `Nonce: ${params.nonce}`,
    `Issued At: ${isoSeconds(params.issuedAt)}`,
  ];
  if (params.expirationTime != null) {
    lines.push(`Expiration Time: ${isoSeconds(params.expirationTime)}`);
  }
  return lines.join('\n');
}

/** Standard base64 of an ASCII message, as the SIWE headers carry it. */
export function base64Ascii(message: string): string {
  if (!/^[\x20-\x7e\n]*$/.test(message)) {
    throw new Error('SIWE message must be printable ASCII');
  }
  return btoa(message);
}

/**
 * The uncompressed public key (`0x04…`) that made `signature`, an EIP-191
 * `personal_sign` over the UTF-8 text `message`. Throws unless it belongs to
 * `address`.
 */
export function recoverPersonalSignPublicKey(
  message: string,
  signature: string,
  address: string,
): Hex {
  const sig = signature.replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{130}$/.test(sig)) {
    throw new Error(
      'Wallet signature must be a 65-byte EOA signature; contract wallets are not supported',
    );
  }
  const v = parseInt(sig.slice(128, 130), 16);
  const recovery = v >= 27 ? v - 27 : v;
  if (recovery !== 0 && recovery !== 1) {
    throw new Error(`Wallet signature has an invalid v: ${v}`);
  }
  const bytes = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(
    `\x19Ethereum Signed Message:\n${bytes.length}`,
  );
  const digest = keccak_256(new Uint8Array([...prefix, ...bytes]));
  const publicKey = new secp256k1.Signature(
    BigInt(`0x${sig.slice(0, 64)}`),
    BigInt(`0x${sig.slice(64, 128)}`),
  )
    .addRecoveryBit(recovery)
    .recoverPublicKey(digest)
    .toRawBytes(false);
  const recovered = bytesToHex(keccak_256(publicKey.slice(1)).slice(-20));
  if (recovered.toLowerCase() !== address.toLowerCase()) {
    throw new Error(
      `Wallet signature recovers to ${recovered}, not the wallet ${address}`,
    );
  }
  return bytesToHex(publicKey);
}
