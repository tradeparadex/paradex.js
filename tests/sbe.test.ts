import {
  binaryFrame,
  channelDelivers,
  channelsOverlap,
  decodeSbe,
  isSbeFrame,
  SbeDecodeError,
  withSbeParams,
} from '../src/sbe';

// Each frame was made by the Paradex websocket server's own encoder, from the
// object in `json`: what the JSON feed sends for the same update. To add or
// regenerate frames for a new schema version, encode the same objects with
// the server's generated codec (`common.types/sbe` in the Paradex server
// repo) and write each one's bytes as `hex`; never edit the hex by hand.
import frames from './fixtures/sbe-frames.json';

interface Frame {
  readonly name: string;
  readonly channel: string;
  readonly version: number;
  readonly hex: string;
  readonly json: Record<string, unknown>;
}

const FRAMES = frames as unknown as readonly Frame[];

function bytesOf(name: string): Uint8Array {
  const frame = FRAMES.find((f) => f.name === name);
  if (frame == null) throw new Error(`no frame ${name}`);
  return new Uint8Array(Buffer.from(frame.hex, 'hex'));
}

/** JSON fields the binary messages do not carry. */
const ABSENT: Record<string, readonly string[]> = {
  orders: ['timestamp'],
  fills: ['remaining_size'],
  positions: ['id', 'average_exit_price', 'realized_positional_funding_pnl'],
};

/** Where a binary message reads differently from the JSON one. */
const DIFFERENT: Record<string, Record<string, unknown>> = {
  // Before version 2 only the wrapped number is sent.
  'trade v1': { id: expect.stringMatching(/^-?\d+$/) },
  // Before version 1 the rate has 8 decimal places.
  'summary v0': {
    funding_rate: '-0.0001',
    forward_rate: undefined,
    risk_free_rate: undefined,
    settlement_twap_estimate: undefined,
  },
  'funding v0': { impact_premium_rate: undefined },
  // The JSON feed sends seconds here, against its documentation.
  'funding comparison': { last_updated_at: 1764806400000 },
};

describe('decodeSbe', () => {
  test.each(FRAMES.map((f) => [f.name, f] as const))(
    'reads %s as the JSON feed sends it',
    (name, frame) => {
      const message = decodeSbe(bytesOf(name));
      const base = frame.channel.split('.')[0] ?? '';
      const expected = Object.fromEntries(
        Object.entries({ ...frame.json, ...DIFFERENT[name] }).filter(
          ([field, value]) =>
            value !== undefined && ABSENT[base]?.includes(field) !== true,
        ),
      );
      if (message == null) throw new Error('control message');
      expect(message.data).toStrictEqual(expected);
      expect(message.base).toBe(base);
      expect(channelDelivers(frame.channel, message)).toBe(true);
    },
  );

  test('covers every message type', () => {
    const ids = new Set(FRAMES.map((f) => bytesOf(f.name)[2]));
    expect([...ids].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      1, 2, 3, 4, 5, 6, 20, 21, 22, 23,
    ]);
  });

  test('skips fields a newer server adds to the fixed part', () => {
    const old = bytesOf('order');
    const blockLength = new DataView(old.buffer).getUint16(0, true);
    const grown = new Uint8Array(old.byteLength + 4);
    grown.set(old.subarray(0, 8 + blockLength));
    grown.fill(0xff, 8 + blockLength, 12 + blockLength);
    grown.set(old.subarray(8 + blockLength), 12 + blockLength);
    new DataView(grown.buffer).setUint16(0, blockLength + 4, true);
    expect(decodeSbe(grown)).toEqual(decodeSbe(old));
  });

  test('ignores texts a newer server adds at the end', () => {
    const old = bytesOf('fill');
    const grown = new Uint8Array(old.byteLength + 3);
    grown.set(old);
    grown.set([2, 0x61, 0x62], old.byteLength);
    expect(decodeSbe(grown)).toEqual(decodeSbe(old));
  });

  test('reads a version 2 trade without its text id', () => {
    const full = bytesOf('trade');
    const message = decodeSbe(full.subarray(0, full.byteLength - 29));
    expect(message?.data.id).toBe(decodeSbe(bytesOf('trade v1'))?.data.id);
    expect(message?.market).toBe('BTC-USD-PERP');
  });

  test('reads from the middle of a larger buffer', () => {
    const frame = bytesOf('account');
    const padded = new Uint8Array(frame.byteLength + 20);
    padded.set(frame, 11);
    expect(decodeSbe(padded.subarray(11, 11 + frame.byteLength))).toEqual(
      decodeSbe(frame),
    );
  });

  test('never reads a cut-off fixed part', () => {
    for (const { name } of FRAMES) {
      const frame = bytesOf(name);
      const blockLength = new DataView(frame.buffer).getUint16(0, true);
      for (let end = 8; end < 8 + blockLength; end++) {
        expect(() => decodeSbe(frame.subarray(0, end))).toThrow(SbeDecodeError);
      }
    }
  });

  test('refuses a cut-off text or group, and a fixed part too short', () => {
    const fill = bytesOf('fill');
    expect(() => decodeSbe(fill.subarray(0, -1))).toThrow(SbeDecodeError);
    const book = bytesOf('book snapshot');
    const end = 8 + new DataView(book.buffer).getUint16(0, true);
    expect(() => decodeSbe(book.subarray(0, end + 10))).toThrow(SbeDecodeError);
    const short = bytesOf('bbo');
    new DataView(short.buffer).setUint16(0, 20, true);
    expect(() => decodeSbe(short)).toThrow(SbeDecodeError);
  });

  test('names an unknown value UNKNOWN rather than guessing', () => {
    const frame = bytesOf('account');
    const status = 8 + 8 * 8 + 8 + 32 + 8;
    frame[status] = 254;
    expect(decodeSbe(frame)?.data.status).toBe('UNKNOWN');
  });

  test('reads a fill flag the schema has no bit for as UNKNOWN', () => {
    const bytes = bytesOf('fill transfer');
    // The fill's flags byte; bit 7 is the schema's UNKNOWN.
    bytes[115] = 0x80;
    expect(decodeSbe(bytes)?.data.flags).toEqual(['UNKNOWN']);
  });

  test('keeps request_info when only one of its codes is set', () => {
    const bytes = bytesOf('order modify');
    // The order's request type, now UNSPECIFIED; the status stays REJECTED.
    bytes[135] = 0;
    expect(decodeSbe(bytes)?.data.request_info).toMatchObject({
      status: 'REJECTED',
      request_type: 'UNSPECIFIED',
    });
    bytes[134] = 0;
    expect(decodeSbe(bytes)?.data).not.toHaveProperty('request_info');
  });

  test('skips control messages and refuses unknown ones', () => {
    const header = (template: number, schema = 1): Uint8Array =>
      new Uint8Array([0, 0, template, 0, schema, 0, 3, 0]);
    expect(decodeSbe(header(40))).toBeUndefined();
    expect(decodeSbe(header(41))).toBeUndefined();
    expect(() => decodeSbe(header(99))).toThrow('unknown message type 99');
    expect(() => decodeSbe(header(2, 7))).toThrow(SbeDecodeError);
    expect(() => decodeSbe(new Uint8Array(3))).toThrow(SbeDecodeError);
  });
});

