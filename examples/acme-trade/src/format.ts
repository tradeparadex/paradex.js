import * as Paradex from '@paradex/sdk';

/** `"0.0005"` → `"5 bps"`. */
export function bps(rate: string): string {
  return `${Number((Number(rate) * 10_000).toFixed(4))} bps`;
}

export function shortAddress(address: string): string {
  return address.length > 13
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

/** At most 4 decimals, so a tiny fee does not read as 0. */
export function usdc(amount: string): string {
  const value = Number(amount);
  if (value > 0 && value < 0.0001) return '<0.0001 USDC';
  return `${value.toLocaleString('en-US', { maximumFractionDigits: 4 })} USDC`;
}

/** One line for an error, by code: never the raw error object. */
export function errorText(error: unknown): string {
  const { code, hint, retryable } = Paradex.Errors.describe(error);
  const prefix = code === 'UNKNOWN' ? '' : `${code}: `;
  const field = fieldReason(error);
  return `${prefix}${hint}${field}${retryable ? ' You can try again.' : ''}`;
}

/** Which field the server refused, and why. */
function fieldReason(error: unknown): string {
  if (!Paradex.Errors.isCode(error, 'INVALID_REQUEST_PARAMETER')) return '';
  if (error.data == null || typeof error.data !== 'object') return '';
  return Object.entries(error.data)
    .map(([name, reason]) => ` ${name}: ${String(reason)}`)
    .join('');
}
