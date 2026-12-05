import { describeApiError } from '../src/api-errors';
import { RfqClient } from '../src/rfq';
import {
  SessionApiError,
  type HttpRequest,
  type HttpResponse,
} from '../src/session-transport';

const ENABLED = {
  account: '0xa1',
  subkey_public_key: '0x5b',
  status: 'ENABLED',
};

function setup(
  respond: (req: HttpRequest) => HttpResponse = () => ({
    status: 200,
    body: ENABLED,
  }),
): {
  client: RfqClient;
  transport: jest.Mock<Promise<HttpResponse>, [HttpRequest]>;
} {
  const transport = jest.fn(async (req: HttpRequest) => respond(req));
  return {
    client: new RfqClient({ environment: 'testnet', transport }),
    transport,
  };
}

describe('RfqClient.enable', () => {
  test('posts with the owner token and no body', async () => {
    const { client, transport } = setup();
    expect(await client.enable('jwt-1')).toEqual(ENABLED);
    expect(transport.mock.calls[0]?.[0]).toEqual({
      method: 'POST',
      url: 'https://api.testnet.paradex.trade/v1/account/paradigm/enable',
      headers: { Authorization: 'Bearer jwt-1' },
    });
  });

  test('a second call returns the same state', async () => {
    const { client, transport } = setup();
    const first = await client.enable('jwt-1');
    expect(await client.enable('jwt-1')).toEqual(first);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  test('omits an empty subkey public key', async () => {
    const { client } = setup(() => ({
      status: 200,
      body: { account: '0xa1', subkey_public_key: '', status: 'ENABLED' },
    }));
    expect(await client.enable('jwt-1')).toEqual({
      account: '0xa1',
      status: 'ENABLED',
    });
  });

  test('refuses an empty token before any request', async () => {
    const { client, transport } = setup();
    await expect(client.enable('')).rejects.toThrow(/owner's JWT/);
    expect(transport).not.toHaveBeenCalled();
  });

  test('turns a response with no enabled account into INVALID_RESPONSE', async () => {
    const { client } = setup(() => ({
      status: 200,
      body: { account: '0xa1', status: 'PENDING' },
    }));
    await expect(client.enable('jwt-1')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  test.each([null, { status: 'ENABLED' }, { account: 7, status: 'ENABLED' }])(
    'turns a 200 with %p into INVALID_RESPONSE',
    async (body) => {
      const { client } = setup(() => ({ status: 200, body }));
      await expect(client.enable('jwt-1')).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    },
  );

  test.each([
    [400, 'TOKEN_LIMIT_REACHED', /too many subkeys/],
    [409, 'SUBKEY_REVOKED', /support/],
    [403, 'UNAUTHORIZED_ERROR', /owner's own login/],
    [403, 'INVALID_TOKEN_SCOPE', /session cannot/],
  ])('surfaces %d %s with a hint', async (status, code, hint) => {
    const { client } = setup(() => ({
      status,
      body: { error: code, message: 'refused' },
    }));
    const error: unknown = await client
      .enable('jwt-1')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionApiError);
    const description = describeApiError(error);
    expect(description).toMatchObject({ code, status, retryable: false });
    expect(description.hint).toMatch(hint);
  });

  test('a slow enable that ends as 503 is retryable', async () => {
    const { client } = setup(() => ({
      status: 503,
      body: { error: 'SERVICE_UNAVAILABLE', message: 'timeout' },
    }));
    const error: unknown = await client
      .enable('jwt-1')
      .catch((e: unknown) => e);
    expect(describeApiError(error)).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
    });
  });

  test("passes Paradigm's reason through on REQUEST_NOT_ALLOWED", async () => {
    const { client } = setup(() => ({
      status: 400,
      body: {
        error: 'REQUEST_NOT_ALLOWED',
        message: 'jurisdiction not supported',
      },
    }));
    const error: unknown = await client
      .enable('jwt-1')
      .catch((e: unknown) => e);
    expect(describeApiError(error).hint).toMatch(/jurisdiction not supported/);
  });
});
