import BigNumber from 'bignumber.js';
import type * as Starknet from 'starknet';

import { BuilderAppError } from './api-errors.js';
import {
  BuilderCodesClient,
  type BuilderApprovalRecord,
  type BuilderLeaderboardRow,
  type BuilderStats,
  type BuilderStatsWindow,
} from './builder-codes.js';
import type { WithdrawResult } from './client.js';
import { fetchConfig, type ParadexConfig } from './config.js';
import { EvmOwnerClient, starkgateWithdrawCall } from './evm-owner-client.js';
import { OwnerAuth, type OnboardOptions } from './owner-auth.js';
import { RfqClient, type RfqEnableResult } from './rfq.js';
import {
  fetchGrantState,
  SessionAccounts,
  type GrantStatus,
} from './session-accounts.js';
import { toChainQuantums, type SessionOrder } from './session-auth.js';
import { SessionConnector, type Session } from './session-connector.js';
import {
  indexedDbSessionStorage,
  memorySessionStorage,
  type SessionStorage,
} from './session-key.js';
import {
  defaultApiUrl,
  fetchTransport,
  SessionApiError,
  type HttpTransport,
  type WebSocketFactory,
} from './session-transport.js';
import {
  builderAddress,
  canonicalFelt,
  nowSeconds,
  SessionGrantError,
  type SessionEnvironment,
  type SessionScope,
} from './session-typed-data.js';
import {
  fillsQueryParams,
  queryString,
  toPage,
  type AccountInfo,
  type Fill,
  type FillsQuery,
  type Order,
  type OrdersHistoryQuery,
  type Page,
} from './trading.js';
import {
  walletEvmOwnerSigner,
  walletOwnerSigner,
  type ParadexWallet,
} from './wallet.js';

export type BuilderAppEnvironment = 'prod' | 'testnet' | 'nightly';

/** The app's builder: its Paradex account and the fee it charges. */
export interface BuilderAppBuilder {
  /** The builder's Paradex account address. */
  readonly account: string;
  /**
   * Fee charged on each order, a decimal fraction of the fill's notional
   * (`"0.0005"` = 5 bps), at most 8 decimal places.
   */
  readonly feeRate: string;
  /**
   * The highest rate the user approves; defaults to `feeRate`. Approving
   * more lets the app raise its fee later without a new approval.
   */
  readonly maxFeeRate?: string;
}

/** The Paradex app host each environment's SIWE messages must name. */
export const SIWE_DOMAINS: Readonly<Record<BuilderAppEnvironment, string>> = {
  prod: 'app.paradex.trade',
  testnet: 'app.testnet.paradex.trade',
  nightly: 'app.nightly.paradex.trade',
};

const APPROVALS_LOGIN = 'approvals';
const RFQ_LOGIN = 'rfq';
type OwnerLoginPurpose = typeof APPROVALS_LOGIN | typeof RFQ_LOGIN;

export interface BuilderAppParams {
  readonly environment: BuilderAppEnvironment;
  readonly wallet: ParadexWallet;
  readonly builder: BuilderAppBuilder;
  /**
   * Where session keys live. Defaults to IndexedDB in a browser (the key
   * survives reloads, encrypted and not extractable) and memory elsewhere.
   */
  readonly storage?: SessionStorage;
  /** Defaults to `Config.fetch(environment)`. */
  readonly config?: ParadexConfig;
  /** API host root, e.g. `https://api.testnet.paradex.trade`. */
  readonly apiUrl?: string;
  readonly wsUrl?: string;
  readonly transport?: HttpTransport;
  readonly webSocketFactory?: WebSocketFactory;
  /** See {@link SessionAccountsParams.onMessageError}. */
  readonly onMessageError?: (error: Error) => void;
  /** Defaults to {@link SIWE_DOMAINS}. */
  readonly siweDomain?: string;
  /**
   * Lets {@link BuilderApp.listApprovals}, {@link BuilderApp.revokeApproval}
   * and {@link BuilderApp.enableRfq} run with an injected wallet. Off by
   * default: they need a Sign-In with Ethereum message naming the Paradex
   * app, which MetaMask and other injected wallets flag as another site.
   * Teaching users to click through that warning helps phishing pages, so
   * link them to Paradex settings instead. Privy and local wallets are not
   * affected.
   */
  readonly allowCrossSiteOwnerLogin?: boolean;
  /** Seconds since the epoch. */
  readonly now?: () => number;
}

