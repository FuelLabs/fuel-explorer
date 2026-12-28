import { createSchema, createYoga } from 'graphql-yoga';
import { RateLimiter, useRateLimit, visitorKey } from './rateLimit';

function limiter(perMinute = 60, logAbove = 30) {
  let now = 0;
  return {
    limit: new RateLimiter({ perMinute, logAbove, now: () => now }),
    pass: (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

describe('RateLimiter', () => {
  it('allows a full minute at once, then refills steadily', () => {
    const { limit, pass } = limiter();
    expect(limit.take('a', 60)).toBe(0);
    expect(limit.take('a', 20)).toBe(20);
    pass(19);
    expect(limit.take('a', 20)).toBe(1);
    pass(1);
    expect(limit.take('a', 20)).toBe(0);
  });

  it('counts each visitor separately', () => {
    const { limit } = limiter();
    limit.take('a', 60);
    expect(limit.take('a', 1)).toBeGreaterThan(0);
    expect(limit.take('b', 1)).toBe(0);
  });

  it('never saves up more than a minute', () => {
    const { limit, pass } = limiter();
    limit.take('a', 1);
    pass(3600);
    limit.take('a', 60);
    expect(limit.take('a', 1)).toBeGreaterThan(0);
  });

  it('logs only heavy visitors and starts each minute afresh', () => {
    const { limit } = limiter();
    limit.take('light', 30);
    limit.take('heavy', 60);
    limit.take('heavy', 20);
    const log = jest.fn();
    limit.report(log);
    limit.report(log);
    expect(log.mock.calls).toEqual([
      ['rate limit: heavy asked for 80 fields in a minute, 20 refused'],
    ]);
  });
});

describe('visitorKey', () => {
  const key = (headers: Record<string, string>) =>
    visitorKey(new Headers(headers));

  it('trusts only the header the edge sets', () => {
    expect(key({ 'x-real-ip': '1.2.3.4' })).toBe('1.2.3.4');
    expect(
      key({ 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4' }),
    ).toBeNull();
  });

  it('treats an IPv6 /64 as one visitor', () => {
    const same = ['2001:db8:0:1::1', '2001:0db8:0000:0001:aaaa:b:c:d'];
    expect(same.map((ip) => key({ 'x-real-ip': ip }))).toEqual([
      '2001:db8:0:1::/64',
      '2001:db8:0:1::/64',
    ]);
    expect(key({ 'x-real-ip': '2001:db8::1' })).toBe('2001:db8:0:0::/64');
  });
});

describe('useRateLimit', () => {
  function app() {
    const { limit } = limiter(20);
    const lookups = jest.fn(() => 'x');
    const yoga = createYoga({
      schema: createSchema({
        typeDefs: 'type Query { tx: String }',
        resolvers: { Query: { tx: lookups } },
      }),
      batching: true,
      plugins: [useRateLimit(limit)],
    });
    const send = (body: unknown, ip?: string) =>
      yoga.fetch('http://x/graphql', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(ip ? { 'x-real-ip': ip } : {}),
        },
        body: JSON.stringify(body),
      });
    return { send, lookups };
  }
  const fields = (n: number) => ({
    query: `{ ${Array.from({ length: n }, (_, i) => `a${i}: tx`).join(' ')} }`,
  });

  it('charges every aliased field and answers 429 with a wait', async () => {
    const { send, lookups } = app();
    expect((await send(fields(20), '1.1.1.1')).status).toBe(200);
    const refused = await send(fields(10), '1.1.1.1');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await refused.json()).errors[0].message).toContain(
      'Too many requests',
    );
    expect(lookups).toHaveBeenCalledTimes(20);
    expect((await send(fields(10), '2.2.2.2')).status).toBe(200);
  });

  it('charges each operation of a batch', async () => {
    const { send, lookups } = app();
    await send([fields(15), fields(15)], '1.1.1.1');
    expect(lookups).toHaveBeenCalledTimes(15);
  });

  it('limits nobody when the edge sends no address', async () => {
    const { send } = app();
    for (let i = 0; i < 3; i++)
      expect((await send(fields(20))).status).toBe(200);
  });
});
