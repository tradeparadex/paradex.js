import {
  SessionApiError,
  type KnownSessionApiErrorCode,
} from './session-transport.js';
import {
  SessionGrantError,
  type SessionGrantErrorCode,
} from './session-typed-data.js';
import { WalletRejectedError } from './wallet.js';

/**
 * Builder-facing help for a Paradex API error: whether it is worth retrying
 * and a one-line hint to show or log.
 *
 * @experimental
 */
export interface ApiErrorDescription {
  /** The API error code, or an SDK code for errors raised locally. */
  readonly code: string;
  /** HTTP status; `undefined` for errors raised before any request. */
  readonly status: number | undefined;
  /** Whether the same call may succeed if retried later, unchanged. */
  readonly retryable: boolean;
  readonly hint: string;
}

interface Help {
  readonly retryable: boolean;
  readonly hint: string;
  /** Append the server's own reason, which names what is wrong. */
  readonly detail?: true;
}

const HELP: Partial<Record<KnownSessionApiErrorCode, Help>> = {
  BUILDER_CODES_NOT_ENABLED: {
    retryable: false,
    hint: 'Builder Codes is not enabled for this account yet.',
  },
  BUILDER_NOT_APPROVED: {
    retryable: false,
    hint: "The account has no live approval of this builder, or the session's grant names another builder. Approve the builder first.",
  },
  BUILDER_FEE_RATE_OVER_APPROVAL: {
    retryable: false,
    hint: "The order's builder fee rate is above the rate the user approved.",
    detail: true,
  },
  BUILDER_NOT_ONBOARDED: {
    retryable: false,
    hint: 'The builder account is not an onboarded Paradex account.',
  },
  BUILDER_APPROVAL_LIMIT_REACHED: {
    retryable: false,
    hint: 'The account has too many live builder approvals; revoke one first.',
  },
  BUILDER_APPROVAL_STALE: {
    retryable: true,
    hint: 'The approval was replaced or revoked in the same second it was signed; sign it again.',
  },
  RFQ_NOT_ENABLED: {
    retryable: false,
    hint: 'RFQ is not enabled for this account. The owner enables it with BuilderApp.enableRfq() or in the Paradex app.',
  },
  TOKEN_LIMIT_REACHED: {
    retryable: false,
    hint: 'The account has too many subkeys or tokens; revoke one and try again.',
  },
  SUBKEY_REVOKED: {
    retryable: false,
    hint: "The account's RFQ delegation subkey was revoked; contact Paradex support to restore RFQ access.",
  },
  INVALID_GRANT: {
    retryable: false,
    hint: 'The grant or approval is malformed, or asks for more than Paradex allows, such as a builder maxFeeRate above its limit.',
    detail: true,
  },
  INVALID_REQUEST_PARAMETER: {
    retryable: false,
    hint: "A request field is invalid; the error's data names the field.",
    detail: true,
  },
  VALIDATION_ERROR: {
    retryable: false,
    hint: 'The request failed validation.',
  },
  ONBOARDING_RATE_LIMITED: {
    retryable: true,
    hint: 'Too many new accounts were opened from this network; try again later.',
  },
  INSUFFICIENT_MIN_CHAIN_BALANCE: {
    retryable: false,
    hint: 'The wallet needs a minimum ETH or USDC balance on a supported chain to open an account, or a verified Privy login.',
  },
  PARENT_ADDRESS_ALREADY_ONBOARDED: {
    retryable: false,
    hint: 'This wallet already has a Paradex account.',
  },
  ETHEREUM_ADDRESS_BLOCKED: {
    retryable: false,
    hint: 'This wallet cannot use Paradex.',
  },
  ACCOUNT_NOT_ELIGIBLE: {
    retryable: false,
    hint: 'This account cannot take this action (for example a vault or sub-account where a main account is needed).',
  },
  SESSIONS_DISABLED: {
    retryable: false,
    hint: 'Sessions (or Builder Codes on a grant) are not enabled for this account yet.',
  },
  SESSION_LIMIT_REACHED: {
    retryable: false,
    hint: 'The account has too many live sessions; revoke one first.',
  },
  SESSION_REVOKED: { retryable: false, hint: 'The session was revoked.' },
  SESSION_EXPIRED: { retryable: false, hint: 'The session expired.' },
  GRANT_EXPIRED: {
    retryable: true,
    hint: "The signed message was outside the server's time window; check the device clock and sign again.",
  },
  INVALID_SIGNATURE: {
    retryable: false,
    hint: 'The wallet signature was refused. Contract wallets are not supported.',
  },
  EVM_SIGNATURE_VERIFICATION_FAILED: {
    retryable: false,
    hint: "The sign-in message was refused: wrong domain or chain, outside the server's time window, or already used.",
  },
  UNAUTHORIZED_ERROR: {
    retryable: false,
    hint: "Only the account owner's own login may do this.",
  },
  INVALID_TOKEN_SCOPE: {
    retryable: false,
    hint: 'A session cannot do this; the account owner must sign in.',
  },
  NOT_ONBOARDED: {
    retryable: true,
    hint: 'The account is not active yet (it may still be deploying).',
  },
  GEO_IP_BLOCK: {
    retryable: false,
    hint: 'Paradex is not available in this region.',
  },
  SERVICE_UNAVAILABLE: {
    retryable: true,
    hint: 'Paradex is temporarily unavailable.',
  },
  INTERNAL_ERROR: { retryable: true, hint: 'Paradex had an internal error.' },
  SYSTEM_STATUS_CANCEL_ONLY: {
    retryable: true,
    hint: 'The exchange is in cancel-only mode.',
  },
  SYSTEM_STATUS_POST_ONLY: {
    retryable: true,
    hint: 'The exchange is in post-only mode.',
  },
};