/** The wallet's Paradex account. */
export interface BuilderAppAccount {
  /** Its address; for a wallet with no account yet, the one it will get. */
  readonly address: string;
  readonly exists: boolean;
}

/** The scopes a builder session may carry. */
export type BuilderSessionScope = Extract<SessionScope, 'trade' | 'trade:rfq'>;

export interface OpenBuilderSessionOptions {
  /**
   * What the session may do. Defaults to `["trade"]`; pass
   * `["trade", "trade:rfq"]` for a session that also trades RFQs. The list
   * must include `trade`: a session without it could not place the app's
   * orders.
   */
  readonly scopes?: readonly BuilderSessionScope[];
  /** Defaults to 7 days, the browser session default. */
  readonly ttlSeconds?: number;
  /** EVM sub-accounts the session also trades. */
  readonly subaccounts?: readonly string[];
  /** Shown to the user on their Paradex sessions page. */
  readonly label?: string;
  /** Called once if the session is revoked or expires. */
  readonly onDropped?: (reason: SessionGrantError) => void;
}

export interface EnableRfqOptions {
  /**
   * The account to enable: the user's main account by default, or one of
   * their EVM sub-accounts.
   */
  readonly account?: string;
}

export interface ApproveBuilderOptions {
  /** Defaults to the app's `maxFeeRate`. */
  readonly maxFeeRate?: string;
  /** Defaults to and at most 180 days. */
  readonly ttlSeconds?: number;
  readonly subaccounts?: readonly string[];
}

export interface BuilderWithdrawParams {
  /** Defaults to `USDC`. */
  readonly token?: string;
  /** Decimal amount in token units, e.g. `"25"`. */
  readonly amount: string;
  /**
   * Defaults to StarkGate to the owner wallet's own Ethereum address. Pass a
   * call (or calls) to bridge another way.
   */
  readonly bridgeCall?: Starknet.Call | readonly Starknet.Call[];
}

/** An order as the app places it: the builder fields come from the app. */
export type BuilderOrder = Omit<SessionOrder, 'builder' | 'builderFeeRate'> & {
  /** Overrides the app's `feeRate` for this order. */
  readonly builderFeeRate?: string;
};

export interface EstimateBuilderFeeParams {
  /** Order size in base units, a decimal string. */
  readonly size: string;
  /** Price per unit in USD, a decimal string. */
  readonly price: string;
  /** Fee as a decimal fraction (`"0.0005"` = 5 bps). */
  readonly feeRate: string;
}

/**
 * The builder fee a fill of `size` at `price` pays, in USDC, as a decimal
 * string: `size × price × feeRate`. It is what the fill's `builder_fee` will
 * read for a perpetual filled at that price. For display before an order is
 * placed; the fill itself is the record.
 */
export function estimateBuilderFee({
  size,
  price,
  feeRate,
}: EstimateBuilderFeeParams): string {
  const values = [size, price, feeRate].map((v) => new BigNumber(v));
  if (values.some((v) => !v.isFinite() || v.isNegative())) {
    throw new Error('size, price and feeRate must be non-negative decimals');
  }
  const [s, p, r] = values as [BigNumber, BigNumber, BigNumber];
  return s.times(p).times(r).decimalPlaces(8, BigNumber.ROUND_UP).toFixed();
}

