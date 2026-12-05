# Migrating a builder app from Privy subkeys to `BuilderApp`

Builder Codes pays a builder only for orders placed through a **session**
whose grant approves that builder, or by an account that approved the
builder on its own. Subkeys are not a supported path for builder apps: an
order a subkey signs pays no builder fee unless the user separately
approved the builder, and a subkey is a long-lived key the app holds
outside any session's grant, revocable only from the Paradex app.

Some apps signed users in with Privy, let Privy create a Paradex subkey in
the background, and traded with that subkey. The app had turned off
Privy's signing confirmation, so the subkey step went unnoticed. With an injected wallet (MetaMask) the
same flow asks the user to sign a subkey registration.

## What changes

| Before (subkey)                                           | After (`@paradex/sdk` `BuilderApp`)                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------- |
| Privy login, then `POST /v2/onboarding` by hand           | `BuilderApp.connect`, then `openSession()`: the grant opens a new account |
| SIWE subkey registration, `POST /v1/account/keys`         | none: a session key is made in the page and kept in IndexedDB             |
| Subkey JWT from `POST /v1/auth/{subkey}`                  | the session mints and refreshes a JWT per account                         |
| Orders signed by the subkey, builder fields added by hand | `session.placeOrder(order)` signs a `BuilderOrder` with the app's fee     |
| Approval through the REST docs                            | in the grant (`openSession`) or `approveBuilder()`                        |
| Hand-signed Paraclear withdraw                            | `app.withdraw({ amount })`, EIP-191 by the owner wallet                   |

## Steps

1. Replace the Privy subkey code with a wallet adapter. Privy's embedded
   wallet is an EIP-1193 provider:

   ```ts
   import * as Paradex from '@paradex/sdk';
   import { usePrivy, useWallets } from '@privy-io/react-auth';

   const { getAccessToken } = usePrivy();
   const { wallets } = useWallets();
   const embedded = wallets.find((w) => w.walletClientType === 'privy')!;
   const wallet = Paradex.Wallet.fromPrivy({
     provider: await embedded.getEthereumProvider(),
     address: embedded.address,
     getAccessToken,
   });
   ```

2. Connect and open a session that approves your builder:

   ```ts
   const app = await Paradex.BuilderApp.connect({
     environment: 'testnet',
     wallet,
     builder: { account: '0x<your builder account>', feeRate: '0.0005' },
   });
   const session =
     (await app.restoreSession()) ??
     (await app.openSession({ label: 'My app' }));
   ```

   The session grants `trade` only. If your app trades RFQs, ask for
   `trade:rfq` too, and restore only a session that has it:

   ```ts
   const session =
     (await app.restoreSession({ scopes: ['trade:rfq'] })) ??
     (await app.openSession({ scopes: ['trade', 'trade:rfq'] }));
   ```

   RFQ reads need only the scope. RFQ writes (create, execute, drafts)
   through a builder session also need RFQ enabled for your builder and
   for the account's sessions. The scopes must include `trade`, and a
   builder grant cannot carry `trade:block` or `account:settings`.

   For a new user this opens their account. The account exists at once and
   finishes deploying shortly after: `session.accountInfo()` reads
   `onboarding_status: 'ONBOARDING'` until then, and orders may be refused
   with `NOT_ONBOARDED` in that window.

3. Trade through the session. Drop the hand-built `builder` and
   `builder_fee_rate` fields; the session adds them:

   ```ts
   await session.placeOrder({
     market: 'BTC-USD-PERP',
     side: 'BUY',
     type: 'LIMIT',
     size: '0.01',
     price: '60000',
   });
   ```

4. Revoke the old subkeys. Users can do this on the Paradex app's settings
   page; it stops a subkey left in the browser from trading.