test('binaryFrame and isSbeFrame tell bytes and text apart', () => {
  const frame = bytesOf('bbo');
  expect(binaryFrame('text')).toBeUndefined();
  expect(binaryFrame(undefined)).toBeUndefined();
  for (const data of [frame, frame.buffer, Buffer.from(frame)]) {
    expect(Buffer.from(binaryFrame(data) ?? [])).toEqual(Buffer.from(frame));
  }
  expect(isSbeFrame(frame)).toBe(true);
  expect(isSbeFrame(new TextEncoder().encode('{"jsonrpc":"2.0"}'))).toBe(false);
});

test('withSbeParams asks for version 3 unless the URL already asks', () => {
  expect(withSbeParams('wss://h/v1')).toBe(
    'wss://h/v1?sbeSchemaId=1&sbeSchemaVersion=3',
  );
  expect(withSbeParams('wss://h/v1?a=b')).toBe(
    'wss://h/v1?a=b&sbeSchemaId=1&sbeSchemaVersion=3',
  );
  expect(withSbeParams('/ws#f')).toBe('/ws?sbeSchemaId=1&sbeSchemaVersion=3#f');
  const own = 'wss://h/v1?sbeSchemaId=1&sbeSchemaVersion=2';
  expect(withSbeParams(own)).toBe(own);
});

test.each([
  ['orders.ALL', 'orders.BTC-USD-PERP', true],
  ['orders.ETH-USD-PERP', 'orders.BTC-USD-PERP', false],
  ['orders.ALL', 'fills.ALL', false],
  ['orders.ALL', 'orders.ALL', false],
  ['order_book.X.deltas', 'order_book.X.interactive@15@100ms', true],
  ['order_book.X.deltas', 'order_book.Y.deltas', false],
  ['markets_summary', 'markets_summary.X', true],
  [
    'funding_rate_comparison.ALL@1000ms',
    'funding_rate_comparison.X@1000ms',
    true,
  ],
  // Text messages name their channel.
  ['transfers', 'transfers.X', false],
])('channelsOverlap(%s, %s) is %p', (a, b, overlap) => {
  expect(channelsOverlap(a, b)).toBe(overlap);
  expect(channelsOverlap(b, a)).toBe(overlap);
});

test('channelDelivers goes by the channel and its market', () => {
  const order = decodeSbe(bytesOf('order'));
  if (order == null) throw new Error('control message');
  expect(channelDelivers('orders.BTC-USD-PERP', order)).toBe(true);
  expect(channelDelivers('orders.ETH-USD-PERP', order)).toBe(false);
  expect(channelDelivers('fills.BTC-USD-PERP', order)).toBe(false);
});