function sessionEnvironment(env: BuilderAppEnvironment): SessionEnvironment {
  return env === 'prod' ? 'mainnet' : env;
}

function defaultStorage(): SessionStorage {
  return typeof globalThis.indexedDB !== 'undefined'
    ? indexedDbSessionStorage()
    : memorySessionStorage();
}

function sameFelt(a: string, b: string): boolean {
  return canonicalFelt(a) === canonicalFelt(b);
}

/**
 * Everything a builder's web app does with Paradex, behind one object:
 * open the user's account and a trading session that approves the builder,
 * trade with the builder fee, read fills, manage approvals, withdraw, and
 * read builder stats. Builders never use subkeys.
 *
 * @experimental
 */
export class BuilderApp {
  readonly environment: BuilderAppEnvironment;
  readonly wallet: ParadexWallet;
  readonly builder: Required<BuilderAppBuilder>;
  readonly config: ParadexConfig;
  /** The wallet's EVM address. */
  readonly ownerAddress: string;
  private accountState: BuilderAppAccount;
  private readonly params: BuilderAppParams;
  private readonly apiUrl: string;
  private readonly transport: HttpTransport;
  private readonly connector: SessionConnector;
  private readonly ownerAuth: OwnerAuth;
  private readonly codes: BuilderCodesClient;
  private readonly rfq: RfqClient;
  private withdrawClient: Promise<EvmOwnerClient> | undefined;

  private constructor(
    params: BuilderAppParams,
    config: ParadexConfig,
    ownerAddress: string,
    account: BuilderAppAccount,
  ) {
    this.params = params;
    this.environment = params.environment;
    this.wallet = params.wallet;
    this.builder = {
      account: builderAddress(params.builder.account, 'builder.account'),
      feeRate: params.builder.feeRate,
      maxFeeRate: params.builder.maxFeeRate ?? params.builder.feeRate,
    };
    this.config = config;
    this.ownerAddress = ownerAddress;
    this.accountState = account;
    this.apiUrl = (
      params.apiUrl ?? defaultApiUrl(sessionEnvironment(params.environment))
    ).replace(/\/+$/, '');
    this.transport = params.transport ?? fetchTransport;
    this.connector = new SessionConnector({
      environment: sessionEnvironment(params.environment),
      paradexChain: config.paradexChainId,
      owner: walletOwnerSigner(params.wallet),
      storage: params.storage ?? defaultStorage(),
      transport: this.transport,
      apiUrl: this.apiUrl,
      ...(params.now != null ? { now: params.now } : {}),
    });
    this.ownerAuth = new OwnerAuth({
      wallet: params.wallet,
      apiUrl: this.apiUrl,
      siweDomain: params.siweDomain ?? SIWE_DOMAINS[params.environment],
      ethereumChainId: Number(config.ethereumChainId),
      transport: this.transport,
      ...(params.now != null ? { now: params.now } : {}),
    });
    this.codes = new BuilderCodesClient({
      environment: sessionEnvironment(params.environment),
      apiUrl: this.apiUrl,
      transport: this.transport,
    });
    this.rfq = new RfqClient({
      environment: sessionEnvironment(params.environment),
      apiUrl: this.apiUrl,
      transport: this.transport,
    });
  }

  /**
   * Reads the config and the wallet's account. Prompts the wallet only to
   * connect (`eth_requestAccounts`) when it has no address yet.
   */
  static async connect(params: BuilderAppParams): Promise<BuilderApp> {
    const { feeRate } = params.builder;
    const maxFeeRate = params.builder.maxFeeRate ?? feeRate;
    builderAddress(params.builder.account, 'builder.account');
    if (toChainQuantums(feeRate, 'builder.feeRate') === '0') {
      throw new Error('builder.feeRate must be above 0');
    }
    toChainQuantums(maxFeeRate, 'builder.maxFeeRate');
    if (new BigNumber(maxFeeRate).isLessThan(feeRate)) {
      throw new Error('builder.maxFeeRate must be at least builder.feeRate');
    }
    const config = params.config ?? (await fetchConfig(params.environment));
    const ownerAddress = await params.wallet.getAddress();
    const apiUrl = (
      params.apiUrl ?? defaultApiUrl(sessionEnvironment(params.environment))
    ).replace(/\/+$/, '');
    const account = await lookupAccount(
      params.transport ?? fetchTransport,
      apiUrl,
      ownerAddress,
    );
    return new BuilderApp(params, config, ownerAddress, account);
  }

