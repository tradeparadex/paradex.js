import * as _Account from './account.js';
import * as _ApiErrors from './api-errors.js';
import * as _Client from './client.js';
import * as _Config from './config.js';
import * as _Signer from './ethereum-signer.js';
import * as _EvmOwnerClient from './evm-owner-client.js';
import * as _EvmOwnerSigner from './evm-owner-signer.js';
import * as _SessionKey from './session-key.js';
import * as _SessionOwnerSigner from './session-owner-signer.js';
import * as _SessionTypedData from './session-typed-data.js';
import * as _Wallet from './wallet.js';

// Recommended: High-level client interface
export const Client = {
  fromEthSigner: async (params: _Client.CreateClientFromEthSignerParams) =>
    await _Client.ParadexClient.createFromEthSigner(params),
  fromStarknetAccount: async (
    params: _Client.CreateClientFromStarknetAccountParams,
  ) => await _Client.ParadexClient.createFromStarknetAccount(params),
  /**
   * Client for an EVM-owned (EIP-191) account: every transaction is signed
   * by the owner wallet. No Stark key is derived.
   */
  fromEvmOwner: async (
    params: _EvmOwnerClient.CreateClientFromEvmOwnerParams,
  ) => await _EvmOwnerClient.EvmOwnerClient.create(params),
};

export const Config = {
  fetch: _Config.fetchConfig,
};

export const Onboarding = {
  fetch: _Account.fetchOnboarding,
};

export const Signer = {
  fromEthers: _Signer.ethersSignerAdapter,
};

/** Owner signers for EVM-owned (EIP-191) accounts, for `Client.fromEvmOwner`. */
export const EvmOwnerSigner = {
  fromEthers: _EvmOwnerSigner.evmOwnerSignerFromEthers,
  fromViem: _EvmOwnerSigner.evmOwnerSignerFromViem,
  fromEip1193: _EvmOwnerSigner.evmOwnerSignerFromEip1193,
};

/**
 * The user's EVM wallet for `BuilderApp`: an injected wallet, a Privy
 * embedded wallet, or an ethers signer.
 * @experimental
 */
export const Wallet = {
  fromEip1193: _Wallet.walletFromEip1193,
  fromPrivy: _Wallet.walletFromPrivy,
  fromEthers: _Wallet.walletFromEthers,
};

/** Help for Paradex API errors. @experimental */
export const Errors = {
  isCode: _ApiErrors.isApiErrorCode,
  describe: _ApiErrors.describeApiError,
};

export const Bridge = {
  starkgateWithdrawCall: _EvmOwnerClient.starkgateWithdrawCall,
};

/**
 * Session grant typed data and hashing.
 * @experimental The server side of sessions is not released yet.
 */
export const SessionTypedData = {
  createGrant: _SessionTypedData.createSessionGrant,
  createBuilderApproval: _SessionTypedData.createBuilderApproval,
  validateBuilderApproval: _SessionTypedData.validateBuilderApproval,
  buildBuilderApprovalEip712: _SessionTypedData.buildBuilderApprovalEip712,
  validateGrant: _SessionTypedData.validateSessionGrant,
  validatePasskeyGrant: _SessionTypedData.validatePasskeyGrant,
  validateMint: _SessionTypedData.validateSessionMint,
  buildGrantEip712: _SessionTypedData.buildSessionGrantEip712,
  buildGrantSnip12: _SessionTypedData.buildSessionGrantSnip12,
  buildPasskeyGrantEip712: _SessionTypedData.buildPasskeyGrantEip712,
  buildPasskeyGrantSnip12: _SessionTypedData.buildPasskeyGrantSnip12,
  buildMintEip712: _SessionTypedData.buildSessionMintEip712,
  buildMintSnip12: _SessionTypedData.buildSessionMintSnip12,
  hashEip712: _SessionTypedData.hashEip712,
  hashSnip12: _SessionTypedData.hashSnip12,
  generateNonce: _SessionTypedData.generateSessionNonce,
  mintChallenge: _SessionTypedData.sessionMintChallenge,
  grantAccounts: _SessionTypedData.grantAccounts,
  assertGrantActive: _SessionTypedData.assertGrantActive,
  assertMintWithinCeiling: _SessionTypedData.assertMintWithinCeiling,
  summarizeGrant: _SessionTypedData.summarizeGrant,
  lossSummary: _SessionTypedData.lossSummary,
  marketCovers: _SessionTypedData.marketCovers,
  maxSessionTtl: _SessionTypedData.maxSessionTtl,
};

/**
 * Session connector: open a session with one owner signature, then trade
 * every account the grant lists with the session key.
 * @experimental The shapes of `/v2/sessions` may change.
 */
export const Session = {
  ownerSignerFromEip1193: _SessionOwnerSigner.eip1193OwnerSigner,
  ownerSignerFromExternal: _SessionOwnerSigner.externalOwnerSigner,
  memoryStorage: _SessionKey.memorySessionStorage,
  indexedDbStorage: _SessionKey.indexedDbSessionStorage,
};

