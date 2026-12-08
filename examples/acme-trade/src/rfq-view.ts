import * as Paradex from '@paradex/sdk';
import type { Fill } from '@paradex/sdk';

import type { Backend } from './backend.ts';
import { APP_NAME, type AcmeConfig } from './config.ts';
import { DEMO_RFQ } from './demo.ts';
import { bps, errorText, usdc } from './format.ts';
import {
  blockBuilderFeeEstimate,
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
  // Bumped by stopPolling(): a poll() that resumes after an await from an
  // older generation writes nothing and arms no timer.
  let generation = 0;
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
    generation += 1;
    if (timer != null) clearTimeout(timer);
    timer = undefined;
  }

  const isOpen = (): boolean =>
    rfq?.state === 'OPEN' && !isExpired(rfq, Date.now());

  /** Whether the quote covers the whole RFQ: execute is fill-or-kill. */
  const coversRfq = (q: { quantity?: string }): boolean =>
    rfq == null ||
    q.quantity == null ||
    Number(q.quantity) >= Number(rfq.quantity);

  function showQuote(): void {
    if (rfq == null) return;
    $('rfq-status').textContent = rfqStatus(rfq, Date.now());
    const open = isOpen();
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
    const whole = coversRfq(quote);
    if (!whole) {
      $('rfq-quote').textContent +=
        ` (the RFQ is for ${rfq.quantity}; Execute waits for a quote for all of it)`;
    }
    $<HTMLButtonElement>('rfq-execute').hidden = !open || !whole;
  }

  /** Polls the RFQ and its quotes until it closes or expires. */
  async function poll(): Promise<void> {
    if (rfq == null) return;
    const current = rfq;
    const mine = generation;
    try {
      // A closed RFQ has no quotes (the bbo answers NOT_FOUND), so read
      // the state first and ask for quotes only while it is open.
      const latest = (await rfqs().get(current.id)) ?? current;
      if (mine !== generation) return;
      rfq = latest;
      const next =
        latest.state === 'OPEN'
          ? executablePrice(await rfqs().bbo(latest.id), side)
          : 'NO_MATCH';
      if (mine !== generation) return;
      quote = next;
    } catch (error) {
      if (mine !== generation) return;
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
      // Execute takes the open RFQ's side and tick, so one RFQ at a time.
      if (isOpen()) throw new Error('Cancel the open RFQ first.');
      const legs = readLegs();
      const newSide = field('side').value as Side;
      const strategy = legs.filter((l) => l.price == null);
      if (strategy.length === 0)
        throw new Error('Add at least one leg that is not a hedge.');
      const newTick = packageTick(
        await Promise.all(
          strategy.map(async (l) => ({
            ratio: l.ratio,
            tick: await rfqs().tick(l.market),
          })),
        ),
      );
      let created: Rfq;
      try {
        created = await rfqs().create({
          legs,
          quantity: field('quantity').value.trim(),
          label: rfqLabel(APP_NAME, Date.now(), Math.random()),
          side: newSide,
        });
      } catch (error) {
        if (Paradex.Errors.isCode(error, 'RFQ_NOT_ENABLED'))
          $('rfq-enable').hidden = false;
        throw error;
      }
      stopPolling();
      rfq = created;
      side = newSide;
      tick = newTick;
      sentLegs = legs;
      quote = 'NO_MATCH';
      $('rfq-enable').hidden = true;
      $('rfq-live').hidden = false;
      $('rfq-fills-box').hidden = true;
      $('rfq-tick').textContent = tick;
      $('rfq-fee-rate').textContent = await feeEstimate(legs, created.quantity);
      say('RFQ sent to makers. Quotes show here as they arrive.');
      await poll();
    });
  });

  $('rfq-execute').addEventListener('click', () => {
    void run('Executing…', async () => {
      if (rfq == null || quote === 'NO_MATCH')
        throw new Error('No quote to take');
      if (!coversRfq(quote))
        throw new Error('The quote does not cover the whole RFQ.');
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
      // The venue has taken the order; the trade settles a moment later.
      for (let attempt = 0; attempt < 10; attempt++) {
        const rejected = rfqs().tradeRejection(current.id);
        if (rejected != null) {
          await poll();
          throw new Error(`The block trade was rejected: ${rejected}`);
        }
        if (await showFills(sentLegs, seen)) {
          rfq = (await rfqs().get(current.id)) ?? current;
          showQuote();
          $<HTMLButtonElement>('rfq-execute').hidden = true;
          say(`Block trade filled at ${price}.`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await poll();
      say(
        'The venue took the order but no fills have shown up yet. Check the RFQ status.',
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
      // The list can lag the venue a moment: show the state it reports.
      await new Promise((resolve) => setTimeout(resolve, demo ? 0 : 1500));
      await poll();
    });
  });

  const feeBasis = `${bps(config.feeRate)} of each leg's size × the underlying's price`;

  /**
   * The rate, and the most the fee can come to: every leg pays on the
   * underlying's notional, the hedge included. Option legs pay less when
   * 12.5% of their premium is lower.
   */
  async function feeEstimate(
    legs: readonly RfqLeg[],
    quantity: string,
  ): Promise<string> {
    const underlying = legs[0]?.market.split('-')[0];
    try {
      const mark = await rfqs().markPrice(`${underlying ?? 'BTC'}-USD-PERP`);
      const most = blockBuilderFeeEstimate(
        legs,
        quantity,
        config.feeRate,
        mark,
      );
      return `${feeBasis}: up to ${usdc(most)} (option legs at most 12.5% of their premium)`;
    } catch {
      return feeBasis;
    }
  }

  $('rfq-fee-rate').textContent = feeBasis;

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