/** Codes of the errors the SDK raises itself, before any request. */
export type BuilderAppErrorCode =
  | 'STARK_OWNED_ACCOUNT'
  | 'OWNER_LOGIN_NEEDS_PARADEX_APP'
  | 'BUILDER_FEE_RATE_OVER_APPROVAL'
  | 'INVALID_ORDER';

/** `INVALID_ORDER` has none: its message is the reason. */
const BUILDER_APP_HELP: Partial<Record<BuilderAppErrorCode, string>> = {
  // The server raises it too; the SDK checks first.
  BUILDER_FEE_RATE_OVER_APPROVAL: HELP.BUILDER_FEE_RATE_OVER_APPROVAL?.hint,
  STARK_OWNED_ACCOUNT:
    "This wallet's Paradex account can't trade through builder apps yet; the user can keep using it in the Paradex app.",
  OWNER_LOGIN_NEEDS_PARADEX_APP:
    'Listing and revoking builder approvals, and enabling RFQ, with an injected wallet need the Paradex app: link the user to Paradex settings, Builder approvals, or have them enable RFQ there.',
};

/**
 * An error the SDK raises itself, with a stable code for
 * {@link describeApiError}.
 *
 * @experimental
 */
export class BuilderAppError extends Error {
  readonly code: BuilderAppErrorCode;
  /** `options.cause` is the error this one wraps, as `Error`'s own `cause`. */
  constructor(
    code: BuilderAppErrorCode,
    message: string,
    options: { readonly cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'BuilderAppError';
    this.code = code;
    if ('cause' in options) {
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        writable: true,
        configurable: true,
      });
    }
  }
}

/** Codes only the SDK raises, never the server. */
type SdkOnlyErrorCode = Exclude<
  'WALLET_REJECTED' | SessionGrantErrorCode | BuilderAppErrorCode,
  KnownSessionApiErrorCode
>;

/** Codes {@link describeApiError} gives an error that carries none. */
type DerivedErrorCode = 'NETWORK_ERROR' | 'UNKNOWN' | `HTTP_${number}`;

declare const derivedCode: unique symbol;

/**
 * A type no value has: `isApiErrorCode` narrows to it when the code says
 * nothing about the class, so a false answer drops no type either.
 */
export interface DerivedApiErrorCode<C extends string> {
  readonly [derivedCode]: C;
}

/**
 * What `isApiErrorCode(error, C)` narrows `error` to: the classes that can
 * carry `C`, with `code` fixed to `C` so an error of the same class with
 * another code is left in the other branch. `NETWORK_ERROR` narrows only to
 * `TypeError`, and `UNKNOWN` or a `string` code not at all, without
 * dropping a type when the answer is false.
 */
