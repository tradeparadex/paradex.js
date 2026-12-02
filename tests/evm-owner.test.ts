import { ethers } from 'ethers';
import * as Starknet from 'starknet';

import {
  EVM_VALIDATE_L2_GAS,
  EvmOwnerClient,
  starkgateWithdrawCall,
  withEvmValidationGas,
} from '../src/evm-owner-client';
import {
  createEip191StarknetSigner,
  evmOwnerSignerFromEip1193,
  evmOwnerSignerFromEthers,
  evmOwnerSignerFromViem,
  formatEip191Signature,
  txHashBytes,
} from '../src/evm-owner-signer';
import * as Paradex from '../src/index';

import { configFactory } from './factories/paradex-config';

// Hardhat's well-known test key #0; not a secret.
const wallet = new ethers.Wallet(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const ACCOUNT =
  '0x5bf284b60aeaf2aefec6032953cda8dd10d9a0add98306f0565e4e41dcd3e44';
const TX_HASH =
  '0x2f8a1b9c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccdd';

function signatureParts(sig: string): { r: bigint; s: bigint; v: number } {
  const split = ethers.Signature.from(sig);
  return { r: BigInt(split.r), s: BigInt(split.s), v: split.yParity };
}

describe('txHashBytes', () => {
  test('left-pads the hash to 32 bytes', () => {
    const bytes = txHashBytes('0x1');
    expect(bytes).toHaveLength(32);
    expect(bytes[31]).toBe(1);
    expect(bytes.slice(0, 31).every((b) => b === 0)).toBe(true);
  });

  test('refuses a value over 32 bytes', () => {
    expect(() => txHashBytes(`0x1${'0'.repeat(64)}`)).toThrow('32 bytes');
  });
});

describe('formatEip191Signature', () => {
  test('encodes [1, Eip191, owner, r, s, y_parity] for the owner', async () => {
    const sig = await wallet.signMessage(txHashBytes(TX_HASH));
    const { r, s, v } = signatureParts(sig);

    const encoded = formatEip191Signature(wallet.address, TX_HASH, sig);

    const rU = Starknet.uint256.bnToUint256(r);
    const sU = Starknet.uint256.bnToUint256(s);
    expect(encoded).toEqual([
      '0x1',
      '0x3',
      Starknet.num.toHex(wallet.address),
      Starknet.num.toHex(rU.low),
      Starknet.num.toHex(rU.high),
      Starknet.num.toHex(sU.low),
      Starknet.num.toHex(sU.high),
      Starknet.num.toHex(v),
    ]);
  });

  test('accepts v as 0/1 as well as 27/28', async () => {
    const sig = await wallet.signMessage(txHashBytes(TX_HASH));
    const v = parseInt(sig.slice(-2), 16);
    const raw = `${sig.slice(0, -2)}${(v - 27).toString(16).padStart(2, '0')}`;
    expect(formatEip191Signature(wallet.address, TX_HASH, raw)).toEqual(
      formatEip191Signature(wallet.address, TX_HASH, sig),
    );
  });

  test('converts a high-s signature to its low-s form', async () => {
    const sig = await wallet.signMessage(txHashBytes(TX_HASH));
    const { r, s, v } = signatureParts(sig);
    const n = BigInt(
      '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
    );
    const highS = `0x${r.toString(16).padStart(64, '0')}${(n - s)
      .toString(16)
      .padStart(64, '0')}${(v === 0 ? 28 : 27).toString(16)}`;
    expect(formatEip191Signature(wallet.address, TX_HASH, highS)).toEqual(
      formatEip191Signature(wallet.address, TX_HASH, sig),
    );
  });

  test('refuses a signature over the hex text instead of the bytes', async () => {
    const paddedHex = `0x${TX_HASH.slice(2).padStart(64, '0')}`;
    const sig = await wallet.signMessage(paddedHex);
    expect(() => formatEip191Signature(wallet.address, TX_HASH, sig)).toThrow(
      'not the account owner',
    );
  });

  test('refuses a signature from another wallet', async () => {
    const other = ethers.Wallet.createRandom();
    const sig = await other.signMessage(txHashBytes(TX_HASH));
    expect(() => formatEip191Signature(wallet.address, TX_HASH, sig)).toThrow(
      'not the account owner',
    );
  });

  test('refuses a contract-wallet length signature', () => {
    expect(() =>
      formatEip191Signature(wallet.address, TX_HASH, `0x${'ab'.repeat(100)}`),
    ).toThrow('65-byte');
  });
});

describe('owner signer adapters', () => {
  test('ethers signs the hash bytes', async () => {
    const signer = evmOwnerSignerFromEthers(wallet);
    expect(await signer.getAddress()).toBe(wallet.address);
    const bytes = txHashBytes(TX_HASH);
    expect(await signer.signMessage(bytes)).toBe(
      await wallet.signMessage(bytes),
    );
  });

  test('viem passes the bytes as raw hex', async () => {
    const signMessage = jest.fn().mockResolvedValue('0xsig');
    const signer = evmOwnerSignerFromViem({
      client: { signMessage },
      account: wallet.address,
    });
    expect(await signer.getAddress()).toBe(wallet.address);
    await signer.signMessage(txHashBytes('0xabc'));
    expect(signMessage).toHaveBeenCalledWith({
      account: wallet.address,
      message: { raw: `0x${'0'.repeat(61)}abc` },
    });
  });

  test('EIP-1193 uses personal_sign with the hash hex and the address', async () => {
    const request = jest.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_requestAccounts') return [wallet.address];
      return '0xsig';
    });
    const signer = evmOwnerSignerFromEip1193({ provider: { request } });
    expect(await signer.signMessage(txHashBytes('0x1'))).toBe('0xsig');
    expect(request).toHaveBeenLastCalledWith({
      method: 'personal_sign',
      params: [`0x${'0'.repeat(63)}1`, wallet.address],
    });
  });
});

