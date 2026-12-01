import { BigNumber } from 'bignumber.js';
import * as Starknet from 'starknet';

import { fetchOnboarding } from './account.js';
import type {
  ReceivableAmount,
  SocializedLossFactor,
  WithdrawResult,
} from './client.js';
import type { ParadexConfig } from './config.js';
import {
  createEip191StarknetSigner,
  type EvmOwnerSigner,
} from './evm-owner-signer.js';
import { DefaultProvider } from './paraclear-provider.js';
import * as Paraclear from './paraclear.js';
import type { Hex } from './types.js';

/**
 * L2 gas reserved for `__validate__` on an EIP-191 account. Validation runs
 * keccak256 and a secp256k1 ecrecover in Cairo, a fixed cost of about 17.3M
 * L2 gas whatever the call does; this leaves headroom over it.
 */
export const EVM_VALIDATE_L2_GAS = 25_000_000n;

/**
 * The fee is estimated with `SKIP_VALIDATE`, so the wallet is asked to sign
 * once, not twice. The estimate then leaves out `__validate__`, whose cost
 * is fixed, so it is added rather than scaled: a multiplier on a cheap
 * call's estimate falls short of it and the transaction runs out of gas.
 * Execution gets 50% headroom because the estimate runs at `pre_confirmed`
 * and execution at inclusion can cost more.
 */
export function withEvmValidationGas(
  bounds: Starknet.ResourceBoundsBN,
): Starknet.ResourceBoundsBN {
  const estimated = BigInt(bounds.l2_gas.max_amount);
  return {
    ...bounds,
    l2_gas: {
      ...bounds.l2_gas,
      max_amount: (estimated * 3n) / 2n + EVM_VALIDATE_L2_GAS,
    },
  };
}

export interface CreateClientFromEvmOwnerParams {
  readonly config: ParadexConfig;
  /** The EVM wallet that owns the account. See `EvmOwnerSigner`. */
  readonly signer: EvmOwnerSigner;
  /**
   * The EVM-owned account to act on. Defaults to the wallet's main account,
   * looked up with `GET /onboarding?eth_address=…&account_signer_type=eip191`.
   * Pass it for an EVM sub-account the same wallet owns.
   */
  readonly accountAddress?: string;
  /**
   * Paradex REST API base URL for the account lookup.
   * Defaults to `config.paradexApiUrl`.
   */
  readonly apiUrl?: string;
}

/**
 * Client for an EVM-owned (EIP-191) Paradex account, whose on-chain owner is
 * an EVM wallet rather than a Stark key. Every transaction is signed by the
 * owner wallet with `personal_sign` over the Starknet transaction hash.
 *
 * No Stark key is derived: `Client.fromEthSigner` derives a key for a
 * different (Stark-owned) account and must not be used for these accounts.
 *
 * Balance reads (`getTokenBalance`, `getMaxWithdraw`) are not offered: the
 * Paradex full node returns account data only to authenticated callers. Use
 * the REST API (`GET /v1/balance`) with the account's JWT instead.
 */
export class EvmOwnerClient {
  private constructor(
    private readonly config: ParadexConfig,
    private readonly provider: DefaultProvider,
    private readonly account: Starknet.Account,
    private readonly ownerAddress: string,
  ) {}

  static async create({
    config,
    signer,
    accountAddress,
    apiUrl,
  }: CreateClientFromEvmOwnerParams): Promise<EvmOwnerClient> {
    const ownerAddress = await signer.getAddress();
    if (!/^0x[0-9a-fA-F]{40}$/.test(ownerAddress)) {
      throw new Error(
        'EVM owner signer returned an invalid address; expected a 0x-prefixed 20-byte address',
      );
    }

    const address = accountAddress ?? (await lookupAccount());
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(address)) {
      throw new Error('accountAddress must be a 0x-prefixed Starknet address');
    }

    // No credentials: the provider never signs full-node auth headers, which
    // need a Stark key this account does not have.
    const provider = new DefaultProvider(config);
    const account = new Starknet.Account({
      provider,
      address,
      signer: createEip191StarknetSigner(signer, ownerAddress),
    });
    return new EvmOwnerClient(config, provider, account, ownerAddress);