5. Handle errors by code with `Paradex.Errors.describe(error)`. The codes
   to expect at launch:
   - `BUILDER_CODES_NOT_ENABLED` (403): Builder Codes is not on for the account yet.
   - `BUILDER_NOT_APPROVED` (403): no live approval, or the session's grant names another builder.
   - `INVALID_REQUEST_PARAMETER` (400): the hint gives the reason and `error.data` the field, such as a fee over the market's cap.
   - `ONBOARDING_RATE_LIMITED` (429) and `INSUFFICIENT_MIN_CHAIN_BALANCE` (400) when opening an account. A Privy wallet's access token skips the balance check for verified users.
   - `RFQ_NOT_ENABLED` (403): RFQ is not enabled for the account. The owner enables it once with `app.enableRfq()`, below. Sessions do not carry builder fees on RFQ at launch.
   - `TOKEN_LIMIT_REACHED` (400) from `app.enableRfq()`: the account has no room for the Paradigm delegation subkey. The user revokes a subkey, then you call it again.

## Things to know

- **Enabling RFQ.** RFQ calls on an account are refused with
  `RFQ_NOT_ENABLED` until the account owner enables RFQ once with
  `app.enableRfq()` (or in the Paradex app). That turns RFQ on for the
  account only: a session's RFQ calls also need `trade:rfq` in its grant
  and Paradex allowing RFQ for your builder's sessions. `enableRfq()`
  provisions the account on Paradigm, the RFQ venue, and registers a
  Paradigm delegation subkey on the account. That subkey is not one of the
  Privy subkeys you are replacing: it signs the account's RFQ trades, it
  counts against the account's subkey limit, and revoking it turns RFQ off
  until the owner enables it again. Revoke the old Privy subkeys first if
  the account is near its limit. The call needs the owner login below,
  since a session cannot enable RFQ, and it is idempotent: on an enabled
  account it returns the same state, so it is safe to call whenever an RFQ
  order is refused with `RFQ_NOT_ENABLED`. RFQ is enabled per account,
  so pass a sub-account as `app.enableRfq({ account })`. It can take up
  to 30 s; a slow call ends as a retryable 503 `SERVICE_UNAVAILABLE`, and
  calling again resumes it.

- **Ending a session keeps the approval.** `session.revoke()` does not end
  the builder approval the session's grant carried; it stays active until it
  expires, by default when the last of the sessions that carried it would
  have expired, unless `app.approveBuilder()` gave it its own expiry (180
  days by default). `app.revokeApproval()` ends it (with an injected wallet, link
  to `app.approvalsSettingsUrl`), revokes every session of the account naming
  your builder on every device, including your page's own, and cancels
  resting orders naming it.

- **Owner login prompt.** `listApprovals()`, `revokeApproval()` and
  `enableRfq()` need the
  owner's own login: a Sign-In with Ethereum message naming the Paradex app
  (for example `app.testnet.paradex.trade`). Privy's embedded wallet signs
  it with no domain warning (behind its usual confirmation, unless the app
  turned that off). An
  injected wallet such as MetaMask warns that the message is for another
  site than yours, so with an injected wallet the three calls throw
  `OWNER_LOGIN_NEEDS_PARADEX_APP`. Check `app.canManageApprovals` and link
  those users to `app.approvalsSettingsUrl` (Paradex settings, Builder
  approvals), which lists and revokes approvals with no warning, or have
  them enable RFQ in the Paradex app. Nothing else in the flow needs this
  login, and the approval calls keep their signatures if the SDK later
  moves them to the session's token.
- **Classic accounts.** A wallet whose Paradex account is Stark-owned
  (opened before one-signature login) can't use a builder app:
  `BuilderApp.connect` throws `STARK_OWNED_ACCOUNT`. Those users keep
  trading in the Paradex app.
- **One builder per session.** A session's orders may name only its own
  grant's builder.
- **Referral codes** are not sent with a grant that names a builder. Call
  `app.onboard({ referralCode })` before the first `openSession()` if you
  need one.
- **Contract wallets** (ERC-1271 smart accounts) are not supported; the
  wallet must be an EOA.
