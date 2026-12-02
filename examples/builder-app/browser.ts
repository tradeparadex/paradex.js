/**
 * Browser snippets for a builder app: connect an injected wallet or a Privy
 * embedded wallet, then use the same `BuilderApp` either way. Not run as a
 * script; copy the parts you need.
 */
import * as Paradex from '../../src/index.js';

declare const window: {
  ethereum?: Paradex.Eip1193Provider;
  open: (url: string, target: string, features: string) => unknown;
};

const BUILDER = {
  account: '0x<your builder account>',
  feeRate: '0.0005', // 5 bps on each order
  maxFeeRate: '0.001', // what the user approves; lets you raise the fee later
};

/** MetaMask, Rabby or any injected wallet. */
export async function connectInjected(): Promise<Paradex.BuilderApp> {
  if (window.ethereum == null) throw new Error('No wallet found');
  return await Paradex.BuilderApp.connect({
    environment: 'testnet',
    wallet: Paradex.Wallet.fromEip1193({ provider: window.ethereum }),
    builder: BUILDER,
  });
}

/**
 * A Privy embedded wallet, from `useWallets()` and `usePrivy()`:
 *
 *   const embedded = wallets.find((w) => w.walletClientType === 'privy');
 *   const app = await connectPrivy(
 *     await embedded.getEthereumProvider(), embedded.address, getAccessToken);
 */
export async function connectPrivy(
  provider: Paradex.Eip1193Provider,
  address: string,
  getAccessToken: () => Promise<string | null>,
): Promise<Paradex.BuilderApp> {
  return await Paradex.BuilderApp.connect({
    environment: 'testnet',
    wallet: Paradex.Wallet.fromPrivy({ provider, address, getAccessToken }),
    builder: BUILDER,
  });
}

/** Restores the user's session after a reload, or opens one. */
export async function startTrading(
  app: Paradex.BuilderApp,
): Promise<Paradex.BuilderSession> {
  const restored = await app.restoreSession({
    onDropped: () => {
      // The user revoked the session or it expired: ask them to reconnect.
    },
  });
  if (restored != null) return restored;
  try {
    return await app.openSession({ label: 'My builder app' });
  } catch (error) {
    const { code, hint, retryable } = Paradex.Errors.describe(error);
    // e.g. BUILDER_CODES_NOT_ENABLED, ONBOARDING_RATE_LIMITED,
    // INSUFFICIENT_MIN_CHAIN_BALANCE, WALLET_REJECTED
    throw new Error(`${code}: ${hint}${retryable ? ' (try again)' : ''}`);
  }
}

/** Places a market order that pays the app's builder fee. */
export async function buy(
  session: Paradex.BuilderSession,
  market: string,
  size: string,
): Promise<Paradex.Order> {
  return await session.placeOrder({
    market,
    side: 'BUY',
    type: 'MARKET',
    size,
  });
}

/**
 * The settings page: list approvals and let the user revoke the app's. An
 * injected wallet would warn that the owner login is for another site, so
 * those users go to the Paradex app's settings page instead.
 */
export async function settings(app: Paradex.BuilderApp): Promise<void> {
  if (!app.canManageApprovals) {
    window.open(app.approvalsSettingsUrl, '_blank', 'noopener');
    return;
  }
  const approvals = await app.listApprovals({ includeInactive: true });
  console.log(approvals.map((a) => `${a.builder.account} ${a.status}`));
  await app.revokeApproval();
}
