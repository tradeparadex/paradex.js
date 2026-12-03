import { jwtExpiry } from './session-auth.js';
import { SYSTEM_TIME_PATH, type SessionUtm } from './session-connector.js';
import {
  fetchTransport,
  SessionApiError,
  type HttpTransport,
} from './session-transport.js';
import { nowSeconds } from './session-typed-data.js';
import {
  base64Ascii,
  buildSiweMessage,
  recoverPersonalSignPublicKey,
  SIWE_AUTH_MAX_TTL,
  SIWE_AUTH_STATEMENT,
  SIWE_ONBOARDING_STATEMENT,
  siweNonce,
} from './siwe.js';
import type { ParadexWallet } from './wallet.js';

export const EVM_AUTH_PATH = '/v2/auth';
export const EVM_ONBOARDING_PATH = '/v2/onboarding';

/** Refresh the owner token this many seconds before it expires. */
const OWNER_TOKEN_MARGIN = 30;

export interface OwnerAuthParams {
  readonly wallet: ParadexWallet;
  /** API host root, e.g. `https://api.testnet.paradex.trade`. */
  readonly apiUrl: string;
  /** The Paradex app host the server accepts in SIWE messages. */
  readonly siweDomain: string;
  /** The Ethereum chain id the server expects (`ParadexConfig.ethereumChainId`). */
  readonly ethereumChainId: number;
  readonly transport?: HttpTransport;
  /** Seconds since the epoch. */
  readonly now?: () => number;
}

export interface OnboardOptions {
  readonly referralCode?: string;
  /** `campaign:code`. */
  readonly marketingCode?: string;
  readonly utm?: SessionUtm;
}

/**
 * The account owner's own sign-in, with the EVM wallet: SIWE login for a
 * main-key JWT (`POST /v2/auth`), and onboarding without a session
 * (`POST /v2/onboarding`).
 *
 * The SIWE message names the Paradex app's host, the only domain the server
 * accepts. Embedded wallets (Privy) sign it without comment; injected
 * wallets such as MetaMask warn that the domain differs from the page's.
 *
 * Not exported from the package: `BuilderApp` is the public way in.
 *
 * @internal
 */
export class OwnerAuth {
  private readonly params: OwnerAuthParams;
  private readonly transport: HttpTransport;
  private readonly now: () => number;
  private readonly tokens = new Map<
    string,
    { token: string; expiresAt: number }
  >();

  private readonly inflight = new Map<string, Promise<string>>();
  /** Bumped by `logout()`, so a login in flight then is not cached. */
  private generation = 0;

  constructor(params: OwnerAuthParams) {
    this.params = params;
    this.transport = params.transport ?? fetchTransport;
    this.now = params.now ?? nowSeconds;
  }

  /**
   * The owner's main-key JWT for `account` (5 minutes), minted with one
   * `personal_sign` prompt and reused until 30 s before it expires. It is
   * what listing and revoking builder approvals need.
   */
  async login(account: string): Promise<string> {
    const cached = this.tokens.get(account);
    if (cached != null && cached.expiresAt - OWNER_TOKEN_MARGIN > this.now()) {
      return cached.token;
    }
    let pending = this.inflight.get(account);
    if (pending == null) {
      const mint: Promise<string> = this.mint(account).finally(() => {
        // logout() may have cleared it and a newer login taken its place.
        if (this.inflight.get(account) === mint) this.inflight.delete(account);
      });
      pending = mint;
      this.inflight.set(account, mint);
    }
    return await pending;
  }

  /** Drops the cached owner tokens. */
  logout(): void {
    this.generation++;
    this.tokens.clear();
    this.inflight.clear();
  }