  /** The wallet's account as last read. */
  get account(): BuilderAppAccount {
    return this.accountState;
  }

  /** Re-reads whether the wallet's account exists. */
  async refreshAccount(): Promise<BuilderAppAccount> {
    this.accountState = await lookupAccount(
      this.transport,
      this.apiUrl,
      this.ownerAddress,
    );
    return this.accountState;
  }

  /**
   * Opens the account without a session (one `personal_sign` prompt). Only
   * for an app that needs the account, or a referral code, before trading:
   * {@link openSession} opens a new account itself, and a grant naming a
   * builder carries no referral.
   */
  async onboard(options: OnboardOptions = {}): Promise<BuilderAppAccount> {
    await this.ownerAuth.onboard(this.accountState.address, options);
    return await this.refreshAccount();
  }

  /**
   * Opens a trading session that approves the app's builder (one EIP-712
   * prompt). For a wallet with no account, the same grant opens it: the
   * account exists at once and deploys shortly after, and a Privy wallet's
   * access token lets a verified user skip the minimum-balance check.
   */
  async openSession(
    options: OpenBuilderSessionOptions = {},
  ): Promise<BuilderSession> {
    if (options.scopes != null && !options.scopes.includes('trade')) {
      throw new SessionGrantError(
        'INVALID_FIELD',
        'scopes: a builder session must include "trade"',
      );
    }
    const privyAccessToken = this.accountState.exists
      ? undefined
      : await this.wallet.getPrivyAccessToken?.();
    const session = await this.connector.open({
      account: this.accountState.address,
      builder: {
        account: this.builder.account,
        maxFeeRate: this.builder.maxFeeRate,
        expiresAt: 0,
      },
      ...(options.scopes != null ? { scopes: options.scopes } : {}),
      ...(options.subaccounts != null
        ? { subaccounts: options.subaccounts }
        : {}),
      ...(options.ttlSeconds != null ? { ttlSeconds: options.ttlSeconds } : {}),
      ...(options.label != null ? { label: options.label } : {}),
      ...(privyAccessToken != null ? { onboarding: { privyAccessToken } } : {}),
    });
    this.accountState = { ...this.accountState, exists: true };
    return this.sessionFor(session, options.onDropped);
  }

  /**
   * The newest stored session of this wallet's account that can still place
   * the app's orders, or `undefined`: its grant approves the app's builder
   * at a ceiling of at least `feeRate`, and the server reports it active.
   * Its grant lists `trade` and, with `scopes`, every one of those too.
   * Sessions the server reports revoked or expired are deleted from
   * storage. When the status cannot be read (offline), the session is kept
   * and returned; its first call re-checks it.
   */
  async restoreSession(
    options: Pick<OpenBuilderSessionOptions, 'onDropped' | 'scopes'> = {},
  ): Promise<BuilderSession | undefined> {
    const now = this.now();
    // A session without `trade` cannot place the app's orders.
    const scopes: readonly SessionScope[] = [
      'trade',
      ...(options.scopes ?? []),
    ];
    const sessions = (await this.connector.restore()).filter(
      (s) =>
        sameFelt(s.grant.account, this.accountState.address) &&
        scopes.every((scope) => s.grant.scopes.includes(scope)) &&
        sameFelt(s.grant.builder.account, this.builder.account) &&
        new BigNumber(s.grant.builder.maxFeeRate).gte(this.builder.feeRate) &&
        (s.grant.builder.expiresAt === 0 || s.grant.builder.expiresAt > now),
    );
    sessions.sort((a, b) => b.grant.issuedAt - a.grant.issuedAt);
    for (const session of sessions) {
      const state = await fetchGrantState(
        this.transport,
        this.apiUrl,
        session.grantId,
      );
      if (state === 'revoked' || state === 'expired') {
        await this.connector.forget(session);
        continue;
      }
      return this.sessionFor(session, options.onDropped);
    }
    return undefined;
  }