describe('createEip191StarknetSigner', () => {
  const details: Starknet.V3InvocationsSignerDetails = {
    walletAddress: ACCOUNT,
    chainId: Starknet.shortString.encodeShortString(
      'PRIVATE_SN_PARACLEAR_TESTNET',
    ) as Starknet.V3InvocationsSignerDetails['chainId'],
    cairoVersion: '1' as const,
    nonce: 4,
    version: '0x3' as const,
    resourceBounds: {
      l1_gas: { max_amount: 0n, max_price_per_unit: 1n },
      l2_gas: { max_amount: 30_000_000n, max_price_per_unit: 10n },
      l1_data_gas: { max_amount: 500n, max_price_per_unit: 1n },
    },
    tip: 0n,
    paymasterData: [],
    accountDeploymentData: [],
    nonceDataAvailabilityMode: 'L1' as const,
    feeDataAvailabilityMode: 'L1' as const,
  };
  const calls: Starknet.Call[] = [
    { contractAddress: '0x123', entrypoint: 'withdraw', calldata: ['1', '2'] },
  ];

  test('signs the invoke transaction hash with the owner wallet', async () => {
    const owner = evmOwnerSignerFromEthers(wallet);
    const signed = jest.spyOn(owner, 'signMessage');
    const signer = createEip191StarknetSigner(owner, wallet.address);

    const signature = (await signer.signTransaction(
      calls,
      details,
    )) as string[];

    const v3 = details;
    const expectedHash = Starknet.hash.calculateInvokeTransactionHash({
      senderAddress: ACCOUNT,
      version: '0x3',
      compiledCalldata: Starknet.transaction.getExecuteCalldata(calls, '1'),
      chainId: v3.chainId,
      nonce: 4,
      accountDeploymentData: [],
      nonceDataAvailabilityMode: Starknet.EDAMode.L1,
      feeDataAvailabilityMode: Starknet.EDAMode.L1,
      resourceBounds: v3.resourceBounds,
      tip: 0n,
      paymasterData: [],
    });
    expect(signed).toHaveBeenCalledWith(txHashBytes(expectedHash));
    expect(signature.slice(0, 3)).toEqual([
      '0x1',
      '0x3',
      Starknet.num.toHex(wallet.address),
    ]);
    expect(signature).toHaveLength(8);
  });

  test('cannot sign typed data, declares or deploys', async () => {
    const signer = createEip191StarknetSigner(
      evmOwnerSignerFromEthers(wallet),
      wallet.address,
    );
    const typedData: Starknet.TypedData = {
      types: {},
      primaryType: 'X',
      domain: {},
      message: {},
    };
    await expect(signer.signMessage(typedData, ACCOUNT)).rejects.toThrow(
      'cannot sign',
    );
    const anyDetails: never = undefined as never;
    await expect(signer.signDeclareTransaction(anyDetails)).rejects.toThrow(
      'cannot sign',
    );
    await expect(
      signer.signDeployAccountTransaction(anyDetails),
    ).rejects.toThrow('cannot sign');
  });
});

