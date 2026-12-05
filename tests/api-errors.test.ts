import {
  BuilderAppError,
  describeApiError,
  isApiErrorCode,
} from '../src/api-errors';
import { SessionApiError } from '../src/session-transport';
import { SessionGrantError } from '../src/session-typed-data';
import { WalletRejectedError } from '../src/wallet';

describe('describeApiError', () => {
  test.each([
    [403, 'BUILDER_CODES_NOT_ENABLED', false],
    [403, 'RFQ_NOT_ENABLED', false],
    [400, 'INVALID_REQUEST_PARAMETER', false],
    [429, 'ONBOARDING_RATE_LIMITED', true],
    [400, 'INSUFFICIENT_MIN_CHAIN_BALANCE', false],
    [403, 'BUILDER_NOT_APPROVED', false],
  ])('%i %s', (status, code, retryable) => {
    const d = describeApiError(
      new SessionApiError(status, { error: code, message: 'm' }),
    );
    expect(d).toMatchObject({ code, status, retryable });
    expect(d.hint).not.toBe('');
  });

  test('falls back on the status for unknown codes and bodies', () => {
    expect(
      describeApiError(new SessionApiError(503, { error: 'NEW_CODE' })),
    ).toMatchObject({ code: 'NEW_CODE', retryable: true });
    expect(describeApiError(new SessionApiError(400, 'bad'))).toMatchObject({
      code: 'HTTP_400',
      retryable: false,
      hint: 'bad',
    });
  });

  test.each([
    [
      'INVALID_REQUEST_PARAMETER',
      { message: 'm', data: { price: 'must be omitted', size: ['bad'] } },
      /Reason: price: must be omitted; size: \["bad"\]$/,
    ],
    ['INVALID_REQUEST_PARAMETER', { message: 'no body' }, /Reason: no body$/],
    ['INVALID_REQUEST_PARAMETER', {}, /names the field\.$/],
    [
      'INVALID_GRANT',
      { message: 'invalid builder: maxFeeRate over the cap' },
      /limit\. Reason: invalid builder: maxFeeRate over the cap$/,
    ],
  ])('%s carries the reason', (code, body, hint) => {
    expect(
      describeApiError(new SessionApiError(400, { error: code, ...body })).hint,
    ).toMatch(hint);
  });

  test('describes the order checks the SDK makes itself', () => {
    expect(
      describeApiError(
        new BuilderAppError('INVALID_ORDER', 'size must be a decimal'),
      ),
    ).toEqual({
      code: 'INVALID_ORDER',
      status: undefined,
      retryable: false,
      hint: 'size must be a decimal',
    });
    expect(
      describeApiError(
        new BuilderAppError('BUILDER_FEE_RATE_OVER_APPROVAL', 'x'),
      ),
    ).toMatchObject({
      code: 'BUILDER_FEE_RATE_OVER_APPROVAL',
      status: undefined,
      hint: expect.stringMatching(/above the rate the user approved/),
    });
  });

  test('describes SDK errors', () => {
    expect(describeApiError(new WalletRejectedError({}))).toMatchObject({
      code: 'WALLET_REJECTED',
      retryable: true,
    });
    expect(
      describeApiError(new SessionGrantError('INVALID_FIELD', 'x')),
    ).toMatchObject({ code: 'INVALID_FIELD', retryable: false });
    expect(describeApiError(new TypeError('fetch failed'))).toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
    });
    expect(
      describeApiError(new TypeError('x is not a function')),
    ).toMatchObject({ code: 'UNKNOWN', retryable: false });
    expect(describeApiError(new Error('boom'))).toMatchObject({
      code: 'UNKNOWN',
      hint: 'boom',
    });
  });
});

test('isApiErrorCode matches on the code, and the error keeps field data', () => {
  const error = new SessionApiError(400, {
    error: 'INVALID_REQUEST_PARAMETER',
    message: 'bad',
    data: { builder_fee_rate: 'over the market cap' },
  });
  expect(isApiErrorCode(error, 'INVALID_REQUEST_PARAMETER')).toBe(true);
  expect(isApiErrorCode(error, 'RFQ_NOT_ENABLED')).toBe(false);
  expect(isApiErrorCode(new Error('x'), 'INVALID_REQUEST_PARAMETER')).toBe(
    false,
  );
  const own = new BuilderAppError('BUILDER_FEE_RATE_OVER_APPROVAL', 'x');
  expect(isApiErrorCode(own, 'BUILDER_FEE_RATE_OVER_APPROVAL')).toBe(true);
  expect(isApiErrorCode(own, 'INVALID_ORDER')).toBe(false);
  expect(error.data).toEqual({ builder_fee_rate: 'over the market cap' });
});

