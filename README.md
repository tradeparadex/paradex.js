# Paradex SDK

Official JavaScript/TypeScript SDK for [Paradex](https://paradex.trade) - a decentralized perpetuals exchange built on Starknet.

## Installation

```bash
npm install @paradex/sdk
```

```bash
yarn add @paradex/sdk
```

```bash
pnpm add @paradex/sdk
```

## Quick Start

### Browser (MetaMask/Web3 Wallet)

```typescript
import * as Paradex from '@paradex/sdk';
import { ethers } from 'ethers';

// 1. Fetch configuration for your environment
const config = await Paradex.Config.fetch('testnet'); // 'prod', 'testnet' or 'nightly'

// 2. Connect to user's wallet
const provider = new ethers.BrowserProvider(window.ethereum);
const ethersSigner = await provider.getSigner();
const signer = Paradex.Signer.fromEthers(ethersSigner);

// 3. Create Paradex client
const client = await Paradex.Client.fromEthSigner({ config, signer });

// 4. Use the client
console.log('Your Paradex address:', client.getAddress());
const balance = await client.getTokenBalance('USDC');
console.log('USDC Balance:', balance.size);
```

### Node.js (Private Key)

```typescript
import * as Paradex from '@paradex/sdk';
import { ethers } from 'ethers';

// 1. Fetch configuration
const config = await Paradex.Config.fetch('testnet');

// 2. Create wallet from private key
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY);
const signer = Paradex.Signer.fromEthers(wallet);

// 3. Create Paradex client
const client = await Paradex.Client.fromEthSigner({ config, signer });

// 4. Use the client
const balance = await client.getTokenBalance('USDC');
console.log('Balance:', balance.size);
```

## Core Concepts

### Client

The `ParadexClient` is the main interface for interacting with Paradex. It handles authentication and provides a clean API for common operations.

```typescript
// Create from Ethereum wallet
const client = await Paradex.Client.fromEthSigner({ config, signer });

// Create from Starknet account
const client = await Paradex.Client.fromStarknetAccount({
  config,
  account: starknetAccount,
  starknetProvider: optionalProvider,
});
```

### Account Address

The SDK gets the Paradex account address from the Paradex API (`GET /onboarding`), so it matches the account the Paradex app created for the same key, whichever account class it was created with. For a key with no account yet, it is the address a new account will be created at. The API matches the key as written, so when the key has no account the SDK also looks it up zero-padded to 64 hex digits, which finds an account onboarded with the padded key.

The API URL comes from the config returned by `Paradex.Config.fetch()`. If you build the config yourself, pass `apiUrl` (for example `https://api.testnet.paradex.trade/v1`):

```typescript
const client = await Paradex.Client.fromEthSigner({
  config,
  signer,
  apiUrl: 'https://api.testnet.paradex.trade/v1',
});
```

If the request fails, creating the client throws. It never falls back to a locally computed address, which can belong to a different account.

To compute the address locally instead, with no request, pass `serverDeriveAddress: false`. That computes the address of an account created with the legacy proxy class, so use it only for such accounts. The same options are accepted by `Paradex.Client.fromStarknetAccount()`.

To look up an address and onboarding status directly from a Paradex public key (or, for an EVM-owned account, from its wallet with `ethAddress` instead of `publicKey`):

```typescript
const info = await Paradex.Onboarding.fetch({
  apiUrl: 'https://api.testnet.paradex.trade/v1',
  publicKey: '0x...',
});
console.log(info.address, info.exists);
```

### Determinism guard (experimental)

A wallet derives its Paradex key from a signature, so a wallet that does not sign deterministically derives a different key each time. By default `fromEthSigner` asks for the signature twice and compares them. Set `determinismGuard` to check the derived key against the wallet's account instead:

```typescript
const client = await Paradex.Client.fromEthSigner({
  config,
  signer,
  determinismGuard: true,
});
```

With the guard on, the SDK:

1. Refuses a wallet that has contract code (a smart contract wallet), before asking for any signature. An EIP-7702 delegated EOA is allowed. A code lookup that fails or times out counts as no code.
2. Asks for one signature and looks the derived public key up with `GET /onboarding`. If an account holds it, the key is accepted with that one signature.
3. Otherwise, looks the wallet up. If the wallet already has an account, its key differs from the one just derived: the SDK throws a `DeterminismGuardError` with code `key_mismatch` (or `evm_owned_account` when the wallet's account is an EVM-owned one, which is used through `SessionConnector`). Do not onboard a new account in either case.
4. Otherwise the account is new: it asks for a second signature and throws `non_deterministic` if the two differ.

Any failed lookup throws `lookup_failed`, so the guard never returns a key it could not check. The account address always comes from the Paradex API, as with `serverDeriveAddress: true`.

The guard needs the wallet address and a provider to read its code. `Paradex.Signer.fromEthers()` provides both when the ethers signer has a provider. Otherwise pass them, along with providers for any other chain the wallet might be a contract on:

```typescript
const client = await Paradex.Client.fromEthSigner({
  config,
  signer,
  determinismGuard: {
    walletAddress: '0x...',
    codeProviders: [mainnetProvider, arbitrumProvider, baseProvider],
    // Called once the key is accepted, e.g. to record that a new wallet
    // passed the two-signature test. The SDK keeps no state between calls.
    onResult: ({ kind, signatures }) => console.log(kind, signatures),
  },
});
```

For a local private-key wallet with no provider, pass `contractCodeCheck: false`.

```typescript
try {
  await Paradex.Client.fromEthSigner({
    config,
    signer,
    determinismGuard: true,
  });
} catch (error) {
  if (error instanceof Paradex.DeterminismGuardError) {
    // 'contract_wallet' | 'key_mismatch' | 'evm_owned_account'
    // | 'non_deterministic'
    // | 'lookup_failed' | 'invalid_options'
    console.error(error.code, error.message);
  }
}
```

### Configuration

Fetch environment-specific configuration:

```typescript
const config = await Paradex.Config.fetch('testnet'); // 'prod', 'testnet' or 'nightly'
```

## Common Operations

### Get Token Balance

```typescript
const balance = await client.getTokenBalance('USDC');
console.log(`Balance: ${balance.size} USDC`);
```

### Get Maximum Withdrawable Amount

```typescript
const maxWithdraw = await client.getMaxWithdraw('USDC');
console.log(`Max withdrawable: ${maxWithdraw.amount} USDC`);
console.log(`Chain amount: ${maxWithdraw.amountChain}`);
```

### Check Socialized Loss Factor

```typescript
const { socializedLossFactor } = await client.getSocializedLossFactor();
if (Number(socializedLossFactor) > 0) {
  console.warn('Socialized loss is active');
}
```

### Calculate Receivable Amount

```typescript
const receivable = await client.getReceivableAmount('USDC', '100');
console.log(`Requesting: 100 USDC`);
console.log(`Will receive: ${receivable.receivableAmount} USDC`);
console.log(`Loss factor: ${receivable.socializedLossFactor}`);
```

### Withdraw Tokens

```typescript
// Simple withdrawal (no bridge call)
const result = await client.withdraw('USDC', '50', []);
console.log('Transaction hash:', result.hash);

// Wait for confirmation
await client.waitForTransaction(result.hash);
console.log('Withdrawal complete!');
```

### Withdraw with Bridge Call

```typescript
// Calculate receivable amount first
const receivable = await client.getReceivableAmount('USDC', '100');

// Prepare bridge call with receivable amount
const bridgeCall = {
  contractAddress: '0x...',
  entrypoint: 'deposit',
  calldata: ['...', receivable.receivableAmountChain],
};

// Execute withdrawal with bridge call
const result = await client.withdraw('USDC', '100', bridgeCall);
await client.waitForTransaction(result.hash);
```

### Withdraw from an EVM-owned account

An EVM-owned (EIP-191) account is one whose on-chain owner is an EVM wallet, for example a Privy embedded wallet or MetaMask. Paradex creates these for wallets that log in with one signature. They have no Stark key: do not use `Client.fromEthSigner` for them, which derives a key for a different account (with the determinism guard on, it refuses with `evm_owned_account`).

`Client.fromEvmOwner` signs each transaction with the owner wallet (`personal_sign` over the Starknet transaction hash), one wallet prompt per withdrawal. The account address is looked up from the wallet; pass `accountAddress` to act on an EVM sub-account the same wallet owns.

```typescript
import * as Paradex from '@paradex/sdk';

const config = await Paradex.Config.fetch('testnet');

// Any of: ethers Signer, viem WalletClient/LocalAccount, or an EIP-1193
// provider (window.ethereum, a Privy embedded wallet's provider).
const signer = Paradex.EvmOwnerSigner.fromEip1193({
  provider: await privyWallet.getEthereumProvider(),
  address: privyWallet.address,
});
// const signer = Paradex.EvmOwnerSigner.fromEthers(ethersSigner);
// const signer = Paradex.EvmOwnerSigner.fromViem({ client: walletClient, account });

const client = await Paradex.Client.fromEvmOwner({ config, signer });

// Build the bridge call for the amount that arrives after socialized loss.
const amount = '100';
const receivable = await client.getReceivableAmount('USDC', amount);
const bridgeCall = Paradex.Bridge.starkgateWithdrawCall({
  config,
  token: 'USDC',
  l1Recipient: await signer.getAddress(),
  amountChain: receivable.receivableAmountChain,
});

// paraclear.withdraw + bridge call in one atomic transaction.
const { hash } = await client.withdraw('USDC', amount, bridgeCall);
await client.waitForTransaction(hash);
```

Notes:

- `paraclear.withdraw` moves the funds into the account contract's own Starknet token balance, and the bridge call moves them out in the same transaction. Don't use `paraclear.transfer` as a bridge call: it credits another account's Paraclear balance, not the bridge.
- A custom signer (an MPC or embedded-wallet API) must `personal_sign` the 32 hash bytes, not their hex text. The SDK checks that each signature recovers to the owner before it sends, so a wrong encoding fails with a clear error.
- The fee is estimated without account validation, so the wallet signs only once, and a fixed L2 gas allowance covers the account's EIP-191 check.
- `getTokenBalance` and `getMaxWithdraw` are not available on this client: the full node returns account data only to authenticated callers. Read balances from the REST API (`GET /v1/balance`) with the account's JWT.

## TypeScript Support

The SDK is written in TypeScript and provides full type definitions out of the box.

```typescript
import type {
  MaxWithdraw,
  ParadexClient,
  ParadexConfig,
  ReceivableAmount,
  TokenBalance,
  WithdrawResult,
} from '@paradex/sdk';

// All types are fully typed and autocomplete-friendly
const balance: TokenBalance = await client.getTokenBalance('USDC');
```

## Error Handling

```typescript
try {
  const balance = await client.getTokenBalance('USDC');
  console.log('Balance:', balance.size);
} catch (error) {
  if (error instanceof Error) {
    console.error('Failed to get balance:', error.message);
  }
}
```

## Advanced Usage

### Access Underlying Provider

```typescript
const provider = client.getProvider();
// Access the authenticated RPC provider for advanced operations
```

### Get Account Address

```typescript
const address = client.getAddress();
console.log('Your Paradex address:', address);
```

### Custom RPC Calls

```typescript
const provider = client.getProvider();
const result = await provider.callContract({
  contractAddress: '0x...',
  entrypoint: 'get_balance',
  calldata: ['0x123'],
});
```

### Session Grant Typed Data (experimental)

A session grant lets a wallet authorize a short-lived Stark session key to trade, within scopes and limits, without withdrawing. The SDK builds the grant and its typed data in both encodings: EIP-712 for EVM wallets, with domain `{ name: "Paradex Session", version: "1", chainId: <the wallet's current chain> }`, and SNIP-12 revision 1 for Stark owners.

> The server side of sessions is not released yet. These APIs may change.

```typescript
const grant = Paradex.SessionTypedData.createGrant({
  paradexChain: 'PRIVATE_SN_PARACLEAR_MAINNET',
  environment: 'mainnet', // or 'testnet'
  account: '0x...', // the owner's Paradex account
  sessionKey: '0x...', // the session's Stark public key
  scopes: ['trade'], // 'trade' | 'trade:rfq' | 'trade:block' | 'account:settings'
  // limits defaults to every limit uncapped ('none', markets ['*']).
  subaccounts: [], // sub-account addresses the session may also trade
});

const chainId = await window.ethereum.request({ method: 'eth_chainId' });
const typedData = Paradex.SessionTypedData.buildGrantEip712(grant, chainId);
const digest = Paradex.SessionTypedData.hashEip712(typedData);
```

Every limit is stated: a positive decimal (USD; leverage as a multiple) or `"none"` for no cap, and `markets` is a list or `["*"]` for every market. A grant may only set a limit the server enforces. Until it enforces any, every limit must be `"none"` and `markets` `["*"]`, which is the default. When the server enforces some, list them in `enforcedLimits` (for example `['maxOrderNotional', 'markets']`), and only those may be set.

Grants are checked before signing. These throw a `SessionGrantError` with a `code`:

- reserved scopes (`withdraw:owner`, `trade:isolated`);
- more than 32 subaccounts;
- lifetimes past the server caps, less a 5-minute allowance for the client's clock running ahead (`clockSkewSeconds`; pass 0 when `issuedAt` comes from the server's clock);
- a limit that is empty, or set while the server doesn't enforce it (`LIMIT_INVALID`);
- builder grants asking for `trade:block` or `account:settings`;
- builder grants whose `maxFeeRate` is 0 or has more than 8 decimal places, or whose builder `expiresAt` is not after `issuedAt`;
- labels over 64 characters or outside printable ASCII;
- passkey ceilings with scopes the server refuses: a first-party passkey's ceiling may carry `trade`, `trade:rfq` and `account:settings`, a builder passkey's only `trade`. Ceilings with subaccounts are refused until the server enables them; pass `passkeySubaccounts: true` once it does.

`POST /v2/sessions` caps every grant at 30 days (7 with `trade:block` or `account:settings`). The `api` session type's 180-day cap is for IP-pinned API sessions, which that endpoint does not open; `SessionConnector.open()` always applies the 30-day cap.

A passkey opens a session by signing a `SessionMint`, whose WebAuthn challenge is `SessionTypedData.mintChallenge(mint)`. A mint names neither the account nor the passkey: the server finds the passkey by the assertion's credential id, so a page may pass an empty `allowCredentials` and let the user pick any passkey they hold. Its SNIP-12 hash is taken for account `0x0` (`MINT_HASH_ACCOUNT`). A mint may state `CEILING_LIMITS` (every amount `""` and `markets: []`) to take its passkey's ceiling, and `expiresAt: LONGEST_SESSION` (`0`) for the longest session the passkey allows. A stated `expiresAt` later than the passkey's own expiry is accepted, and the session ends when the passkey does; one past the ceiling's `maxSessionTtl` from now is refused.

`assertMintWithinCeiling` checks a mint against one `PasskeyGrant`, so it holds only when that grant's passkey signs. With an empty `allowCredentials` the user may pick another passkey, on another account or with another ceiling, and the server checks the mint against that one. A page that pre-checks against a grant, or shows the user limits taken from one, should pin `allowCredentials: [{ type: 'public-key', id: grant.passkey.credentialId }]` (the id decoded from base64url). A page that lets the user pick any passkey must compare the account in the server's response with the one it expected, and revoke the session it just opened if they differ.

`assertMintWithinCeiling` keeps a stated `expiresAt` the same 5 minutes inside the ceiling's `maxSessionTtl`; pass `clockSkewSeconds: 0` when `now` comes from the server's clock. For the same reason `validatePasskeyGrant` refuses a ceiling whose `maxSessionTtl` is 300 seconds or less, which would leave no time to mint; it takes the same `clockSkewSeconds` option.

Pass `limitCaps` to refuse limits above your own ceilings before the wallet is asked. Caps apply only to enforced limits; a cap on a limit the server doesn't enforce refuses every grant.

Show the owner what they are approving with `SessionTypedData.summarizeGrant(grant)`. Its first line states the risk plainly: _Cannot withdraw; can lose up to `maxLoss` USD by trading_, or, when `maxLoss` is `"none"`, _Cannot withdraw; trading losses are not capped by this session_.

### Sessions: trade with a session key (experimental)

`SessionConnector` opens a session with **one** wallet prompt. A session cannot withdraw. Its trading losses are capped only by the grant's `maxLoss`, and while that is `"none"` (the default) they are not capped by the session. The Stark session key is generated in the page and stored encrypted under a non-extractable WebCrypto key; the private key is decrypted only while signing. The grant is registered with `POST /v2/sessions`.

A grant from a wallet with no Paradex account yet opens the account along with its first session; the account is deployed when it is first funded. Such a grant lists no subaccounts, and its `account` must be the address the server derives for the wallet, which `Paradex.Onboarding.fetch({ apiUrl, ethAddress })` returns (with `exists: false`; this `apiUrl` is the `/v1` base, such as `https://api.testnet.paradex.trade/v1`, not the connector's host root); any other address fails with `INVALID_SIGNATURE` after the wallet has signed. Pass `onboarding: { referralCode, marketingCode, utm, privyAccessToken }` to `open()` for this case: the fields are sent with the grant but not signed, and a grant naming a builder ignores them. Refusals, including the onboarding ones (`INSUFFICIENT_MIN_CHAIN_BALANCE`, `PARENT_ADDRESS_ALREADY_ONBOARDED`, `ONBOARDING_RATE_LIMITED`, `SESSIONS_DISABLED` and others), throw a `SessionApiError` whose `code` is typed as `SessionApiErrorCode`.

An EVM-owned account's sub-accounts can be listed before signing in with `connector.listSubaccounts(ethAddress)`. When the owner signer knows its address (`ownerSignerFromEip1193` does; pass `address` to `ownerSignerFromExternal`), `open()` checks a grant's `subaccounts` against that list before the wallet is asked to sign.

`SessionAccounts` then mints a JWT per account the grant lists (the main account and any `subaccounts`) through `POST /v1/auth/{session_public_key}` with `PARADEX-STARKNET-ACCOUNT`, each for at most 15 minutes and never past the grant's expiry. It keeps one websocket per account and routes requests by account. Sessions never use `on_behalf_of`. When the server refuses a session token or the session key, `SessionAccounts` checks `GET /v2/sessions/{grant_id}/status`. If the grant is revoked or expired, every account is dropped and `onDropped` is called; any other refusal is treated as transient. RFQ endpoints need `trade:rfq` in the grant, or they answer 403 `INVALID_TOKEN_SCOPE`. Create, execute and drafts are open to a session whose grant also caps nothing, where the server has enabled RFQ for the account's sessions; a grant that names a builder also needs the server to have enabled RFQ for that builder. Otherwise they answer 403 `REQUEST_NOT_ALLOWED`. An account not yet deployed gets 400 `NOT_ONBOARDED`. None of these ends the session. A session may also deposit into its own account (`POST /v1/deposit-addresses`, and `POST /v1/bridges/layerswap/swaps` with `use_deposit_address` and no `source_address`), but never move funds out. `accounts.revoke()` revokes the grant itself and, by default, cancels the session's resting orders, TWAPs and untriggered stops on every account: once revoked, the key can no longer cancel them. This differs from the Paradex app's own sign-out, which keeps orders because they are the owner's own trading. With `accounts.revoke({ cancelOrders: false })` a grant without a builder signs out and its orders keep working; a builder grant still has its TWAPs and untriggered stops cancelled and keeps only its resting orders.

```typescript
const connector = new Paradex.SessionConnector({
  environment: 'testnet',
  paradexChain: config.paradexChainId,
  // Default: the injected wallet. For MPC providers, use
  // Paradex.Session.ownerSignerFromExternal({ chainId, sign }).
  owner: Paradex.Session.ownerSignerFromEip1193({ provider: window.ethereum }),
  storage: Paradex.Session.indexedDbStorage(),
});

const [existing] = await connector.restore();
const session =
  existing ??
  (await connector.open({
    account: '0x...',
    subaccounts: ['0x...'],
    scopes: ['trade'],
    // limits defaults to every limit uncapped, as the server requires
    // until it enforces limits (see enforcedLimits).
  }));

// The environment and chain come from the grant.
const accounts = new Paradex.SessionAccounts({
  session,
  onDropped: (reason) => {
    console.warn('Session ended:', reason.code);
    // Delete the key so the next load does not restore the ended session.
    void connector.forget(session);
  },
});
await accounts.start();

await accounts.placeOrder('0x...', {
  market: 'BTC-USD-PERP',
  side: 'BUY',
  type: 'LIMIT',
  size: '0.01',
  price: '60000',
});
// An order attributed to a builder the account approved (for example in a
// grant's `builder`) pays it builderFeeRate of each fill's notional in USDC.
// It is signed as BuilderOrder rather than Order.
await accounts.placeOrder('0x...', {
  market: 'BTC-USD-PERP',
  side: 'BUY',
  type: 'LIMIT',
  size: '0.01',
  price: '60000',
  builder: '0x...',
  builderFeeRate: '0.0005', // 5 bps
});
const unsubscribe = await accounts.subscribe('0x...', 'orders.ALL', (data) =>
  console.log(data),
);
```

Handlers get objects in the JSON feed's shape (`orders.*`, `fills.*`, `positions`, `account` and the market channels). The server sends most of these as binary (SBE) messages, which the SDK asks for and decodes:

- Some fields are not in the binary messages: a fill's `builder`, `builder_fee`, `builder_fee_rate`, `remaining_size` and `leverage`; an order's `builder`, `builder_fee_rate` and `timestamp`; a position's `id`, `created_at`, `closed_at`, `average_exit_price` and `realized_positional_funding_pnl`; an account's `withdrawal_lock`, `withdrawal_lock_rejection` and `resync_pause_until`; a market summary's `rolling_details` and deprecated top-level `delta`; and a trade's `block_id`. Read them from the REST API, for example `listFills`.
- Some values differ from the JSON feed: one the messages have no code for reads `UNKNOWN`, `flags` is `[]` rather than `null` when there are none, `funding_data` rates are cut to 8 decimal places, a market summary's `total_volume` stops at 92233720368.54775807, and a funding rate comparison's `last_updated_at` is in milliseconds.
- `orders.*` and `fills.*` are served from one `.ALL` subscription per account, filtered by market, so `orders.ALL` and `orders.BTC-USD-PERP` can be open together. Two market channels of one kind that share a market, such as `trades.ALL` and `trades.BTC-USD-PERP`, can't be open on one account at once; the second `subscribe` throws.
- The SDK asks for schema version 3. For a server that offers less, pass a `wsUrl` with its own `sbeSchemaId` and `sbeSchemaVersion`.
- A custom `webSocketFactory` must return a socket that honours `binaryType = 'arraybuffer'`.
- A message that can't be read goes to `onMessageError`, or `console.error`.

> `/v2/sessions` is experimental; its request and response shapes may change.

### Builder approvals without a session (experimental)

An owner who trades with its main key can approve a builder's fee without opening a session. `SessionConnector.approveBuilder()` reads `issuedAt` from the server's clock (`GET /v1/system/time`), since the server refuses an approval issued in its future. It then has the owner sign a `BuilderApproval` with EIP-712 (one wallet prompt) and sends it to `POST /v2/builders/approvals`, which needs no JWT. `builder.maxFeeRate` must be above 0 and have at most 8 decimal places; the server sets the highest rate it accepts. The approval expires `ttlSeconds` after `issuedAt`, at most 180 days (the default). Builder approvals carry no session limits, and Stark-key owners can't sign them. The owner revokes an approval with `DELETE /v2/builders/approvals/{builder_account}`. `issuedAt` is in whole seconds, and the server refuses an approval issued in the same second as the builder's last revoke or approval (including one a session grant made) with `BUILDER_APPROVAL_STALE`, so after either, wait for the next server second.

```ts
const { approval } = await connector.approveBuilder({
  account: '0x<account>',
  builder: { account: '0x<builder account>', maxFeeRate: '0.0005' },
  ttlSeconds: 30 * 24 * 3600,
});
```

### Builder Codes approvals and stats (experimental)

`BuilderCodesClient` reads an account's builder approvals and the public Builder Codes stats.

- `listApprovals(token)` lists the account's live approvals, newest first. Pass `{ includeInactive: true }` to add revoked and expired ones, for the history. Each approval has a `status` (`active`, `revoked` or `expired`), a `max_fee_rate`, and `expires_at`, `approved_at` and `revoked_at` in milliseconds.
- `revokeApproval(token, builderAccount)` revokes an approval. New orders naming that builder are refused at once, and its resting orders on the account and its sub-accounts are cancelled. Every session of the account naming that builder is revoked too, on every device.
- Both calls need the account owner's main-key JWT as `token`. A session or subkey token is refused. Listing is also refused for an account Paradex has not enabled sessions for.
- `fetchStats(builderAccount)` returns one row per window (`24h`, `7d`, `30d`, `all`). `fees_paid` is what traders paid the builder in USDC, before any protocol share.
- `fetchLeaderboard(window)` ranks builders by `fees_paid` over one window, `7d` by default. The server answers 400 for a window it does not serve.
- Stats lag the fills they count. `fetchStats` answers 404 for a builder with no recorded stats, and both stats calls answer 404 while the server has none to serve at all.

```ts
const builders = new Paradex.BuilderCodesClient({ environment: 'testnet' });
const approvals = await builders.listApprovals(ownerJwt, {
  includeInactive: true,
});
const leaderboard = await builders.fetchLeaderboard('30d');
```

## Build a builder app (experimental)

`BuilderApp` is the whole Builder Codes flow for a builder's web app, behind one object: connect the user's wallet, open their account and a session that approves your builder, trade with your fee, read fills, manage approvals, withdraw, and read builder stats. Builders use sessions, never subkeys. Apps that used Privy-made subkeys: see [docs/migrating-from-privy-subkeys.md](docs/migrating-from-privy-subkeys.md).

```ts
import * as Paradex from '@paradex/sdk';

// An injected wallet…
const wallet = Paradex.Wallet.fromEip1193({ provider: window.ethereum });
// …or a Privy embedded wallet (its access token lets a verified user skip
// the minimum-balance check when their account is opened):
// const wallet = Paradex.Wallet.fromPrivy({
//   provider: await embedded.getEthereumProvider(),
//   address: embedded.address,
//   getAccessToken,
// });

const app = await Paradex.BuilderApp.connect({
  environment: 'testnet', // 'prod' | 'testnet' | 'nightly'
  wallet,
  builder: {
    account: '0x<builder account>',
    feeRate: '0.0005',
    maxFeeRate: '0.001',
  },
});

// One EIP-712 prompt. For a wallet with no account, the grant opens it too.
const session = (await app.restoreSession()) ?? (await app.openSession());

const order = await session.placeOrder({
  market: 'BTC-USD-PERP',
  side: 'BUY',
  type: 'LIMIT',
  size: '0.01',
  price: '60000',
}); // carries builder and builder_fee_rate
await session.cancelOrder(order.id);
const { results: fills } = await session.listFills({ pageSize: 50 }); // builder, builder_fee

await app.approveBuilder(); // standalone approval, for main-key orders
await app.listApprovals(); // needs the owner's SIWE login, see below
await app.revokeApproval();
await app.enableRfq(); // same owner login; turns on RFQ for the account
await app.withdraw({ amount: '25' }); // EIP-191 by the owner, StarkGate to L1
await app.builderStats();
await app.leaderboard('7d');
```

| Step                         | Call                                          | Wallet prompts                  |
| ---------------------------- | --------------------------------------------- | ------------------------------- |
| Connect                      | `BuilderApp.connect`                          | none (connect only)             |
| Open account without trading | `app.onboard({ referralCode })`               | 1 `personal_sign` (SIWE)        |
| Open session (and account)   | `app.openSession()`                           | 1 EIP-712                       |
| Orders, fills, account info  | `session.*`                                   | none                            |
| Standalone approval          | `app.approveBuilder()`                        | 1 EIP-712                       |
| List or revoke approvals     | `app.listApprovals()`, `app.revokeApproval()` | 1 `personal_sign` per 5 minutes |
| Enable RFQ                   | `app.enableRfq()`                             | 1 `personal_sign` per 5 minutes |
| Withdraw                     | `app.withdraw()`                              | 1 `personal_sign`               |

Things to know:

- **Scopes.** `openSession()` grants `trade` only. To trade RFQs through the session, ask for `trade:rfq` too: `app.openSession({ scopes: ['trade', 'trade:rfq'] })`, and restore with `app.restoreSession({ scopes: ['trade:rfq'] })` so a session opened without it is not picked. RFQ reads need only the scope. RFQ writes (create, execute, drafts) through a builder session also need the server to have enabled RFQ for your builder and for the account's sessions; until then they answer 403. The scopes must include `trade` (`BuilderSessionScope` allows `trade` and `trade:rfq`).
- **Deferred deploy.** A new account exists at once and deploys shortly after. Until then `session.accountInfo()` reads `onboarding_status: 'ONBOARDING'` and `is_deployed: false`, and orders may be refused with `NOT_ONBOARDED`.
- **Enabling RFQ.** RFQ calls on an account are refused with `RFQ_NOT_ENABLED` until the account owner enables RFQ once, with `app.enableRfq()` (or in the Paradex app). That turns RFQ on for the account only: a session's RFQ calls also need `trade:rfq` in its grant and Paradex allowing RFQ for that builder's sessions, and otherwise get 403 `INVALID_TOKEN_SCOPE` or `REQUEST_NOT_ALLOWED`. It provisions the account on Paradigm, the RFQ venue, and registers a Paradigm delegation subkey on the account, which signs its RFQ trades and counts against the account's subkey limit: at the limit it fails with 400 `TOKEN_LIMIT_REACHED` until the user revokes a subkey. It needs the owner login below, since a session cannot enable RFQ. It is idempotent: on an enabled account it returns the same `{ account, subkey_public_key, status: 'ENABLED' }`, so you can call it whenever you see `RFQ_NOT_ENABLED`. RFQ is enabled per account: for a session trading an EVM sub-account, pass it as `app.enableRfq({ account })`, which takes its own owner login. It can take up to 30 s; a slow call ends as a retryable 503 `SERVICE_UNAVAILABLE`, and calling again resumes it. Other refusals: 400 `REQUEST_NOT_ALLOWED` with Paradigm's reason when Paradigm refuses the account (calling again does not change it), 409 `SUBKEY_REVOKED` when the new delegation subkey is already revoked (the user contacts support), and `NOT_ONBOARDED` while the account is still deploying. `RfqClient.enable(token)` makes the same call with a token you already hold.
- **Owner login.** Listing and revoking approvals, and enabling RFQ, need the owner's own JWT, from a Sign-In with Ethereum message that must name the Paradex app's host (`SIWE_DOMAINS`). Privy's embedded wallet signs it with no domain warning (behind its usual confirmation, unless the app turned that off). Injected wallets such as MetaMask warn that the message is for another site than yours, and that warning is what protects users from phishing pages asking for the same message. So with an injected wallet `listApprovals`, `revokeApproval` and `enableRfq` throw `OWNER_LOGIN_NEEDS_PARADEX_APP`: check `app.canManageApprovals` (it covers `enableRfq` too) and link to `app.approvalsSettingsUrl` (Paradex settings, Builder approvals) instead, or have the user enable RFQ in the Paradex app. `allowCrossSiteOwnerLogin: true` turns the check off; think hard before you set it. The login gives the page a 5-minute token with the owner's full rights, which can also mint a year-long read-only token, enable RFQ and change subkey IP allowlists. The SDK uses it only for these three calls and has no public method that returns it, but it is not hidden from your page: a custom `transport`, or any script on the page, can read it from the requests. Never log or store it. The SDK may move the approval calls to the session's own token later; their signatures will not change.
- **Classic accounts.** A wallet whose Paradex account is Stark-owned (opened before one-signature login) can't use a builder app: `BuilderApp.connect` throws `STARK_OWNED_ACCOUNT`. Tell the user to keep trading in the Paradex app.
- **Ending a session keeps the approval.** `session.revoke()` stops the session, but the builder approval its grant carried stays active until it expires, by default when the last of the sessions that carried it would have expired, unless `app.approveBuilder()` gave it its own expiry (180 days by default). Call `app.revokeApproval()` to end the approval (with an injected wallet, link to `app.approvalsSettingsUrl`). It also revokes every session of the account naming your builder, on every device including this page's own (its `BuilderSession` keeps working until its next request is refused; the SDK then drops it and calls `onDropped`), and cancels resting orders naming it on the account and its subaccounts, including any a session kept with `cancelOrders: false`; those also end when the approval expires.
- **One builder per session.** A session's orders may name only its grant's builder. A grant naming a builder carries no referral code; call `app.onboard({ referralCode })` first if you need one.
- **Errors.** A request the server refuses throws a `ParadexApiError` with `status`, `code` and `data`; the SDK throws a `BuilderAppError` with a `code` for `INVALID_ORDER` (an order it can't sign, from `BuilderApp` or `SessionAccounts` alike), `BUILDER_FEE_RATE_OVER_APPROVAL`, `STARK_OWNED_ACCOUNT` and `OWNER_LOGIN_NEEDS_PARADEX_APP`, the grant checks the SDK makes before sending throw a `SessionGrantError` with a `code` (such as `ACCOUNT_NOT_IN_GRANT`, `GRANT_EXPIRED` or `TTL_EXCEEDED`), other checks throw a plain `Error`, and a declined wallet prompt throws `WalletRejectedError`. `Paradex.Errors.describe(error)` gives `{ code, status, retryable, hint }`; `Paradex.Errors.isCode(error, 'BUILDER_CODES_NOT_ENABLED')` tests the code `describe` reports, whichever side raised it, and narrows `error` to the classes that carry it. Codes to expect: `BUILDER_CODES_NOT_ENABLED`, `BUILDER_NOT_APPROVED`, `BUILDER_FEE_RATE_OVER_APPROVAL`, `RFQ_NOT_ENABLED`, `TOKEN_LIMIT_REACHED`, `SUBKEY_REVOKED`, `REQUEST_NOT_ALLOWED` and `NOT_ONBOARDED` (from `enableRfq`), `INVALID_REQUEST_PARAMETER` (the hint gives the reason; `error.data` has it by field), `INVALID_GRANT` (such as a `maxFeeRate` above Paradex's limit), `INVALID_ORDER`, the grant codes above, `ONBOARDING_RATE_LIMITED`, `INSUFFICIENT_MIN_CHAIN_BALANCE`, `STARK_OWNED_ACCOUNT`, `OWNER_LOGIN_NEEDS_PARADEX_APP`, and `WALLET_REJECTED` when the user declines a prompt.
- Only EOA wallets are supported.
- **Account switches.** The wallet keeps the address it connected with. When the user switches accounts (`accountsChanged`), call `BuilderApp.connect` again; signing with a switched injected wallet fails with an error rather than signing for the other account.

Runnable: `PRIVATE_KEY=0x… BUILDER_ACCOUNT=0x… yarn example:builder` runs the flow on testnet. Browser snippets: `examples/builder-app/browser.ts`.

## Best Practices

### 1. Environment Variables

Store sensitive data in environment variables:

```typescript
const privateKey = process.env.PRIVATE_KEY;
if (!privateKey) {
  throw new Error('PRIVATE_KEY environment variable is required');
}
```

### 2. Error Handling

Always wrap SDK calls in try-catch blocks:

```typescript
try {
  const client = await Paradex.Client.fromEthSigner({ config, signer });
  const balance = await client.getTokenBalance('USDC');
} catch (error) {
  // Handle errors appropriately
  console.error('SDK Error:', error);
}
```

### 3. Socialized Loss Checks

Always check for socialized loss before withdrawals:

```typescript
const receivable = await client.getReceivableAmount('USDC', amount);
if (Number(receivable.socializedLossFactor) !== 0) {
  // Warn user they will receive less than requested
  console.warn(
    `Due to socialized loss, you will receive ${receivable.receivableAmount} instead of ${amount}`,
  );
}
```

### 4. Transaction Confirmations

Wait for transaction confirmations:

```typescript
const result = await client.withdraw('USDC', '100', []);
console.log('Transaction submitted:', result.hash);

// Wait for confirmation
await client.waitForTransaction(result.hash);
console.log('Transaction confirmed!');
```

### 5. Type Safety

Leverage TypeScript for type safety:

```typescript
import type { ParadexClient } from '@paradex/sdk';

function processBalance(client: ParadexClient, token: string): Promise<void> {
  // TypeScript will ensure correct usage
  return client.getTokenBalance(token).then((balance) => {
    console.log(`${token} Balance:`, balance.size);
  });
}
```

## Browser Usage Notes

To use the Paradex SDK in the browser, you'll need to configure your bundler to polyfill Node.js modules:

### Webpack 5

```javascript
// webpack.config.js
module.exports = {
  resolve: {
    fallback: {
      buffer: require.resolve('buffer/'),
      crypto: require.resolve('crypto-browserify'),
      stream: require.resolve('stream-browserify'),
    },
  },
  plugins: [
    new webpack.ProvidePlugin({
      Buffer: ['buffer', 'Buffer'],
      process: 'process/browser',
    }),
  ],
};
```

### Vite

```javascript
// vite.config.js
import { defineConfig } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

export default defineConfig({
  plugins: [nodePolyfills()],
  define: {
    'process.env.NODE_DEBUG': JSON.stringify(''),
  },
});
```

## Examples

See the [examples](./examples) directory for complete working examples:

- **[account-ethereum.ts](./examples/account-ethereum.ts)** - Create client from Ethereum wallet
- **[account-starknet.ts](./examples/account-starknet.ts)** - Create client from Starknet account
- **[withdrawal-node.ts](./examples/withdrawal-node.ts)** - Complete withdrawal flow (Node.js)
- **[withdrawal.ts](./examples/withdrawal.ts)** - Complete withdrawal flow (Browser)

For a full React application example, see: [paradex-react-example](https://github.com/tradeparadex/paradex-react-example)

## API Reference

### Client Methods

| Method                                | Description                            | Returns                |
| ------------------------------------- | -------------------------------------- | ---------------------- |
| `getTokenBalance(token)`              | Get token balance                      | `TokenBalance`         |
| `getMaxWithdraw(token)`               | Get maximum withdrawable amount        | `MaxWithdraw`          |
| `getSocializedLossFactor()`           | Get current socialized loss factor     | `SocializedLossFactor` |
| `getReceivableAmount(token, amount)`  | Calculate amount after socialized loss | `ReceivableAmount`     |
| `withdraw(token, amount, bridgeCall)` | Initiate withdrawal                    | `WithdrawResult`       |
| `waitForTransaction(hash, options?)`  | Wait for transaction confirmation      | `TransactionReceipt`   |
| `getAddress()`                        | Get account address                    | `string`               |
| `getProvider()`                       | Get underlying provider                | `DefaultProvider`      |

`Client.fromEvmOwner({ config, signer, accountAddress? })` returns an `EvmOwnerClient` with `withdraw`, `getReceivableAmount`, `getSocializedLossFactor`, `waitForTransaction`, `getAddress` and `getOwnerAddress`. Owner signers: `EvmOwnerSigner.fromEthers`, `EvmOwnerSigner.fromViem`, `EvmOwnerSigner.fromEip1193`. Bridge calls: `Bridge.starkgateWithdrawCall`.

### Configuration

| Method              | Description                         | Returns         |
| ------------------- | ----------------------------------- | --------------- |
| `Config.fetch(env)` | Fetch configuration for environment | `ParadexConfig` |

### Onboarding

| Method                                     | Description                                             | Returns          |
| ------------------------------------------ | ------------------------------------------------------- | ---------------- |
| `Onboarding.fetch({ apiUrl, publicKey })`  | Get the account address and onboarding status for a key | `OnboardingInfo` |
| `Onboarding.fetch({ apiUrl, ethAddress })` | The same for an EVM wallet's EVM-owned account          | `OnboardingInfo` |

### Signer

| Method                      | Description                  | Returns          |
| --------------------------- | ---------------------------- | ---------------- |
| `Signer.fromEthers(signer)` | Create signer from ethers.js | `EthereumSigner` |

### SessionTypedData (experimental)

| Method                                | Description                                      | Returns           |
| ------------------------------------- | ------------------------------------------------ | ----------------- |
| `createGrant(params)`                 | Build a canonical, validated `SessionGrant`      | `SessionGrant`    |
| `createBuilderApproval(params)`       | Build a canonical, validated `BuilderApproval`   | `BuilderApproval` |
| `buildBuilderApprovalEip712(a, id)`   | EIP-712 typed data for a `BuilderApproval`       | `Eip712TypedData` |
| `buildGrantEip712(grant, chainId)`    | EIP-712 typed data for an EVM wallet             | `Eip712TypedData` |
| `buildGrantSnip12(grant)`             | SNIP-12 rev 1 typed data for a Stark owner       | `TypedData`       |
| `buildPasskeyGrantEip712/Snip12(...)` | Typed data for `PasskeyGrant`                    | typed data        |
| `buildMintEip712/Snip12(...)`         | Typed data for `SessionMint`                     | typed data        |
| `mintChallenge(mint)`                 | WebAuthn challenge for a `SessionMint`           | `string`          |
| `hashEip712(typedData)`               | EIP-712 digest                                   | `Hex`             |
| `hashSnip12(typedData, account)`      | SNIP-12 message hash                             | `Hex`             |
| `validateGrant(grant)`                | Check format rules and lifetime caps             | `void` (throws)   |
| `assertGrantActive(grant, now?)`      | Throw `GRANT_EXPIRED` once the grant has expired | `void` (throws)   |

## Support

- **Discord:** [Join our Discord](https://discord.gg/paradex)
- **Documentation:** [docs.paradex.trade](https://docs.paradex.trade)
- **Issues:** [GitHub Issues](https://github.com/tradeparadex/paradex.js/issues)

## License

MIT

## Warning

⚠️ **This SDK is in active development.** APIs may change between versions. Please check the changelog before upgrading.

## Contributing

Contributions are welcome! Please read our contributing guidelines before submitting pull requests.