describe('withEvmValidationGas', () => {
  test('adds 50% plus the fixed validate gas to L2 gas only', () => {
    const bounds = {
      l1_gas: { max_amount: 10n, max_price_per_unit: 1n },
      l2_gas: { max_amount: 1_000_000n, max_price_per_unit: 2n },
      l1_data_gas: { max_amount: 5n, max_price_per_unit: 3n },
    };
    expect(withEvmValidationGas(bounds)).toEqual({
      ...bounds,
      l2_gas: {
        max_amount: 1_500_000n + EVM_VALIDATE_L2_GAS,
        max_price_per_unit: 2n,
      },
    });
  });
});

describe('starkgateWithdrawCall', () => {
  test('builds initiate_token_withdraw with a u256 amount', () => {
    const config = configFactory();
    const call = starkgateWithdrawCall({
      config,
      token: 'USDC',
      l1Recipient: wallet.address,
      amountChain: '1000000',
    });
    expect(call).toEqual({
      contractAddress: config.bridgedTokens.USDC?.l2BridgeAddress,
      entrypoint: 'initiate_token_withdraw',
      calldata: [
        config.bridgedTokens.USDC?.l1TokenAddress,
        wallet.address,
        '0xf4240',
        '0x0',
      ],
    });
  });

  test('refuses a bad recipient or amount', () => {
    const config = configFactory();
    const base = { config, token: 'USDC', l1Recipient: wallet.address };
    expect(() =>
      starkgateWithdrawCall({ ...base, l1Recipient: '0x1', amountChain: '1' }),
    ).toThrow('l1Recipient');
    expect(() => starkgateWithdrawCall({ ...base, amountChain: '0' })).toThrow(
      'amountChain',
    );
    expect(() =>
      starkgateWithdrawCall({ ...base, amountChain: '1.5' }),
    ).toThrow('amountChain');
    expect(() =>
      starkgateWithdrawCall({ ...base, token: 'NOPE', amountChain: '1' }),
    ).toThrow('not supported');
  });
});