    async function lookupAccount(): Promise<string> {
      const resolvedApiUrl = apiUrl ?? config.paradexApiUrl;
      if (resolvedApiUrl == null || resolvedApiUrl === '') {
        throw new Error(
          'Looking up the account needs an API URL: pass apiUrl or accountAddress, or use a config from Config.fetch()',
        );
      }
      const info = await fetchOnboarding({
        apiUrl: resolvedApiUrl,
        ethAddress: ownerAddress,
      });
      if (info.accountSignerType !== 'eip191') {
        throw new Error(
          `The wallet's Paradex account is not EVM-owned (signer type ${info.accountSignerType}); use Client.fromEthSigner`,
        );
      }
      if (!info.exists) {
        throw new Error(
          'This wallet has no EVM-owned Paradex account yet; onboard it in the Paradex app first',
        );
      }
      return info.address;
    }
  }

  /** The Paradex (Starknet) account address. */
  getAddress(): string {
    return this.account.address;
  }

  /** The EVM wallet that owns the account and signs its transactions. */
  getOwnerAddress(): string {
    return this.ownerAddress;
  }

  async getSocializedLossFactor(): Promise<SocializedLossFactor> {
    return await Paraclear.getSocializedLossFactor({
      provider: this.provider,
      config: this.config,
    });
  }

  /** The amount a withdrawal of `amount` delivers after socialized loss. */
  async getReceivableAmount(
    token: string,
    amount: string,
  ): Promise<ReceivableAmount> {
    return await Paraclear.getReceivableAmount({
      provider: this.provider,
      config: this.config,
      token,
      amount,
    });
  }

  /**
   * Withdraws `amount` of `token` from Paraclear and runs `bridgeCall` in the
   * same atomic transaction, signed by the owner wallet (one signature
   * prompt).
   *
   * `paraclear.withdraw` moves the funds to the account contract's own
   * Starknet token balance; the bridge call must then move them out (for
   * example `starkgateWithdrawCall`). Build it for the receivable amount
   * from `getReceivableAmount`. Do not use `paraclear.transfer` as a bridge
   * call: it credits another Paradex account's Paraclear balance, not the
   * bridge.
   */
  async withdraw(
    token: string,
    amount: string,
    bridgeCall: Starknet.Call | readonly Starknet.Call[],
  ): Promise<WithdrawResult> {
    const amountBn = new BigNumber(amount);
    if (amountBn.isNaN() || !amountBn.isGreaterThan(0)) {
      throw new Error('Invalid amount');
    }
    const calls = Paraclear.buildWithdrawCalls({
      config: this.config,
      token,
      amount,
      bridgeCall,
    });
    return await this.execute(calls);
  }

  /**
   * Signs and sends any invoke from the account with the owner wallet.
   * @advanced Prefer `withdraw`.
   */
  async execute(
    calls: Starknet.Call | readonly Starknet.Call[],
  ): Promise<WithdrawResult> {
    const batch = Array.isArray(calls)
      ? [...(calls as readonly Starknet.Call[])]
      : [calls as Starknet.Call];
    const blockIdentifier = Starknet.BlockTag.PRE_CONFIRMED;
    const nonce = await this.account.getNonce(blockIdentifier);
    const fees = await this.account.estimateInvokeFee(batch, {
      blockIdentifier,
      nonce,
      tip: 0n,
      skipValidate: true,
    });
    const result = await this.account.execute(batch, {
      nonce,
      tip: 0n,
      resourceBounds: withEvmValidationGas(fees.resourceBounds),
    });
    return { hash: result.transaction_hash as Hex };
  }

  async waitForTransaction(
    txHash: string,
    options?: Starknet.waitForTransactionOptions,
  ): Promise<Starknet.GetTransactionReceiptResponse> {
    return await this.provider.waitForTransaction(txHash, options);
  }

  /** The underlying provider (unauthenticated full-node RPC). */
  getProvider(): DefaultProvider {
    return this.provider;
  }
}

export interface StarkgateWithdrawCallParams {
  readonly config: ParadexConfig;
  /** Token symbol, e.g. `'USDC'`. */
  readonly token: string;
  /** Ethereum (L1) address that receives the funds. */
  readonly l1Recipient: string;
  /**
   * Amount in the token's own decimals, normally `receivableAmountChain`
   * from `getReceivableAmount`.
   */
  readonly amountChain: string;
}

/**
 * The StarkGate bridge call that sends a withdrawn amount to Ethereum: the
 * funds are claimable on L1 once the Starknet block is proven there.
 */
export function starkgateWithdrawCall({
  config,
  token,
  l1Recipient,
  amountChain,
}: StarkgateWithdrawCallParams): Starknet.Call {
  const tokenConfig = config.bridgedTokens[token];
  if (tokenConfig == null) {
    throw new Error(`Token ${token} is not supported`);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(l1Recipient)) {
    throw new Error('l1Recipient must be a 0x-prefixed 20-byte address');
  }
  if (!/^[0-9]+$/.test(amountChain) || BigInt(amountChain) === 0n) {
    throw new Error('amountChain must be a positive integer string');
  }
  const amount = Starknet.uint256.bnToUint256(amountChain);
  return {
    contractAddress: tokenConfig.l2BridgeAddress,
    entrypoint: 'initiate_token_withdraw',
    calldata: [
      tokenConfig.l1TokenAddress,
      l1Recipient,
      Starknet.num.toHex(amount.low),
      Starknet.num.toHex(amount.high),
    ],
  };
}