  private now(): number {
    return (this.params.now ?? nowSeconds)();
  }

  /** Deletes a session's key from storage (after it ends). */
  async forgetSession(session: BuilderSession): Promise<void> {
    await this.connector.forget(session.session);
  }

  private sessionFor(
    session: Session,
    onDropped: ((reason: SessionGrantError) => void) | undefined,
  ): BuilderSession {
    const accounts = new SessionAccounts({
      session,
      environment: sessionEnvironment(this.environment),
      paradexChain: this.config.paradexChainId,
      transport: this.transport,
      apiUrl: this.apiUrl,
      ...(this.params.wsUrl != null ? { wsUrl: this.params.wsUrl } : {}),
      ...(this.params.webSocketFactory != null
        ? { webSocketFactory: this.params.webSocketFactory }
        : {}),
      ...(this.params.onMessageError != null
        ? { onMessageError: this.params.onMessageError }
        : {}),
      ...(this.params.now != null ? { now: this.params.now } : {}),
      // A session that ended is never usable again: delete its key so
      // restoreSession() does not offer it.
      onDropped: (reason) => {
        void this.connector.forget(session).catch(() => undefined);
        onDropped?.(reason);
      },
    });
    return new BuilderSession(session, accounts, this.builder);
  }

  /**
   * Approves the app's builder without a session (one EIP-712 prompt), for
   * orders the user signs with their own key. A session already approves
   * the builder through its grant.
   */
  async approveBuilder(
    options: ApproveBuilderOptions = {},
  ): Promise<BuilderApprovalRecord> {
    const { response } = await this.connector.approveBuilder({
      account: this.accountState.address,
      builder: {
        account: this.builder.account,
        maxFeeRate: options.maxFeeRate ?? this.builder.maxFeeRate,
      },
      ...(options.ttlSeconds != null ? { ttlSeconds: options.ttlSeconds } : {}),
      ...(options.subaccounts != null
        ? { subaccounts: options.subaccounts }
        : {}),
    });
    const approval = (response as { approval?: unknown } | null)?.approval;
    if (approval == null || typeof approval !== 'object') {
      throw new SessionApiError(200, {
        error: 'INVALID_RESPONSE',
        message: 'POST /v2/builders/approvals returned no approval',
      });
    }
    return approval as BuilderApprovalRecord;
  }

  /**
   * The account's builder approvals, standalone and in-grant. Needs the
   * owner's login: one `personal_sign` of a Sign-In with Ethereum message
   * naming the Paradex app, reused for 5 minutes.
   */
  async listApprovals(
    options: { readonly includeInactive?: boolean } = {},
  ): Promise<BuilderApprovalRecord[]> {
    return await this.codes.listApprovals(
      await this.ownerLogin(APPROVALS_LOGIN),
      options,
    );
  }

  /**
   * Revokes the account's approval of a builder (the app's by default).
   * New orders naming it are refused at once and resting ones are
   * cancelled. It also revokes every session of the account that names the
   * builder, on every device, including this page's own: its
   * {@link BuilderSession} keeps its key until its next request is refused,
   * then the SDK drops it and calls `onDropped`. Needs the owner's
   * login, as {@link listApprovals}.
   */
  async revokeApproval(builderAccount?: string): Promise<void> {
    await this.codes.revokeApproval(
      await this.ownerLogin(APPROVALS_LOGIN),
      builderAccount ?? this.builder.account,
    );
  }

