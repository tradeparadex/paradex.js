import * as Paradex from '@paradex/sdk';
import type { Fill } from '@paradex/sdk';

import type { Backend } from './backend.ts';
import { APP_NAME, type AcmeConfig } from './config.ts';
import { DEMO_RFQ } from './demo.ts';
import { bps, errorText, usdc } from './format.ts';
import {
  defaultSpread,
  executablePrice,
  isExpired,
  netPriceLabel,
  packageTick,
  rfqLabel,
  rfqStatus,
  roundToTick,
  type Rfq,
  type RfqClient,
  type RfqLeg,
  type Side,
} from './rfq.ts';

export interface RfqViewDeps {
  readonly backend: Backend;
  readonly config: AcmeConfig;
  readonly demo: boolean;
  readonly run: (text: string, action: () => Promise<void>) => Promise<void>;
  readonly say: (text: string, kind?: 'info' | 'error') => void;
}

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (element == null) throw new Error(`#${id} is missing`);
  return element as T;
}

const POLL_MS = 2000;

/** The block trade card: legs, live quotes, execute and cancel. */
export function rfqView({ backend, config, demo, run, say }: RfqViewDeps): {
  show: () => Promise<void>;
  hide: () => void;
} {
  const form = $<HTMLFormElement>('rfq-form');
  const field = (name: string): HTMLInputElement | HTMLSelectElement =>
    form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;

  let client: RfqClient | undefined;
  let rfq: Rfq | undefined;
  let side: Side = 'BUY';
  let tick: string | undefined;
  let quote: { price: string; quantity?: string } | 'NO_MATCH' = 'NO_MATCH';
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The legs as sent: the RFQ list answers with Paradigm market names
  // (BTC-PERPETUAL), while fills use Paradex names (BTC-USD-PERP).
  let sentLegs: readonly RfqLeg[] = [];

  const rfqs = (): RfqClient => {
    client ??= backend.rfq();
    return client;
  };

  function legRow(leg: RfqLeg): HTMLTableRowElement {
    const row = document.createElement('tr');
    row.innerHTML = `
      <td><input name="leg-market" list="rfq-markets" required /></td>
      <td><select name="leg-side"><option value="BUY">Buy</option><option value="SELL">Sell</option></select></td>
      <td><input name="leg-ratio" inputmode="numeric" pattern="[1-9][0-9]*" required /></td>
      <td><input name="leg-hedge" type="checkbox" /></td>
      <td><button type="button" aria-label="Remove leg">×</button></td>`;
    const [market, legSide, ratio, hedge] = [
      ...row.querySelectorAll('input, select'),
    ] as [
      HTMLInputElement,
      HTMLSelectElement,
      HTMLInputElement,
      HTMLInputElement,
    ];
    market.value = leg.market;
    legSide.value = leg.side;
    ratio.value = leg.ratio;
    hedge.checked = leg.price != null;
    row.querySelector('button')?.addEventListener('click', () => {
      row.remove();
    });
    return row;
  }

  function readLegs(): RfqLeg[] {
    return [...$('rfq-legs').querySelectorAll('tr')].map((row) => {
      const [market, legSide, ratio, hedge] = [
        ...row.querySelectorAll('input, select'),
      ] as [
        HTMLInputElement,
        HTMLSelectElement,
        HTMLInputElement,
        HTMLInputElement,
      ];
      return {
        market: market.value.trim(),
        side: legSide.value as Side,
        ratio: ratio.value.trim(),
        // Any positive price marks a hedge; the server sets it to the mark.
        ...(hedge.checked ? { price: '1' } : {}),
      };
    });
  }

  function setLegs(legs: readonly RfqLeg[]): void {
    $('rfq-legs').replaceChildren(...legs.map(legRow));
  }

  function stopPolling(): void {
    if (timer != null) clearTimeout(timer);
    timer = undefined;
  }

  function showQuote(): void {
    if (rfq == null) return;
    $('rfq-status').textContent = rfqStatus(rfq, Date.now());
    const open = rfq.state === 'OPEN' && !isExpired(rfq, Date.now());
    $<HTMLButtonElement>('rfq-cancel').hidden = !open;
    if (quote === 'NO_MATCH') {
      $('rfq-quote').textContent = open
        ? 'No maker quote yet (NO_MATCH). Waiting for makers…'
        : 'None';
      $('rfq-price').textContent = '-';
      $<HTMLButtonElement>('rfq-execute').hidden = true;
      return;
    }
    const price =
      tick != null ? roundToTick(quote.price, tick, side) : quote.price;
    $('rfq-quote').textContent =
      `${quote.price}${quote.quantity != null ? ` for ${quote.quantity}` : ''}`;
    $('rfq-price').textContent = `${price} · ${netPriceLabel(price, side)}`;
    $<HTMLButtonElement>('rfq-execute').hidden = !open;
  }

  /** Polls the RFQ and its quotes until it closes or expires. */
  async function poll(): Promise<void> {
    if (rfq == null) return;
    const current = rfq;
    try {
      // A closed RFQ has no quotes (the bbo answers NOT_FOUND), so read
      // the state first and ask for quotes only while it is open.
      const latest = await rfqs().get(current.id, current.label ?? '');
      if (rfq?.id !== current.id) return;
      rfq = latest ?? current;
      quote =
        rfq.state === 'OPEN'
          ? executablePrice(await rfqs().bbo(rfq.id), side)
          : 'NO_MATCH';
    } catch (error) {
      // A closed RFQ has no quotes; anything else is worth showing.
      if (rfq?.state === 'OPEN') say(errorText(error), 'error');
    }
    showQuote();
    if (rfq?.state === 'OPEN' && !isExpired(rfq, Date.now())) {
      timer = setTimeout(() => void poll(), POLL_MS);
    } else if (rfq != null) {
      $<HTMLButtonElement>('rfq-execute').hidden = true;
      $<HTMLButtonElement>('rfq-cancel').hidden = true;
      if (isExpired(rfq, Date.now()))
        say('The RFQ expired. Request quotes again.');
    }
  }

  function fillRow(fill: Fill): HTMLTableRowElement {
    const row = document.createElement('tr');
    for (const text of [
      fill.market,
      fill.side === 'BUY' ? 'Buy' : 'Sell',
      fill.size,
      fill.price,
      fill.builder_fee_rate != null ? bps(fill.builder_fee_rate) : '-',
      fill.builder_fee != null ? usdc(fill.builder_fee) : '-',
    ]) {
      const td = document.createElement('td');
      td.textContent = text;
      row.append(td);
    }
    return row;
  }

  /**
   * The block trade's fills, with the builder fee each paid, once every
   * leg has one. `seen` holds the fill ids from before the execute, so an
   * earlier trade on the same legs never counts.
   */
  async function showFills(
    legs: readonly RfqLeg[],
    seen: ReadonlySet<string>,
  ): Promise<boolean> {
    const markets = new Set(legs.map((l) => l.market));
    const fills = (await backend.listRecentFills()).filter(
      (f) =>
        f.fill_type === 'BLOCK_TRADE' &&
        markets.has(f.market) &&
        !seen.has(f.id),
    );
    if ([...markets].some((m) => !fills.some((f) => f.market === m)))
      return false;
    $('rfq-fills-box').hidden = false;
    $('rfq-fills').replaceChildren(...fills.map(fillRow));
    const total = fills.reduce(
      (sum, f) => sum + Number(f.builder_fee ?? '0'),
      0,
    );
    $('rfq-fee-total').textContent =
      `Acme Trade earned ${usdc(String(total))} on this block trade.`;
    return true;
  }

  $('add-leg').addEventListener('click', () => {
    $('rfq-legs').append(legRow({ market: '', side: 'BUY', ratio: '1' }));
  });

  $('enable-rfq').addEventListener('click', () => {
    void run('Sign in your wallet to enable RFQ…', async () => {
      const { link } = await backend.enableRfq();
      if (link != null) {
        const anchor = $<HTMLAnchorElement>('enable-rfq-link');
        anchor.href = link;
        anchor.hidden = false;
        say(
          'Your wallet would flag enabling RFQ here as another site, so turn it on in the Paradex app, then come back.',
        );
        return;
      }
      $('rfq-enable').hidden = true;
      say('RFQ is on for your account.');
    });
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('Requesting quotes…', async () => {
      stopPolling();
      const legs = readLegs();
      sentLegs = legs;
      side = field('side').value as Side;
      const strategy = legs.filter((l) => l.price == null);
      if (strategy.length === 0)
        throw new Error('Add at least one leg that is not a hedge.');
      tick = packageTick(
        await Promise.all(
          strategy.map(async (l) => ({
            ratio: l.ratio,
            tick: await rfqs().tick(l.market),
          })),
        ),
      );
      try {
        rfq = await rfqs().create({
          legs,
          quantity: field('quantity').value.trim(),
          label: rfqLabel(APP_NAME, Date.now(), Math.random()),
        });
      } catch (error) {
        if (Paradex.Errors.isCode(error, 'RFQ_NOT_ENABLED'))
          $('rfq-enable').hidden = false;
        throw error;
      }
      quote = 'NO_MATCH';
      $('rfq-enable').hidden = true;
      $('rfq-live').hidden = false;
      $('rfq-fills-box').hidden = true;
      $('rfq-tick').textContent = tick;
      say('RFQ sent to makers. Quotes show here as they arrive.');
      await poll();
    });
  });

  $('rfq-execute').addEventListener('click', () => {
    void run('Executing…', async () => {
      if (rfq == null || quote === 'NO_MATCH')
        throw new Error('No quote to take');
      stopPolling();
      const current = rfq;
      const price =
        tick != null ? roundToTick(quote.price, tick, side) : quote.price;
      const seen = new Set((await backend.listRecentFills()).map((f) => f.id));
      await rfqs().execute(current.id, {
        price,
        quantity: current.quantity,
        side,
        label: `${current.label ?? APP_NAME}-x`,
        builder: { account: config.builderAccount, feeRate: config.feeRate },
      });
      say('Block trade sent. Waiting for the fills…');
      // The execute answers 202: the trade settles a moment later.
      for (let attempt = 0; attempt < 10; attempt++) {
        if (await showFills(sentLegs, seen)) {
          rfq = (await rfqs().get(current.id, current.label ?? '')) ?? current;
          showQuote();
          $<HTMLButtonElement>('rfq-execute').hidden = true;
          say(`Block trade filled at ${price}.`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await poll();
      say(
        'No fills yet: the makers may have pulled their quote (NO_MATCH). Check the RFQ status.',
        'error',
      );
    });
  });

  $('rfq-cancel').addEventListener('click', () => {
    void run('Cancelling RFQ…', async () => {
      if (rfq == null) return;
      stopPolling();
      await rfqs().cancel(rfq.id);
      say('RFQ cancelled.');
      // The cancel is asynchronous too: show the state the list reports.
      await new Promise((resolve) => setTimeout(resolve, demo ? 0 : 1500));
      await poll();
    });
  });

  $('rfq-fee-rate').textContent = `${bps(config.feeRate)} on each leg`;

  return {
    show: async () => {
      client = undefined;
      $('rfq-card').hidden = false;
      field('quantity').value ||= DEMO_RFQ.quantity;
      if ($('rfq-legs').childElementCount > 0) return;
      setLegs(DEMO_RFQ.legs);
      if (demo) {
        $('rfq-platform').textContent = 'AVAILABLE';
        return;
      }
      // Optional: the create is the authority on markets and venue state.
      try {
        const [state, markets] = await Promise.all([
          rfqs().platformState(),
          rfqs().markets(),
        ]);
        $('rfq-platform').textContent = state;
        $('rfq-markets').replaceChildren(
          ...markets.map((m) =>
            Object.assign(document.createElement('option'), { value: m }),
          ),
        );
        const legs = defaultSpread(markets, 'BTC', Date.now());
        if (legs != null) setLegs(legs);
      } catch (error) {
        $('rfq-platform').textContent = 'Unknown';
        if (Paradex.Errors.isCode(error, 'RFQ_NOT_ENABLED')) return;
        say(`Could not load RFQ markets: ${errorText(error)}`, 'error');
      }
    },
    hide: () => {
      stopPolling();
      rfq = undefined;
      $('rfq-card').hidden = true;
      $('rfq-live').hidden = true;
    },
  };
}