export type ApiErrorWithCode<C extends string> = string extends C
  ? DerivedApiErrorCode<C>
  : C extends DerivedErrorCode
    ? C extends `HTTP_${number}`
      ? SessionApiError & { readonly code: undefined }
      : C extends 'NETWORK_ERROR'
        ? TypeError & DerivedApiErrorCode<C>
        : DerivedApiErrorCode<C>
    :
        | (C extends 'WALLET_REJECTED' ? WalletRejectedError : never)
        | (C extends SessionGrantErrorCode
            ? SessionGrantError & { readonly code: C }
            : never)
        | (C extends BuilderAppErrorCode
            ? BuilderAppError & { readonly code: C }
            : never)
        | (C extends SdkOnlyErrorCode
            ? never
            : SessionApiError & { readonly code: C });

/**
 * Whether {@link describeApiError} reports `code` for `error`, whether the
 * server or the SDK raised it. It narrows to the classes that can carry the
 * code, so a server-only code such as `INVALID_REQUEST_PARAMETER` gives a
 * `SessionApiError` with its `data`.
 */
export function isApiErrorCode<
  C extends
    | KnownSessionApiErrorCode
    | BuilderAppErrorCode
    | SessionGrantErrorCode
    | DerivedErrorCode
    | 'WALLET_REJECTED'
    | (string & Record<never, never>),
>(error: unknown, code: C): error is ApiErrorWithCode<C> {
  return describeApiError(error).code === code;
}

/** `hint`, then the fields the server named or else its message. */
function withReason(hint: string, error: SessionApiError): string {
  const fields = Object.entries(error.data ?? {}).map(
    ([field, why]) =>
      `${field}: ${typeof why === 'string' ? why : JSON.stringify(why)}`,
  );
  const message = (error.body as { message?: unknown } | null)?.message;
  // A request the server could not parse names the field in `message`;
  // its data is only `{ param, expected, got }`.
  const bindError =
    typeof message === 'string' &&
    ['param', 'expected', 'got'].every((key) => key in (error.data ?? {}));
  const reason =
    fields.length > 0 && !bindError
      ? fields.join('; ')
      : typeof message === 'string'
        ? message
        : '';
  return reason === '' ? hint : `${hint} Reason: ${reason}`;
}

/** The code's hint and the error's own message, which has the values. */
function builderAppHint(error: BuilderAppError): string {
  const hint = BUILDER_APP_HELP[error.code];
  if (hint == null) return error.message;
  return error.code === 'BUILDER_FEE_RATE_OVER_APPROVAL'
    ? `${hint} Reason: ${error.message}`
    : hint;
}

/** A code, whether it retries and a hint for any error the SDK throws. */
export function describeApiError(error: unknown): ApiErrorDescription {
  if (error instanceof WalletRejectedError) {
    return {
      code: 'WALLET_REJECTED',
      status: undefined,
      retryable: true,
      hint: 'The user rejected the wallet prompt.',
    };
  }
  if (error instanceof BuilderAppError) {
    return {
      code: error.code,
      status: undefined,
      retryable: false,
      hint: builderAppHint(error),
    };
  }
  if (error instanceof SessionGrantError) {
    return {
      code: error.code,
      status: undefined,
      retryable: false,
      hint: error.message,
    };
  }
  if (error instanceof SessionApiError) {
    const help =
      error.code != null
        ? HELP[error.code as KnownSessionApiErrorCode]
        : undefined;
    const status = error.status;
    return {
      code: error.code ?? `HTTP_${status}`,
      status,
      retryable: help?.retryable ?? (status === 429 || status >= 500),
      hint:
        help == null
          ? error.message
          : help.detail === true
            ? withReason(help.hint, error)
            : help.hint,
    };
  }
  // `fetch` rejects with a TypeError when the request never got an answer:
  // "fetch failed" (Node), "Failed to fetch" (Chrome), "NetworkError when
  // attempting to fetch resource." (Firefox), "Load failed" (Safari).
  if (
    error instanceof TypeError &&
    /^(fetch failed|Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/.test(
      error.message,
    )
  ) {
    return {
      code: 'NETWORK_ERROR',
      status: undefined,
      retryable: true,
      hint: `Paradex could not be reached: ${error.message}`,
    };
  }
  return {
    code: 'UNKNOWN',
    status: undefined,
    retryable: false,
    hint: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Why Paradex cancelled an order naming a builder, as the order's
 * `cancel_reason` reads.
 */
export type BuilderCancelReason =
  | 'BUILDER_FEES_DISABLED'
  | 'BUILDER_FEE_INVALID'
  | 'BUILDER_APPROVAL_EXPIRED'
  | 'BUILDER_APPROVAL_REVOKED'
  | 'BUILDER_FEE_RATE_OVER_APPROVAL';