  /**
   * The Paradex app's Builder approvals settings page for this
   * environment, where the user lists and revokes approvals with no
   * cross-site warning.
   */
  get approvalsSettingsUrl(): string {
    return `https://${SIWE_DOMAINS[this.params.environment]}/settings/builder-approvals`;
  }

  /**
   * Turns on RFQ trading for the user's account: until then its RFQ calls
   * are refused with `RFQ_NOT_ENABLED`. A session's RFQ calls also need
   * `trade:rfq` in its grant and Paradex allowing RFQ for the builder's
   * sessions; this call does neither. It
   * provisions the account on Paradigm, the RFQ venue, and registers a
   * Paradigm delegation subkey on the account, which counts against its
   * subkey limit. Needs the owner's login, as {@link listApprovals}; a
   * session cannot enable RFQ. RFQ is enabled per account: pass
   * `account` to enable one of the user's EVM sub-accounts, which takes
   * its own owner login. Safe to call again: an enabled account gets the
   * same state back. It can take up to 30 s; a slow call ends as a
   * retryable 503 `SERVICE_UNAVAILABLE`, and calling again resumes it.
   */
  async enableRfq(options: EnableRfqOptions = {}): Promise<RfqEnableResult> {
    const account =
      options.account != null
        ? canonicalFelt(options.account)
        : this.accountState.address;
    return await this.rfq.enable(await this.ownerLogin(RFQ_LOGIN, account));
  }

  /**
   * Whether {@link listApprovals}, {@link revokeApproval} and
   * {@link enableRfq} work here without sending the user to the Paradex
   * app: false for an injected wallet unless `allowCrossSiteOwnerLogin` is
   * set.
   */
  get canManageApprovals(): boolean {
    return (
      this.params.wallet.kind !== 'injected' ||
      this.params.allowCrossSiteOwnerLogin === true
    );
  }

  private async ownerLogin(
    purpose: OwnerLoginPurpose,
    account: string = this.accountState.address,
  ): Promise<string> {
    if (!this.canManageApprovals) {
      throw new BuilderAppError(
        'OWNER_LOGIN_NEEDS_PARADEX_APP',
        purpose === APPROVALS_LOGIN
          ? `Listing and revoking approvals with an injected wallet signs in to the Paradex app, which the wallet flags as another site. Link the user to ${this.approvalsSettingsUrl}, or set allowCrossSiteOwnerLogin.`
          : `Enabling RFQ with an injected wallet signs in to the Paradex app, which the wallet flags as another site. Have the user enable RFQ in the Paradex app (${SIWE_DOMAINS[this.params.environment]}), or set allowCrossSiteOwnerLogin.`,
      );
    }
    return await this.ownerAuth.login(account);
  }

  /**
   * Withdraws to Ethereum, signed by the owner wallet with EIP-191 (one
   * `personal_sign` prompt). By default the funds go through StarkGate to
   * the owner's own address and are claimable on L1 once the block is
   * proven there.
   */
  async withdraw(params: BuilderWithdrawParams): Promise<WithdrawResult> {
    const token = params.token ?? 'USDC';
    const client = await this.evmOwnerClient();
    let bridgeCall = params.bridgeCall;
    if (bridgeCall == null) {
      const { receivableAmountChain } = await client.getReceivableAmount(
        token,
        params.amount,
      );
      bridgeCall = starkgateWithdrawCall({
        config: this.config,
        token,
        l1Recipient: this.ownerAddress,
        amountChain: receivableAmountChain,
      });
    }
    return await client.withdraw(token, params.amount, bridgeCall);
  }

  async waitForTransaction(
    hash: string,
    options?: Starknet.waitForTransactionOptions,
  ): Promise<Starknet.GetTransactionReceiptResponse> {
    return await (
      await this.evmOwnerClient()
    ).waitForTransaction(hash, options);
  }

