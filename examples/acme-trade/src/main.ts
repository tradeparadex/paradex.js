import type { Eip1193Provider, Fill } from '@paradex/sdk';

import type { Backend, Connected, Stats } from './backend.ts';
import { MARKET, readConfig, type AcmeConfig } from './config.ts';
import { DEMO_CONFIG, DEMO_ORDER, demoBackend } from './demo.ts';
import { bps, errorText, shortAddress, usdc } from './format.ts';
import { liveBackend } from './live.ts';
import { rfqView } from './rfq-view.ts';

type InjectedProvider = Eip1193Provider & {
  on?: (
    event: 'accountsChanged',
    handler: (accounts: readonly string[]) => void,
  ) => void;
};

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (element == null) throw new Error(`#${id} is missing`);
  return element as T;
}

function loadConfig(): AcmeConfig {
  try {
    return readConfig(import.meta.env);
  } catch (error) {
    say(errorText(error), 'error');
    throw error;
  }
}

const demo = new URLSearchParams(location.search).has('demo');
const config = demo ? DEMO_CONFIG : loadConfig();
const provider = (window as { ethereum?: InjectedProvider }).ethereum;
const backend: Backend = demo
  ? demoBackend(config)
  : liveBackend(config, provider, (reason) => {
      sessionDropped = true;
      sessionOver(`Your session ended. ${errorText(reason)}`);
    });

let connected: Connected | undefined;
let restingOrder: string | undefined;
let sessionDropped = false;

function say(text: string, kind: 'info' | 'error' = 'info'): void {
  const message = $('message');
  message.textContent = text;
  message.className = kind;
  message.hidden = text === '';
}

