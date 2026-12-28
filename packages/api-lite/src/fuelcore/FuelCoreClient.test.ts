import { FuelCoreClient, NodeUnavailable } from './FuelCoreClient';

const fakeBlock = { __typename: 'Block', height: '42', id: '0xabc' };

function fakeFetch(handler: (body: any) => any) {
  return (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    return { ok: true, json: async () => ({ data: handler(body) }) };
  }) as unknown as typeof fetch;
}

describe('FuelCoreClient', () => {
  it('latestHeight', async () => {
    const c = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({ blocks: { nodes: [{ header: { height: '123' } }] } })),
    );
    expect(await c.latestHeight()).toBe(123);
  });
  it('heightForTx success and failure statuses', async () => {
    const c = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({
        transaction: {
          status: { __typename: 'FailureStatus', block: { height: '77' } },
        },
      })),
    );
    // Malformed ids are never grouped, so this is the single-lookup path.
    expect(await c.heightForTx('0xab')).toBe(77);
    const none = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({ transaction: null })),
    );
    expect(await none.heightForTx('0xab')).toBeNull();
  });
  it('heightForBlock', async () => {
    const c = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({ block: { height: '5' } })),
    );
    expect(await c.heightForBlock('0xab')).toBe(5);
  });
  it('contractExists', async () => {
    const known = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({ contract: { id: '0xab' } })),
    );
    expect(await known.contractExists('0xab')).toBe(true);
    const unknown = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({ contract: null })),
    );
    expect(await unknown.contractExists('0xab')).toBe(false);
  });

  describe('assetDetails', () => {
    it('returns contractId/subId/totalSupply for a known asset', async () => {
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch(() => ({
          assetDetails: {
            contractId: '0xaa',
            subId: '0xbb',
            totalSupply: '100',
          },
        })),
      );
      expect(await c.assetDetails('0xasset')).toEqual({
        contractId: '0xaa',
        subId: '0xbb',
        totalSupply: '100',
      });
    });

    it('returns null for an asset fuel-core has no mint record for (e.g. the base asset)', async () => {
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch(() => ({ assetDetails: null })),
      );
      expect(await c.assetDetails('0xbase')).toBeNull();
    });

    it('returns null instead of throwing on a fuel-core error', async () => {
      const f = (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch;
      const c = new FuelCoreClient('http://x', f);
      await expect(c.assetDetails('0xasset')).resolves.toBeNull();
    });

    it('caches both hits and misses within the ttl, without a second fetch', async () => {
      let calls = 0;
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch(() => {
          calls += 1;
          return {
            assetDetails: {
              contractId: '0xaa',
              subId: '0xbb',
              totalSupply: '1',
            },
          };
        }),
        60_000,
      );
      await c.assetDetails('0xasset');
      await c.assetDetails('0xasset');
      expect(calls).toBe(1);
    });

    it('refetches once the ttl has elapsed', async () => {
      let calls = 0;
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch(() => {
          calls += 1;
          return {
            assetDetails: {
              contractId: '0xaa',
              subId: '0xbb',
              totalSupply: '1',
            },
          };
        }),
        0,
      );
      await c.assetDetails('0xasset');
      await c.assetDetails('0xasset');
      expect(calls).toBe(2);
    });

    it('caches per assetId, not globally', async () => {
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch((body) => ({
          assetDetails:
            body.variables.id === '0x1'
              ? { contractId: '0xaa', subId: '0xbb', totalSupply: '1' }
              : null,
        })),
      );
      expect(await c.assetDetails('0x1')).not.toBeNull();
      expect(await c.assetDetails('0x2')).toBeNull();
    });

    it('does not cache a transient fetch failure: the next call retries fuel-core', async () => {
      let fail = true;
      let calls = 0;
      const c = new FuelCoreClient('http://x', (async (
        _url: string,
        init: any,
      ) => {
        calls += 1;
        if (fail) throw new Error('network down');
        const body = JSON.parse(init.body);
        void body;
        return {
          ok: true,
          json: async () => ({
            data: {
              assetDetails: {
                contractId: '0xaa',
                subId: '0xbb',
                totalSupply: '1',
              },
            },
          }),
        };
      }) as unknown as typeof fetch);
      expect(await c.assetDetails('0xasset')).toBeNull();
      fail = false;
      expect(await c.assetDetails('0xasset')).toEqual({
        contractId: '0xaa',
        subId: '0xbb',
        totalSupply: '1',
      });
      expect(calls).toBe(2);
    });

    it('caches a real null answer from fuel-core (not just a thrown error)', async () => {
      let calls = 0;
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch(() => {
          calls += 1;
          return { assetDetails: null };
        }),
      );
      expect(await c.assetDetails('0xbase')).toBeNull();
      expect(await c.assetDetails('0xbase')).toBeNull();
      expect(calls).toBe(1);
    });

    it('bounds the cache: the oldest entry is evicted once more than 1000 distinct assetIds are seen', async () => {
      let calls = 0;
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch((body) => {
          calls += 1;
          return {
            assetDetails: {
              contractId: '0xaa',
              subId: body.variables.id,
              totalSupply: '1',
            },
          };
        }),
      );
      for (let i = 0; i < 1000; i++) await c.assetDetails(`0x${i}`);
      expect(calls).toBe(1000);
      // id 0 is the oldest entry; one more distinct id pushes the cache over
      // its bound and evicts it.
      await c.assetDetails('0x1000');
      expect(calls).toBe(1001);
      await c.assetDetails('0x0');
      expect(calls).toBe(1002);
      // id 999 was recently used (well within the last 1000 lookups), so it
      // must still be cached.
      await c.assetDetails('0x999');
      expect(calls).toBe(1002);
    });
  });

  it('chainParams maps consensus parameters', async () => {
    const c = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({
        chain: {
          consensusParameters: {
            chainId: '9889',
            baseAssetId: '0x00',
            feeParams: { gasPriceFactor: '92', gasPerByte: '63' },
            txParams: { maxGasPerTx: '30000000' },
            gasCosts: { ecr1: '3000' },
          },
        },
      })),
    );
    const p = await c.chainParams();
    expect(p.chainId).toBe(9889);
    expect(p.fee.gasPriceFactor).toBe('92');
    expect(p.fee.gasCosts).toEqual({ ecr1: '3000' });
  });
  it('txsByOwner maps edges (with per-item cursor) and drops items without height', async () => {
    const c = new FuelCoreClient(
      'http://x',
      fakeFetch(() => ({
        transactionsByOwner: {
          pageInfo: {
            startCursor: 'c1',
            endCursor: 'c2',
            hasNextPage: true,
            hasPreviousPage: false,
          },
          edges: [
            {
              cursor: 'c1',
              node: {
                id: '0x01',
                status: {
                  __typename: 'SuccessStatus',
                  block: { height: '10' },
                },
              },
            },
            {
              cursor: 'c2',
              node: { id: '0x02', status: { __typename: 'SubmittedStatus' } },
            },
          ],
        },
      })),
    );
    expect(await c.txsByOwner('0xaa', { first: 10 })).toEqual({
      items: [{ id: '0x01', height: 10, cursor: 'c1' }],
      hasNextPage: true,
      hasPreviousPage: false,
    });
  });
  it('txsByOwner sends first/after for forward paging and last/before for backward paging', async () => {
    let seen: any;
    const c = new FuelCoreClient(
      'http://x',
      fakeFetch((body) => {
        seen = body.variables;
        return {
          transactionsByOwner: {
            pageInfo: {
              startCursor: null,
              endCursor: null,
              hasNextPage: false,
              hasPreviousPage: false,
            },
            edges: [],
          },
        };
      }),
    );
    await c.txsByOwner('0xaa', { first: 5, after: 'x' });
    expect(seen).toEqual({ owner: '0xaa', first: 5, after: 'x' });
    await c.txsByOwner('0xaa', { first: 5 });
    expect(seen).toEqual({ owner: '0xaa', first: 5 });
    await c.txsByOwner('0xaa', { last: 5, before: 'y' });
    expect(seen).toEqual({ owner: '0xaa', last: 5, before: 'y' });
  });
  it('throws on GraphQL errors', async () => {
    const f = (async () => ({
      ok: true,
      json: async () => ({ errors: [{ message: 'boom' }] }),
    })) as unknown as typeof fetch;
    await expect(
      new FuelCoreClient('http://x', f).latestHeight(),
    ).rejects.toThrow(/boom/);
  });

  it('names the HTTP status when a proxy answers with an HTML page', async () => {
    const f = (async () =>
      new Response('<!doctype html>', {
        status: 429,
      })) as unknown as typeof fetch;
    await expect(
      new FuelCoreClient('http://x', f).latestHeight(),
    ).rejects.toThrow('fuel-core: HTTP 429, body is not JSON');
  });

  it('sends every request with a 15s AbortSignal timeout, so a hung fuel-core cannot deadlock the caller', async () => {
    let seenSignal: AbortSignal | undefined;
    const f = (async (_url: string, init: any) => {
      seenSignal = init.signal;
      return {
        ok: true,
        json: async () => ({ data: { blocks: { nodes: [] } } }),
      };
    }) as unknown as typeof fetch;
    await new FuelCoreClient('http://x', f).latestHeight();
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
  });

  describe('grouped transaction lookups', () => {
    const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
    const refused = () => new Response('<!doctype html>', { status: 429 });
    type Body = { query: string; variables: Record<string, string> };

    // Answers each id with its own number as the height.
    function node(
      override: (body: Body, call: number) => Response | undefined = () =>
        undefined,
    ) {
      const bodies: Body[] = [];
      const impl = (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as Body;
        bodies.push(body);
        const custom = override(body, bodies.length);
        if (custom) return custom;
        const data = Object.fromEntries(
          Object.entries(body.variables).map(([k, hash]) => [
            k.replace('i', 't'),
            { status: { block: { height: String(Number(hash)) } } },
          ]),
        );
        return new Response(JSON.stringify({ data }));
      }) as unknown as typeof fetch;
      return {
        bodies,
        client: new FuelCoreClient('http://x', impl, 60_000, 1),
      };
    }

    it('sends lookups made together as one request, asking once per id', async () => {
      const { bodies, client } = node();
      const ids = [...Array.from({ length: 20 }, (_, i) => id(i + 1)), id(1)];
      const heights = await Promise.all(ids.map((h) => client.heightForTx(h)));
      expect(heights).toEqual(ids.map(Number));
      expect(bodies).toHaveLength(1);
      expect(Object.keys(bodies[0].variables)).toHaveLength(20);
    });

    it('splits a large group into requests of 40', async () => {
      const { bodies, client } = node();
      await Promise.all(
        Array.from({ length: 41 }, (_, i) => client.heightForTx(id(i + 1))),
      );
      expect(bodies.map((b) => Object.keys(b.variables).length)).toEqual([
        40, 1,
      ]);
    });

    it('keeps a malformed id from failing the others', async () => {
      const { client } = node((body) =>
        body.variables.id
          ? new Response(JSON.stringify({ errors: [{ message: 'bad id' }] }))
          : undefined,
      );
      const [good, bad] = await Promise.allSettled([
        client.heightForTx(id(7)),
        client.heightForTx('0xnope'),
      ]);
      expect(good).toMatchObject({ value: 7 });
      expect(bad).toMatchObject({ status: 'rejected' });
    });

    it('fails only the id the node reports an error for', async () => {
      const { client } = node(
        () =>
          new Response(
            JSON.stringify({
              data: { t0: { status: { block: { height: '7' } } }, t1: null },
              errors: [{ message: 'boom', path: ['t1'] }],
            }),
          ),
      );
      const [good, bad] = await Promise.allSettled([
        client.heightForTx(id(7)),
        client.heightForTx(id(8)),
      ]);
      expect(good).toMatchObject({ value: 7 });
      expect(bad).toMatchObject({ reason: new Error('fuel-core: boom') });
    });

    it('retries a refused group once', async () => {
      const { bodies, client } = node((_, call) =>
        call === 1 ? refused() : undefined,
      );
      expect(await client.heightForTx(id(7))).toBe(7);
      expect(bodies).toHaveLength(2);
    });

    it('gives up after the second refusal', async () => {
      const { bodies, client } = node(refused);
      await expect(client.heightForTx(id(7))).rejects.toBeInstanceOf(
        NodeUnavailable,
      );
      expect(bodies).toHaveLength(2);
    });
  });

  describe('blockJson', () => {
    it('runs the BlockItems fragment with the requested height and returns data.block', async () => {
      let seenQuery = '';
      let seenVariables: any;
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch((body) => {
          seenQuery = body.query;
          seenVariables = body.variables;
          return { block: fakeBlock };
        }),
      );
      const result = await c.blockJson(42);
      expect(result).toEqual(fakeBlock);
      expect(seenQuery).toContain('fragment BlockItems on Block');
      expect(seenQuery).toContain(
        'query($h: U32!) { block(height: $h) { ...BlockItems } }',
      );
      expect(seenVariables).toEqual({ h: '42' });
    });

    it('returns null when fuel-core has no block at that height', async () => {
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch(() => ({ block: null })),
      );
      expect(await c.blockJson(999999)).toBeNull();
    });
  });

  describe('blockSignatures', () => {
    it('stops asking for a while after the node refuses a lookup', async () => {
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const f = jest.fn(
          async () => new Response('<!doctype html>', { status: 429 }),
        );
        const c = new FuelCoreClient('http://x', f as unknown as typeof fetch);
        await c.blockSignatures([1]);
        await c.blockSignatures([2]);
        expect(f).toHaveBeenCalledTimes(1);
      } finally {
        errors.mockRestore();
      }
    });

    it('builds one aliased query per height with id, mapping signature to null when consensus is non-PoA, and dropping heights fuel-core has no block for', async () => {
      let seenQuery = '';
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch((body) => {
          seenQuery = body.query;
          return {
            b0: {
              id: '0xb0',
              consensus: { __typename: 'PoAConsensus', signature: '0xaa' },
            },
            b1: { id: '0xb1', consensus: { __typename: 'Genesis' } },
            b2: null,
          };
        }),
      );
      const result = await c.blockSignatures([10, 11, 12]);
      expect(seenQuery).toContain(
        'b0: block(height: "10") { id consensus { __typename ... on PoAConsensus { signature } } }',
      );
      expect(seenQuery).toContain('b1: block(height: "11")');
      expect(seenQuery).toContain('b2: block(height: "12")');
      expect(result).toEqual(
        new Map([
          [10, { id: '0xb0', signature: '0xaa' }],
          [11, { id: '0xb1', signature: null }],
        ]),
      );
    });

    it('chunks at 20 heights per request', async () => {
      const calls: number[][] = [];
      const c = new FuelCoreClient(
        'http://x',
        fakeFetch((body) => {
          const heights = [
            ...(body.query as string).matchAll(/height: "(\d+)"/g),
          ].map((m) => Number(m[1]));
          calls.push(heights);
          const out: Record<string, unknown> = {};
          heights.forEach((h, i) => {
            out[`b${i}`] = {
              id: `0xid${h}`,
              consensus: { __typename: 'PoAConsensus', signature: `0x${h}` },
            };
          });
          return out;
        }),
      );
      const heights = Array.from({ length: 25 }, (_, i) => i);
      const result = await c.blockSignatures(heights);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toHaveLength(20);
      expect(calls[1]).toHaveLength(5);
      expect(result.size).toBe(25);
      expect(result.get(24)).toEqual({ id: '0xid24', signature: '0x24' });
    });

    it('returns an empty map and logs once on request failure, without throwing', async () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const f = (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch;
      const c = new FuelCoreClient('http://x', f);
      await expect(c.blockSignatures([1, 2])).resolves.toEqual(new Map());
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });
  });
});