  private async evmOwnerClient(): Promise<EvmOwnerClient> {
    this.withdrawClient ??= EvmOwnerClient.create({
      config: this.config,
      signer: walletEvmOwnerSigner(this.wallet),
      accountAddress: this.accountState.address,
    }).catch((error: unknown) => {
      this.withdrawClient = undefined;
      throw error;
    });
    return await this.withdrawClient;
  }

  /** The app's builder fee for an order of `size` at `price`, in USDC. */
  estimateFee(size: string, price: string, feeRate?: string): string {
    return estimateBuilderFee({
      size,
      price,
      feeRate: feeRate ?? this.builder.feeRate,
    });
  }

  /** A builder's stats, one row per window (the app's builder by default). */
  async builderStats(builderAccount?: string): Promise<BuilderStats[]> {
    return await this.codes.fetchStats(builderAccount ?? this.builder.account);
  }

  async leaderboard(
    window?: BuilderStatsWindow,
  ): Promise<BuilderLeaderboardRow[]> {
    return await this.codes.fetchLeaderboard(window);
  }
}

/**
 * A trading session that approves the app's builder. Calls act on the
 * grant's main account unless `account` names one of its sub-accounts.
 *
 * @experimental
 */
export class BuilderSession {
  /** @internal */
  constructor(
    readonly session: Session,
    readonly accounts: SessionAccounts,
    private readonly builder: Required<BuilderAppBuilder>,
  ) {}

  /** The main account the session trades. */
  get account(): string {
    return this.session.grant.account;
  }

  get expiresAt(): number {
    return this.session.grant.expiresAt;
  }

  /** Signs and places an order carrying the app's builder fee. */
  async placeOrder(order: BuilderOrder, account?: string): Promise<Order> {
    const builderFeeRate = order.builderFeeRate ?? this.builder.feeRate;
    // The grant's ceiling, not the app's current one: a restored session
    // may have been opened with a lower maxFeeRate.
    if (
      new BigNumber(builderFeeRate).isGreaterThan(
        this.session.grant.builder.maxFeeRate,
      )
    ) {
      throw new BuilderAppError(
        'BUILDER_FEE_RATE_OVER_APPROVAL',
        `builderFeeRate ${builderFeeRate} is above the session's approved ${this.session.grant.builder.maxFeeRate}`,
      );
    }
    return (await this.accounts.placeOrder(account ?? this.account, {
      ...order,
      builder: this.builder.account,
      builderFeeRate,
    })) as Order;
  }

  async cancelOrder(orderId: string, account?: string): Promise<void> {
    await this.accounts.cancelOrder(account ?? this.account, orderId);
  }

  async cancelOrderByClientId(
    clientId: string,
    account?: string,
  ): Promise<void> {
    await this.accounts.request(account ?? this.account, {
      method: 'DELETE',
      path: `/v1/orders/by_client_id/${encodeURIComponent(clientId)}`,
    });
  }

  /** Cancels every open order, or those in one market. */
  async cancelAllOrders(
    options: { readonly market?: string } = {},
    account?: string,
  ): Promise<void> {
    await this.accounts.request(account ?? this.account, {
      method: 'DELETE',
      path: `/v1/orders${queryString({ market: options.market })}`,
    });
  }

  async listOpenOrders(
    options: { readonly market?: string } = {},
    account?: string,
  ): Promise<readonly Order[]> {
    const body = await this.accounts.request(account ?? this.account, {
      method: 'GET',
      path: `/v1/orders${queryString({ market: options.market })}`,
    });
    return toPage<Order>(body, 'GET /v1/orders').results;
  }

  async listOrdersHistory(
    query: OrdersHistoryQuery = {},
    account?: string,
  ): Promise<Page<Order>> {
    const body = await this.accounts.request(account ?? this.account, {
      method: 'GET',
      path: `/v1/orders-history${queryString({
        ...fillsQueryParams(query),
        side: query.side,
        status: query.status,
        type: query.type,
        client_id: query.clientId,
      })}`,
    });
    return toPage<Order>(body, 'GET /v1/orders-history');
  }

