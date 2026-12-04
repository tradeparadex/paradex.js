import { describeApiError, isApiErrorCode } from '../src/api-errors';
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
  expect(error.data).toEqual({ builder_fee_rate: 'over the market cap' });
});
