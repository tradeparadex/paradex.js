export interface AcmeConfig {
  readonly builderAccount: string;
  readonly feeRate: string;
  readonly maxFeeRate: string;
}

export const MARKET = 'BTC-USD-PERP';
export const APP_NAME = 'Acme Trade';

/** Throws when the builder account is missing. */
export function readConfig(
  env: Record<string, string | undefined>,
): AcmeConfig {
  const builderAccount = env.VITE_BUILDER_ACCOUNT ?? '';
  if (!/^0x[0-9a-fA-F]+$/.test(builderAccount)) {
    throw new Error(
      'Set VITE_BUILDER_ACCOUNT to your builder account in .env.local',
    );
  }
  const feeRate = env.VITE_FEE_RATE || '0.0005';
  return {
    builderAccount,
    feeRate,
    maxFeeRate: env.VITE_MAX_FEE_RATE || feeRate,
  };
}