  /** Fills, newest first, with the builder fee each paid. */
  async listFills(
    query: FillsQuery = {},
    account?: string,
  ): Promise<Page<Fill>> {
    const body = await this.accounts.request(account ?? this.account, {
      method: 'GET',
      path: `/v1/fills${queryString(fillsQueryParams(query))}`,
    });
    return toPage<Fill>(body, 'GET /v1/fills');
  }

  /**
   * The account's onboarding state. A new account reads `ONBOARDING` and
   * `is_deployed: false` until it deploys.
   */
  async accountInfo(account?: string): Promise<AccountInfo> {
    return (await this.accounts.request(account ?? this.account, {
      method: 'GET',
      path: '/v1/account/info',
    })) as AccountInfo;
  }

  async status(): Promise<GrantStatus> {
    return await this.accounts.status();
  }

  /**
   * Subscribes to a websocket channel, such as `orders.ALL`, `fills.ALL`,
   * `positions`, `account` or `bbo.BTC-USD-PERP`; returns the unsubscribe
   * function. Fills come without the builder fee: read it with
   * {@link listFills}. See {@link SessionAccounts.subscribe}.
   */
  async subscribe(
    channel: string,
    handler: (data: unknown) => void,
    account?: string,
  ): Promise<() => void> {
    return await this.accounts.subscribe(
      account ?? this.account,
      channel,
      handler,
    );
  }

  /**
   * Ends the session on the server and deletes its key from storage. Its
   * resting orders, TWAPs and untriggered stops are cancelled. With
   * `cancelOrders: false` only resting orders are kept: a grant that names
   * a builder still has its TWAPs and untriggered stops cancelled, and its
   * kept orders last until the approval ends, by revoke or expiry.
   *
   * The builder approval the grant carried stays active until it expires
   * (by default, when the last of the sessions that carried it would have
   * expired, unless {@link BuilderApp.approveBuilder} gave it its own
   * expiry). To end it too, call
   * {@link BuilderApp.revokeApproval}, which also revokes the account's
   * sessions naming the builder and cancels resting orders naming it. With
   * an injected wallet, link to {@link BuilderApp.approvalsSettingsUrl}
   * instead.
   */
  async revoke(
    options: { readonly cancelOrders?: boolean } = {},
  ): Promise<void> {
    await this.accounts.revoke(options);
  }

  /** Closes sockets and timers; the session stays valid. */
  close(): void {
    this.accounts.close();
  }
}

async function lookupAccount(
  transport: HttpTransport,
  apiUrl: string,
  ethAddress: string,
): Promise<BuilderAppAccount> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(ethAddress)) {
    throw new Error('Wallet address must be a 0x-prefixed 20-byte address');
  }
  const response = await transport({
    method: 'GET',
    url: `${apiUrl}/v1/onboarding${queryString({
      eth_address: ethAddress,
      account_signer_type: 'eip191',
    })}`,
    headers: {},
  });
  if (response.status < 200 || response.status >= 300) {
    throw new SessionApiError(response.status, response.body);
  }
  const body = (response.body ?? {}) as Record<string, unknown>;
  if (typeof body.address !== 'string' || typeof body.exists !== 'boolean') {
    throw new SessionApiError(response.status, {
      error: 'INVALID_RESPONSE',
      message: 'GET /v1/onboarding returned no address',
    });
  }
  if (body.account_signer_type !== 'eip191') {
    throw new BuilderAppError(
      'STARK_OWNED_ACCOUNT',
      "The wallet's Paradex account is Stark-owned; builder apps need an EVM-owned account",
    );
  }
  return { address: canonicalFelt(body.address), exists: body.exists };
}
