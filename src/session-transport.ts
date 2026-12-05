import type { SessionEnvironment } from './session-typed-data.js';

/**
 * HTTP and WebSocket plumbing for sessions, injectable so tests (and
 * non-browser runtimes) can supply their own.
 *
 * @experimental
 */

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: unknown;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

/** Default transport on top of global `fetch`. */
export const fetchTransport: HttpTransport = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
  });
  const text = await response.text();
  let body: unknown = text;
  if (text !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      // Leave non-JSON bodies as text.
    }
  }
  return { status: response.status, body };
};

/** The subset of the WHATWG `WebSocket` used here. */
export interface WebSocketLike {
  readonly readyState: number;
  /** Set to `arraybuffer`: the server's data messages are binary. */
  binaryType?: string;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export const defaultWebSocketFactory: WebSocketFactory = (url) => {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('WebSocket is not available; pass a webSocketFactory');
  }
  return new globalThis.WebSocket(url) as unknown as WebSocketLike;
};

/** The API host label: `prod` for mainnet, otherwise the environment name. */
function hostLabel(environment: SessionEnvironment): string {
  if (!/^[a-z][a-z0-9-]*$/.test(environment)) {
    throw new Error(`Invalid environment: ${environment}`);
  }
  return environment === 'mainnet' ? 'prod' : environment;
}

export function defaultApiUrl(environment: SessionEnvironment): string {
  return `https://api.${hostLabel(environment)}.paradex.trade`;
}

export function defaultWsUrl(environment: SessionEnvironment): string {
  return `wss://ws.api.${hostLabel(environment)}.paradex.trade/v1`;
}

/**
 * Error codes the session endpoints are known to return. Servers may add
 * codes, so `SessionApiError.code` can hold any string.
 */
export type KnownSessionApiErrorCode =
  // POST /v2/sessions
  | 'INVALID_SIGNATURE'
  | 'GRANT_EXPIRED'
  | 'INVALID_ENVIRONMENT'
  | 'INVALID_CHAIN'
  | 'SCOPE_NOT_ALLOWED'
  | 'LIMIT_INVALID'
  | 'NONCE_REUSED'
  | 'ACCOUNT_NOT_ELIGIBLE'
  | 'INVALID_GRANT'
  | 'SESSION_KEY_IN_USE'
  | 'SESSION_LIMIT_REACHED'
  | 'BUILDER_APPROVAL_LIMIT_REACHED'
  | 'BUILDER_APPROVAL_STALE'
  | 'SESSIONS_DISABLED'
  // POST /v2/sessions when the grant opens a new account
  | 'INVALID_MARKETING_CODE'
  | 'INVALID_REQUEST_PARAMETER'
  | 'INSUFFICIENT_MIN_CHAIN_BALANCE'
  | 'ETHEREUM_ADDRESS_BLOCKED'
  | 'PARENT_ADDRESS_ALREADY_ONBOARDED'
  | 'ONBOARDING_RATE_LIMITED'
  // Sign-in and session use
  | 'SESSION_REVOKED'
  | 'SESSION_EXPIRED'
  | 'NOT_ONBOARDED'
  | 'INVALID_TOKEN'
  | 'INVALID_SUBKEY'
  | 'STARKNET_SIGNATURE_VERIFICATION_FAILED'
  | 'INVALID_TOKEN_SCOPE'
  | 'REQUEST_NOT_ALLOWED'
  | 'IP_NOT_ALLOWED'
  | 'NOT_FOUND'
  // EVM owner login (POST /v2/auth) and onboarding (POST /v2/onboarding)
  | 'EVM_SIGNATURE_VERIFICATION_FAILED'
  | 'INVALID_EVM_SIGNATURE'
  | 'ETHEREUM_SIGNER_MISMATCH'
  | 'INVALID_STARKNET_ADDRESS'
  | 'PUBLIC_KEY_INVALID'
  // Owner-only routes refuse a session token or a subkey token
  | 'UNAUTHORIZED_ERROR'
  // Builder Codes: approvals and orders naming a builder
  | 'BUILDER_CODES_NOT_ENABLED'
  | 'BUILDER_NOT_APPROVED'
  | 'BUILDER_FEE_RATE_OVER_APPROVAL'
  | 'BUILDER_NOT_ONBOARDED'
  // RFQ, and enabling it (POST /v1/account/paradigm/enable)
  | 'RFQ_NOT_ENABLED'
  | 'TOKEN_LIMIT_REACHED'
  | 'SUBKEY_REVOKED'
  // Orders
  | 'VALIDATION_ERROR'
  | 'ORDER_ID_NOT_FOUND'
  | 'ORDER_IS_CLOSED'
  | 'CLIENT_ORDER_ID_NOT_FOUND'
  | 'DUPLICATED_CLIENT_ID'
  | 'INVALID_ORDER_SIZE'
  | 'MARKET_NOT_FOUND'
  | 'MARKET_NOT_OPEN'
  | 'NO_ACCESS_TO_MARKET'
  | 'SYSTEM_STATUS_POST_ONLY'
  | 'SYSTEM_STATUS_CANCEL_ONLY'
  // Generic
  | 'GEO_IP_BLOCK'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR'
  // Raised by the SDK for a malformed server response
  | 'INVALID_RESPONSE';

// eslint-disable-next-line @typescript-eslint/ban-types
export type SessionApiErrorCode = KnownSessionApiErrorCode | (string & {});

export class SessionApiError extends Error {
  readonly status: number;
  readonly code: SessionApiErrorCode | undefined;
  readonly body: unknown;
  /**
   * Per-field detail the server adds to some errors, such as
   * `INVALID_REQUEST_PARAMETER`'s `{ builder_fee_rate: "…" }`.
   */
  readonly data: Readonly<Record<string, unknown>> | undefined;

  constructor(status: number, body: unknown) {
    const record =
      body != null && typeof body === 'object'
        ? (body as Record<string, unknown>)
        : {};
    const code = typeof record.error === 'string' ? record.error : undefined;
    const message =
      typeof record.message === 'string'
        ? record.message
        : typeof body === 'string' && body !== ''
          ? body
          : `HTTP ${status}`;
    super(code != null ? `${code}: ${message}` : message);
    this.name = 'SessionApiError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.data =
      record.data != null && typeof record.data === 'object'
        ? (record.data as Record<string, unknown>)
        : undefined;
  }
}