/** Runs one action: one at a time, with its errors shown. */
async function run(text: string, action: () => Promise<void>): Promise<void> {
  const buttons = [...document.querySelectorAll('button')];
  for (const b of buttons) b.disabled = true;
  sessionDropped = false;
  say(text);
  try {
    await action();
  } catch (error) {
    // A dropped session has already said so, and why.
    if (!sessionDropped) say(errorText(error), 'error');
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

const rfq = rfqView({ backend, config, demo, run, say });

function showStart(): void {
  rfq.hide();
  $('start-card').hidden = false;
  $('trade-card').hidden = true;
  $('fills-card').hidden = true;
  $('settings-card').hidden = true;
  const isNew = connected?.accountExists === false;
  $('start').textContent = isNew
    ? 'Create account and approve'
    : 'Approve and start trading';
  $('start-text').textContent = isNew
    ? 'Your wallet has no Paradex account yet. One signature opens it, and lets Acme Trade place orders for you and charge its fee.'
    : 'One signature lets Acme Trade place orders for you and charge its fee.';
}

function showTrading(): void {
  $('start-card').hidden = true;
  $('trade-card').hidden = false;
  $('fills-card').hidden = false;
  $('settings-card').hidden = false;
  void rfq.show();
}

function sessionOver(text: string): void {
  setResting(undefined);
  showStart();
  say(text);
}

function setResting(id: string | undefined, text = ''): void {
  restingOrder = id;
  const row = $('resting');
  row.hidden = id == null;
  const label = row.querySelector('span');
  if (label != null) label.textContent = text;
}

function cell(text: string): HTMLTableCellElement {
  const td = document.createElement('td');
  td.textContent = text;
  return td;
}

function fillRow(fill: Fill): HTMLTableRowElement {
  const row = document.createElement('tr');
  row.append(
    cell(fill.side === 'BUY' ? 'Buy' : 'Sell'),
    cell(fill.size),
    cell(fill.price),
    cell(fill.builder != null ? shortAddress(fill.builder) : 'None'),
    cell(fill.builder_fee_rate != null ? bps(fill.builder_fee_rate) : '-'),
    cell(fill.builder_fee != null ? usdc(fill.builder_fee) : '-'),
  );
  return row;
}

async function refresh(): Promise<readonly Fill[]> {
  const [fills, orders] = await Promise.all([
    backend.listFills(),
    backend.listOpenOrders(),
  ]);
  const [order] = orders;
  setResting(
    order?.id,
    order != null
      ? `Open order${orders.length > 1 ? ` (1 of ${orders.length})` : ''}: ${order.size} at ${order.price}`
      : '',
  );
  $('fills').replaceChildren(...fills.map(fillRow));
  $('no-fills').hidden = fills.length > 0;
  return fills;
}

/** After an action that worked: a failed refresh must not hide that. */
async function refreshAfter(done: string): Promise<readonly Fill[]> {
  try {
    return await refresh();
  } catch (error) {
    if (!sessionDropped) {
      say(`${done} Could not refresh: ${errorText(error)}`, 'error');
    }
    return [];
  }
}

/** The fill is written just after the order is accepted. */
async function waitForFill(orderId: string, done: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const fills = await refreshAfter(done);
    if (sessionDropped || fills.some((f) => f.order_id === orderId)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  // No fill: say so if Paradex closed the order, e.g. outside its price band.
  const order = await backend.findOrder(orderId).catch(() => undefined);
  if (order?.status === 'CLOSED' && order.cancel_reason != null) {
    say(`Order closed without a fill: ${order.cancel_reason}`, 'error');
  }
}

function showStats(stats: Stats | undefined, isDemo: boolean): void {
  $('stats-card').hidden = false;
  $('stats-badge').hidden = !isDemo;
  $('show-demo-stats').hidden = stats != null;
  const week = stats?.stats.find((s) => s.window === '7d');
  const rank = stats?.leaderboard.find(
    (r) => r.builder.account === week?.builder.account,
  )?.rank;
  $('stats').textContent =
    week == null
      ? 'Paradex has no stats for this builder yet.'
      : `Fees earned ${usdc(week.fees_paid)} · volume ${usdc(week.volume)} · ${week.users} users · ${week.fills} fills${rank != null ? ` · rank ${rank}` : ''}`;
}

const form = $<HTMLFormElement>('order');
const field = (name: string): HTMLInputElement | HTMLSelectElement =>
  form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;

function showFee(): void {
  try {
    $('fee').textContent = usdc(
      backend.estimateFee(field('size').value, field('price').value),
    );
  } catch {
    $('fee').textContent = '-';
  }
}

$('connect').addEventListener('click', () => {
  void run('Connecting…', async () => {
    connected = await backend.connect();
    $('wallet').textContent = shortAddress(connected.owner);
    $('connect').hidden = true;
    $('welcome-card').hidden = true;
    say('');
    if (connected.sessionRestored) {
      showTrading();
      const text = 'Welcome back. Your session is still open.';
      say(text);
      await refreshAfter(text);
    } else {
      showStart();
    }
    // Stats are public and optional: they must not block trading.
    await backend
      .stats()
      .then((s) => {
        showStats(s, demo);
      })
      .catch(() => {
        showStats(undefined, false);
        $('stats').textContent = 'Could not load stats.';
      });
  });
});

$('start').addEventListener('click', () => {
  void run('Sign in your wallet…', async () => {
    await backend.openSession();
    const isNew = connected?.accountExists === false;
    if (connected != null) connected = { ...connected, accountExists: true };
    showTrading();
    const text = isNew
      ? 'Account opened and fee approved. You can trade once it is active.'
      : 'Approved. You can trade now.';
    say(text);
    await refreshAfter(text);
  });
});

form.addEventListener('input', () => {
  // A market order takes no price; one typed here only feeds the estimate.
  (field('price') as HTMLInputElement).required =
    field('type').value === 'LIMIT';
  showFee();
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void run('Placing order…', async () => {
    const type = field('type').value as 'MARKET' | 'LIMIT';
    const order = await backend.placeOrder({
      market: MARKET,
      side: field('side').value as 'BUY' | 'SELL',
      type,
      size: field('size').value,
      ...(type === 'LIMIT' || demo ? { price: field('price').value } : {}),
    });
    const text = `Order sent with a ${bps(order.builder_fee_rate ?? '0')} builder fee.`;
    say(text);
    await waitForFill(order.id, text);
  });
});

$('cancel').addEventListener('click', () => {
  void run('Cancelling…', async () => {
    if (restingOrder != null) await backend.cancelOrder(restingOrder);
    say('Order cancelled.');
    await refreshAfter('Order cancelled.');
  });
});

$('refresh').addEventListener('click', () => {
  void run('', async () => {
    await refresh();
  });
});

$('show-demo-stats').addEventListener('click', () => {
  void demoBackend(config)
    .stats()
    .then((s) => {
      showStats(s, true);
    });
});

$('revoke').addEventListener('click', () => {
  void run('Ending session…', async () => {
    await backend.revoke();
    sessionOver('Session ended. Acme Trade can no longer trade for you.');
  });
});

// The wallet also reports the account the user first connects with.
provider?.on?.('accountsChanged', (accounts) => {
  if (demo || connected == null) return;
  if (accounts[0]?.toLowerCase() !== connected.owner.toLowerCase()) {
    location.reload();
  }
});

$('demo-badge').hidden = !demo;
$('fee-rate').textContent = bps(config.feeRate);
$('order-fee-rate').textContent = bps(config.feeRate);
$('max-fee-rate').textContent = bps(config.maxFeeRate);
$<HTMLAnchorElement>('approvals').href = backend.approvalsUrl;
field('size').value = demo ? DEMO_ORDER.size : '0.001';
field('price').value = demo ? DEMO_ORDER.price : '';
showFee();