  private async mint(account: string): Promise<string> {
    const { wallet } = this.params;
    const address = await wallet.getAddress();
    const generation = this.generation;
    // The server's clock: it refuses a message issued in its future, or
    // expired by its clock, so a device clock off by 30 s would fail.
    const issuedAt = await this.serverTime();
    const skew = issuedAt - this.now();
    const message = buildSiweMessage({
      domain: this.params.siweDomain,
      address,
      statement: SIWE_AUTH_STATEMENT,
      chainId: this.params.ethereumChainId,
      nonce: siweNonce(),
      issuedAt,
      expirationTime: issuedAt + SIWE_AUTH_MAX_TTL,
    });
    const signature = await wallet.signMessage(message);
    // Fails fast on a wallet that signed something else.
    recoverPersonalSignPublicKey(message, signature, address);
    const response = await this.transport({
      method: 'POST',
      url: `${this.params.apiUrl}${EVM_AUTH_PATH}?token_usage=interactive`,
      headers: {
        'PARADEX-STARKNET-ACCOUNT': account,
        'PARADEX-EVM-SIGNATURE': signature,
        'PARADEX-SIWE-MESSAGE': base64Ascii(message),
      },
    });
    if (response.status < 200 || response.status >= 300) {
      throw new SessionApiError(response.status, response.body);
    }
    const token = (response.body as { jwt_token?: unknown } | null)?.jwt_token;
    if (typeof token !== 'string' || token === '') {
      throw new SessionApiError(response.status, {
        error: 'INVALID_RESPONSE',
        message: `POST ${EVM_AUTH_PATH} returned no jwt_token`,
      });
    }
    if (generation === this.generation) {
      // Kept in device-clock seconds, which `login` compares against.
      this.tokens.set(account, {
        token,
        expiresAt: (jwtExpiry(token) ?? issuedAt + SIWE_AUTH_MAX_TTL) - skew,
      });
    }
    return token;
  }

  /** The server's clock in whole seconds, from `GET /v1/system/time`. */
  private async serverTime(): Promise<number> {
    const response = await this.transport({
      method: 'GET',
      url: `${this.params.apiUrl}${SYSTEM_TIME_PATH}`,
      headers: {},
    });
    if (response.status < 200 || response.status >= 300) {
      throw new SessionApiError(response.status, response.body);
    }
    const ms = Number(
      (response.body as { server_time?: unknown } | null)?.server_time,
    );
    if (!Number.isSafeInteger(ms) || ms <= 0) {
      throw new SessionApiError(response.status, {
        error: 'INVALID_RESPONSE',
        message: `GET ${SYSTEM_TIME_PATH} returned no server_time`,
      });
    }
    return Math.floor(ms / 1000);
  }

  /**
   * Opens the wallet's account without a session (one `personal_sign`
   * prompt). A new main account is created at once and deployed later
   * ("deferred deploy"); it trades once it is deployed. Calling it for an
   * account that exists is a no-op on the server.
   *
   * A Privy wallet sends its access token, so a verified Privy user skips
   * the minimum-balance check. Otherwise the server may refuse with
   * `INSUFFICIENT_MIN_CHAIN_BALANCE` or `ONBOARDING_RATE_LIMITED`.
   */
  async onboard(account: string, options: OnboardOptions = {}): Promise<void> {
    const { wallet } = this.params;
    const address = await wallet.getAddress();
    const message = buildSiweMessage({
      domain: this.params.siweDomain,
      address,
      statement: SIWE_ONBOARDING_STATEMENT,
      chainId: this.params.ethereumChainId,
      nonce: siweNonce(),
      issuedAt: await this.serverTime(),
    });
    const signature = await wallet.signMessage(message);
    const publicKey = recoverPersonalSignPublicKey(message, signature, address);
    const privyToken = await wallet.getPrivyAccessToken?.();
    const body: Record<string, unknown> = { public_key: publicKey };
    if (options.referralCode != null && options.referralCode !== '') {
      body.referral_code = options.referralCode;
    }
    if (options.marketingCode != null && options.marketingCode !== '') {
      body.marketing_code = options.marketingCode;
    }
    if (options.utm != null) {
      body.utm = {
        source: options.utm.source,
        campaign: options.utm.campaign,
        ...(options.utm.type != null ? { type: options.utm.type } : {}),
      };
    }
    const response = await this.transport({
      method: 'POST',
      url: `${this.params.apiUrl}${EVM_ONBOARDING_PATH}`,
      headers: {
        'Content-Type': 'application/json',
        'PARADEX-STARKNET-ACCOUNT': account,
        'PARADEX-EVM-SIGNATURE': signature,
        'PARADEX-SIWE-MESSAGE': base64Ascii(message),
        ...(privyToken != null
          ? { 'PARADEX-PRIVY-ACCESS-TOKEN': privyToken }
          : {}),
      },
      body: JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new SessionApiError(response.status, response.body);
    }
  }
}
