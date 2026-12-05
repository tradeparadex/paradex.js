import {
  defaultApiUrl,
  fetchTransport,
  SessionApiError,
  type HttpTransport,
} from './session-transport.js';
import type { SessionEnvironment } from './session-typed-data.js';

/**
 * Turning on RFQ trading for an account.
 *
 * @experimental The request and response shapes may change.
 */

export const RFQ_ENABLE_PATH = '/v1/account/paradigm/enable';

/** The account's RFQ state after `POST /v1/account/paradigm/enable`. */
export interface RfqEnableResult {
  /** The Paradex account RFQ is enabled for. */
  readonly account: string;
  /**
   * Public key of the delegation subkey that signs the account's RFQ
   * trades; absent when the server does not report one.
   */
  readonly subkey_public_key?: string;
  readonly status: 'ENABLED';
}

export interface RfqClientParams {
  /** Picks the default API host. */
  readonly environment: SessionEnvironment;
  /** API host root, such as `https://api.testnet.paradex.trade`. */
  readonly apiUrl?: string;
  readonly transport?: HttpTransport;
}

/**
 * Enables RFQ trading on an account.
 *
 * @experimental
 */
export class RfqClient {
  private readonly apiUrl: string;
  private readonly transport: HttpTransport;

  constructor(params: RfqClientParams) {
    this.apiUrl = (params.apiUrl ?? defaultApiUrl(params.environment)).replace(
      /\/+$/,
      '',
    );
    this.transport = params.transport ?? fetchTransport;
  }

  /**
   * `POST /v1/account/paradigm/enable`: provisions the token's account on
   * Paradigm, the RFQ venue, and registers a Paradigm delegation subkey on
   * it, which counts against the account's subkey limit. Idempotent: once
   * enabled, a second call returns the same state.
   *
   * Only the account owner's main-key JWT, as `token`, can enable it. A
   * subkey or session token only reads the state back once it is enabled,
   * and gets 403 `UNAUTHORIZED_ERROR` before that; a session the server
   * does not let use RFQ gets 403 `INVALID_TOKEN_SCOPE`. Other refusals:
   * 400 `TOKEN_LIMIT_REACHED` when the account has no room for the subkey,
   * 400 `REQUEST_NOT_ALLOWED` when Paradigm refuses the account, 409
   * `SUBKEY_REVOKED` when the new delegation subkey is already revoked, and
   * `NOT_ONBOARDED` while the account is still deploying. The call can take
   * tens of seconds.
   */
  async enable(token: string): Promise<RfqEnableResult> {
    if (typeof token !== 'string' || token === '') {
      throw new Error("token must be the account owner's JWT");
    }
    const response = await this.transport({
      method: 'POST',
      url: `${this.apiUrl}${RFQ_ENABLE_PATH}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status < 200 || response.status >= 300) {
      throw new SessionApiError(response.status, response.body);
    }
    const body = response.body as Partial<RfqEnableResult> | null;
    if (
      body == null ||
      typeof body !== 'object' ||
      typeof body.account !== 'string' ||
      body.status !== 'ENABLED'
    ) {
      throw new SessionApiError(response.status, {
        error: 'INVALID_RESPONSE',
        message: `POST ${RFQ_ENABLE_PATH} returned no enabled account`,
      });
    }
    return {
      account: body.account,
      status: 'ENABLED',
      ...(typeof body.subkey_public_key === 'string' &&
      body.subkey_public_key !== ''
        ? { subkey_public_key: body.subkey_public_key }
        : {}),
    };
  }
}