test('the hint adds a reason only where it names what is wrong', () => {
  expect(
    describeApiError(
      new SessionApiError(403, { error: 'RFQ_NOT_ENABLED', message: 'm' }),
    ).hint,
  ).not.toMatch(/Reason/);
  expect(
    describeApiError(new BuilderAppError('STARK_OWNED_ACCOUNT', 'x')).hint,
  ).not.toMatch(/Reason/);
  // The server's own fee refusal names the approved rate.
  expect(
    describeApiError(
      new SessionApiError(400, {
        error: 'BUILDER_FEE_RATE_OVER_APPROVAL',
        message: 'builder fee rate 0.002 above approved 0.001',
      }),
    ).hint,
  ).toMatch(/Reason: builder fee rate 0.002 above approved 0.001$/);
  // An unparseable request names the field in its message.
  expect(
    describeApiError(
      new SessionApiError(400, {
        error: 'INVALID_REQUEST_PARAMETER',
        message: 'price must be a string',
        data: { param: 'price', expected: 'string', got: 'number' },
      }),
    ).hint,
  ).toMatch(/Reason: price must be a string$/);
});

test('isApiErrorCode matches every code describeApiError reports', () => {
  const errors = [
    new WalletRejectedError({}),
    new SessionGrantError('GRANT_EXPIRED', 'x'),
    new SessionGrantError('ACCOUNT_NOT_IN_GRANT', 'x'),
    new BuilderAppError('INVALID_ORDER', 'x'),
    new SessionApiError(403, { error: 'RFQ_NOT_ENABLED', message: 'x' }),
    new SessionApiError(502, 'Bad Gateway'),
    new TypeError('Failed to fetch'),
    new Error('x'),
  ];
  for (const error of errors) {
    const { code } = describeApiError(error);
    expect(isApiErrorCode(error, code)).toBe(true);
    expect(isApiErrorCode(error, 'NOT_A_CODE')).toBe(false);
  }
  expect(isApiErrorCode(new WalletRejectedError({}), 'INVALID_ORDER')).toBe(
    false,
  );
});

test('isApiErrorCode narrows to the classes that raise the code', () => {
  const read = (error: unknown): unknown[] => {
    const seen: unknown[] = [];
    if (isApiErrorCode(error, 'INVALID_REQUEST_PARAMETER')) {
      seen.push(error.data, error.status);
    }
    if (isApiErrorCode(error, 'WALLET_REJECTED')) seen.push(error.walletError);
    if (isApiErrorCode(error, 'HTTP_502')) seen.push(error.status);
    if (isApiErrorCode(error, 'INVALID_ORDER')) {
      // @ts-expect-error: only the SDK raises INVALID_ORDER.
      seen.push(error.data);
    }
    if (isApiErrorCode(error, 'BUILDER_FEE_RATE_OVER_APPROVAL')) {
      // @ts-expect-error: the SDK raises it too, without data.
      seen.push(error.data);
    }
    return seen;
  };
  const error = new SessionApiError(400, {
    error: 'INVALID_REQUEST_PARAMETER',
    message: 'bad',
    data: { size: 'not a decimal' },
  });
  expect(read(error)).toEqual([{ size: 'not a decimal' }, 400]);
  expect(read(new SessionApiError(502, 'Bad Gateway'))).toEqual([502]);

  // A false answer leaves the class: it may carry another code.
  const codeOf = (e: BuilderAppError): string =>
    isApiErrorCode(e, 'INVALID_ORDER') ? 'invalid' : e.code;
  expect(codeOf(new BuilderAppError('STARK_OWNED_ACCOUNT', 'x'))).toBe(
    'STARK_OWNED_ACCOUNT',
  );
  const status = (e: SessionApiError): number =>
    isApiErrorCode(e, 'RFQ_NOT_ENABLED') ? 0 : e.status;
  expect(status(new SessionApiError(400, 'bad'))).toBe(400);

  // A false answer keeps a narrowed class too.
  const m = (e: TypeError): string =>
    isApiErrorCode(e, 'NETWORK_ERROR') ? '' : e.message;
  expect(m(new TypeError('boom'))).toBe('boom');
  const s = (e: SessionApiError): number =>
    isApiErrorCode(e, 'HTTP_502') ? 0 : e.status;
  expect(s(new SessionApiError(400, 'bad'))).toBe(400);

  // A code that says nothing about the class drops no type when false.
  const message = (e: unknown, code: string): string => {
    if (isApiErrorCode(e, 'NETWORK_ERROR')) return `retry ${e.message}`;
    if (isApiErrorCode(e, 'UNKNOWN')) return 'unknown';
    if (isApiErrorCode(e, code)) return 'code';
    return e instanceof Error ? e.message : '';
  };
  expect(message(new TypeError('Failed to fetch'), 'X')).toBe(
    'retry Failed to fetch',
  );
  expect(message(new SessionApiError(400, 'bad'), 'X')).toBe('bad');
  const either = (e: BuilderAppError): string =>
    isApiErrorCode(e, 'INVALID_ORDER' as 'INVALID_ORDER' | 'UNKNOWN')
      ? 'x'
      : e.code;
  expect(either(new BuilderAppError('STARK_OWNED_ACCOUNT', 'x'))).toBe(
    'STARK_OWNED_ACCOUNT',
  );
});