describe('EvmOwnerClient', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function mockOnboarding(body: object, ok = true): jest.Mock {
    const fetchMock = jest.fn().mockResolvedValue({
      ok,
      status: ok ? 200 : 404,
      statusText: ok ? 'OK' : 'Not Found',
      json: async () => body,
    });
    global.fetch = fetchMock;
    return fetchMock;
  }

  const config = {
    ...configFactory(),
    paradexApiUrl: 'https://api.example.paradex.trade/v1',
  };

  test('looks up the wallet’s EIP-191 account', async () => {
    const fetchMock = mockOnboarding({
      address: ACCOUNT,
      exists: true,
      account_signer_type: 'eip191',
    });
    const client = await Paradex.Client.fromEvmOwner({
      config,
      signer: Paradex.EvmOwnerSigner.fromEthers(wallet),
    });
    expect(client.getAddress()).toBe(ACCOUNT);
    expect(client.getOwnerAddress()).toBe(wallet.address);
    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain('account_signer_type=eip191');
    expect(url).toContain(`eth_address=${wallet.address}`);
  });

  test('refuses a wallet whose account is Stark-owned', async () => {
    mockOnboarding({
      address: ACCOUNT,
      exists: true,
      account_signer_type: 'starknet',
    });
    await expect(
      EvmOwnerClient.create({
        config,
        signer: evmOwnerSignerFromEthers(wallet),
      }),
    ).rejects.toThrow('not EVM-owned');
  });

  test('refuses a wallet with no account yet', async () => {
    mockOnboarding({
      address: ACCOUNT,
      exists: false,
      account_signer_type: 'eip191',
    });
    await expect(
      EvmOwnerClient.create({
        config,
        signer: evmOwnerSignerFromEthers(wallet),
      }),
    ).rejects.toThrow('no EVM-owned Paradex account');
  });

  test('uses an explicit account address without a lookup', async () => {
    const fetchMock = mockOnboarding({});
    const client = await EvmOwnerClient.create({
      config: configFactory(),
      signer: evmOwnerSignerFromEthers(wallet),
      accountAddress: ACCOUNT,
    });
    expect(client.getAddress()).toBe(ACCOUNT);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('withdraw estimates without validation, pads gas and sends once', async () => {
    const client = await EvmOwnerClient.create({
      config: configFactory(),
      signer: evmOwnerSignerFromEthers(wallet),
      accountAddress: ACCOUNT,
    });
    const account = (client as unknown as { account: Starknet.Account })
      .account;
    jest.spyOn(account, 'getNonce').mockResolvedValue('0x4');
    const bounds = {
      l1_gas: { max_amount: 0n, max_price_per_unit: 1n },
      l2_gas: { max_amount: 2_000_000n, max_price_per_unit: 1n },
      l1_data_gas: { max_amount: 100n, max_price_per_unit: 1n },
    };
    const estimate = jest
      .spyOn(account, 'estimateInvokeFee')
      .mockResolvedValue({
        resourceBounds: bounds,
        overall_fee: 0n,
        unit: 'FRI',
      } as unknown as Starknet.EstimateFeeResponseOverhead);
    const execute = jest
      .spyOn(account, 'execute')
      .mockResolvedValue({ transaction_hash: '0xabc' });

    const bridgeCall = starkgateWithdrawCall({
      config: configFactory(),
      token: 'USDC',
      l1Recipient: wallet.address,
      amountChain: '1000000',
    });
    const result = await client.withdraw('USDC', '1', bridgeCall);

    expect(result).toEqual({ hash: '0xabc' });
    const calls = execute.mock.calls[0]?.[0];
    expect(calls).toEqual([
      {
        contractAddress: configFactory().paraclearAddress,
        entrypoint: 'withdraw',
        calldata: [
          configFactory().bridgedTokens.USDC?.l2TokenAddress,
          '100000000',
        ],
      },
      bridgeCall,
    ]);
    expect(estimate.mock.calls[0]?.[1]).toMatchObject({
      skipValidate: true,
      nonce: '0x4',
      blockIdentifier: Starknet.BlockTag.PRE_CONFIRMED,
    });
    expect(execute.mock.calls[0]?.[1]).toMatchObject({
      nonce: '0x4',
      resourceBounds: withEvmValidationGas(bounds),
    });
  });

  test('withdraw refuses a non-positive amount', async () => {
    const client = await EvmOwnerClient.create({
      config: configFactory(),
      signer: evmOwnerSignerFromEthers(wallet),
      accountAddress: ACCOUNT,
    });
    await expect(client.withdraw('USDC', '0', [])).rejects.toThrow(
      'Invalid amount',
    );
    await expect(client.withdraw('USDC', 'abc', [])).rejects.toThrow(
      'Invalid amount',
    );
  });

  test('refuses an invalid owner address', async () => {
    await expect(
      EvmOwnerClient.create({
        config: configFactory(),
        signer: { getAddress: async () => '0x1', signMessage: jest.fn() },
        accountAddress: ACCOUNT,
      }),
    ).rejects.toThrow('invalid address');
  });
});