export {
  ALL_LIMITS,
  BUILDER_APPROVAL_TTL_MAX,
  CEILING_LIMITS,
  DEFAULT_ENFORCED_LIMITS,
  DEFAULT_LIMIT_CAPS,
  LONGEST_SESSION,
  MAX_GRANT_SUBACCOUNTS,
  MINT_HASH_ACCOUNT,
  SessionGrantError,
  UNCAPPED_LIMITS,
} from './session-typed-data.js';
export { SessionConnector } from './session-connector.js';
export {
  BuilderApp,
  BuilderSession,
  estimateBuilderFee,
  SIWE_DOMAINS,
} from './builder-app.js';
export type {
  ApproveBuilderOptions,
  BuilderAppAccount,
  BuilderAppBuilder,
  BuilderAppEnvironment,
  BuilderAppParams,
  BuilderOrder,
  BuilderSessionScope,
  BuilderWithdrawParams,
  EstimateBuilderFeeParams,
  EnableRfqOptions,
  OpenBuilderSessionOptions,
} from './builder-app.js';
export type { OnboardOptions } from './owner-auth.js';
export { WalletRejectedError } from './wallet.js';
export type {
  ParadexWallet,
  WalletFromEip1193Params,
  WalletFromEthersParams,
  WalletFromPrivyParams,
} from './wallet.js';
export { BuilderAppError } from './api-errors.js';
export type {
  ApiErrorDescription,
  ApiErrorWithCode,
  DerivedApiErrorCode,
  BuilderAppErrorCode,
  BuilderCancelReason,
} from './api-errors.js';
export type {
  AccountInfo,
  Fill,
  FillsQuery,
  OnboardingStatus,
  Order,
  OrderStatus,
  OrdersHistoryQuery,
  Page,
} from './trading.js';
export { BuilderCodesClient } from './builder-codes.js';
export type {
  BuilderApprovalRecord,
  BuilderApprovalStatus,
  BuilderCodesClientParams,
  BuilderLeaderboardRow,
  BuilderRef,
  BuilderStats,
  BuilderStatsWindow,
  ListBuilderApprovalsOptions,
} from './builder-codes.js';
export { RfqClient } from './rfq.js';
export type { RfqClientParams, RfqEnableResult } from './rfq.js';
export { DeterminismGuardError, isContractCode } from './determinism-guard.js';
export { SessionAccounts } from './session-accounts.js';
export {
  SessionApiError,
  /** The error every Paradex REST call throws; the same class as `SessionApiError`. */
  SessionApiError as ParadexApiError,
} from './session-transport.js';
export { SessionKey } from './session-key.js';

// Export types for TypeScript users
export type {
  AddressDerivationOptions,
  OnboardingInfo,
  OnboardingDerivationInfo,
} from './account.js';
export type {
  ParadexClient,
  CreateClientFromEthSignerParams,
  CreateClientFromStarknetAccountParams,
  TokenBalance,
  SocializedLossFactor,
  ReceivableAmount,
  MaxWithdraw,
  WithdrawResult,
} from './client.js';
export type { ParadexConfig } from './config.js';
export type {
  CreateClientFromEvmOwnerParams,
  EvmOwnerClient,
  StarkgateWithdrawCallParams,
} from './evm-owner-client.js';
export type {
  EvmOwnerSigner as EvmOwnerSignerInterface,
  EvmOwnerSignerFromEip1193Params,
  EvmOwnerSignerFromViemParams,
  ViemMessageSigner,
} from './evm-owner-signer.js';
export type { EthereumSigner } from './ethereum-signer.js';
export type {
  DeterminismGuardErrorCode,
  DeterminismGuardOptions,
  DeterminismGuardResult,
  EthCodeProvider,
} from './determinism-guard.js';
export type { Hex } from './types.js';
export type { Eip712TypedData, Eip712Domain } from './eip712.js';
export type {
  AssertMintOptions,
  Builder,
  BuilderApproval,
  Ceiling,
  CreateBuilderApprovalParams,
  CreateSessionGrantParams,
  LimitCaps,
  LimitName,
  LimitOptions,
  Limits,
  Passkey,
  PasskeyGrant,
  SessionEnvironment,
  SessionGrant,
  SessionGrantErrorCode,
  SessionMint,
  SessionScope,
  SessionType,
  ValidatePasskeyGrantOptions,
} from './session-typed-data.js';
export type {
  ApproveBuilderParams,
  EvmSubaccount,
  OpenSessionParams,
  RegisteredBuilderApproval,
  Session as RegisteredSession,
  SessionConnectorParams,
  SessionOnboardingParams,
  SessionUtm,
} from './session-connector.js';
export type {
  GrantState,
  GrantStatus,
  RevokeOptions,
  SessionAccountsParams,
  SessionRequest,
  SubscriptionHandler,
} from './session-accounts.js';
export type { OrderSide, OrderType, SessionOrder } from './session-auth.js';
export type { SessionStorage, StoredSession } from './session-key.js';
export type {
  Eip1193Provider,
  OwnerSignRequest,
  SessionOwnerSigner,
} from './session-owner-signer.js';
export type {
  HttpRequest,
  HttpResponse,
  HttpTransport,
  KnownSessionApiErrorCode,
  SessionApiErrorCode,
  WebSocketFactory,
  WebSocketLike,
} from './session-transport.js';
