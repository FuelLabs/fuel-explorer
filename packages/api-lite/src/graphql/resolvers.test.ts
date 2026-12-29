import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DateHelper } from '~/core/Date';
import DataCache from '~/infra/cache/DataCache';
import { FuelCoreClient } from '../fuelcore/FuelCoreClient';
import { HotKeys } from '../hot/HotKeys';
import { Index, txCursor } from '../index/Index';
import { Indexer } from '../index/Indexer';
import { TipTracker } from '../index/TipTracker';
import { createApp } from '../server';
import { BlockStore } from '../store/BlockStore';
import { fuelCoreCursor } from './resolvers/transactions';

const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const TIP = 120;
// Blocks are one minute apart and end at the current time, so the whole
// range (TIP * 60s) falls inside the statistics resolver's rolling 24h window.
const T0 = BigInt(Math.floor(Date.now() / 1000) - TIP * 60) + (1n << 62n) + 10n;
const ACCOUNT = hex(777);

function fakeBlock(h: number) {
  const mk = (i: number, kind: 'script' | 'mint') => ({
    __typename: 'Transaction',
    id: hex(h * 10 + i),
    rawPayload: '0x00',
    isScript: kind === 'script',
    isCreate: false,
    isMint: kind === 'mint',
    isUpgrade: false,
    isUpload: false,
    inputs:
      kind === 'script'
        ? [
            {
              __typename: 'InputCoin',
              owner: ACCOUNT,
              amount: '5',
              assetId: hex(0),
              utxoId: `${hex(1)}0000`,
              txPointer: '000000000000',
              witnessIndex: '0',
              predicateGasUsed: '0',
              predicate: '0x',
              predicateData: '0x',
            },
          ]
        : [],
    outputs: [],
    witnesses: [],
    policies: null,
    inputAssetIds: [],
    inputContracts: [],
    mintAmount: kind === 'mint' ? '9' : null,
    mintAssetId: kind === 'mint' ? hex(0) : null,
    mintGasPrice: kind === 'mint' ? '1' : null,

    status: {
      __typename: 'SuccessStatus',
      time: (T0 + BigInt(h) * 60n).toString(),
      transactionId: hex(h * 10 + i),
      // Large enough (in base units, 9 decimals) that its USD conversion at
      // the fake $2000 price clears the 1-cent threshold, so convertToUsd's
      // significant-digit fallback for sub-cent amounts never kicks in.
      totalFee: '1000000',
      totalGas: '4',
      receipts: [],
      programState: null,
      block: {
        id: hex(1000 + h),
        height: String(h),
        header: {
          id: hex(1000 + h),
          height: String(h),
          time: (T0 + BigInt(h) * 60n).toString(),
          daHeight: '1',
          applicationHash: hex(0),
          messageReceiptCount: '0',
        },
      },
    },
  });
  return {
    __typename: 'Block',
    id: hex(1000 + h),
    height: String(h),
    version: 'V2',
    consensus: { __typename: 'PoAConsensus', signature: null },
    header: {
      __typename: 'Header',
      id: hex(1000 + h),
      height: String(h),
      time: (T0 + BigInt(h) * 60n).toString(),
      daHeight: '1',
      transactionsCount: '2',
      messageReceiptCount: '0',
      applicationHash: hex(0),
      prevRoot: hex(0),
      transactionsRoot: hex(0),
      messageOutboxRoot: hex(0),
      eventInboxRoot: hex(0),
      consensusParametersVersion: '1',
      stateTransitionBytecodeVersion: '1',
      version: 'V2',
    },
    transactions: [mk(0, 'script'), mk(1, 'mint')],
  } as any;
}

// Oldest-first, the order fuel-core keeps them in. Heights/ids are real (script
// tx, index 0) transactions produced by fakeBlock, so rendering via the block
// store succeeds regardless of which account actually "owns" them.
const FC_ITEMS = [90, 91, 92, 93].map((h) => ({
  cursor: fuelCoreCursor(h, 0),
  id: hex(h * 10),
  height: h,
}));

// Mirrors fuel-core's transactionsByOwner as measured on mainnet: `first`
// walks oldest-first from after `after`, `last` walks newest-first from before
// `before`, and hasNextPage means more items in the direction walked.
function fcFake(owner: string) {
  return async (o: string, opts: any) => {
    if (o !== owner)
      return { items: [], hasNextPage: false, hasPreviousPage: false };
    if ('first' in opts) {
      const rest = FC_ITEMS.filter((x) => !opts.after || x.cursor > opts.after);
      return {
        items: rest.slice(0, opts.first),
        hasNextPage: rest.length > opts.first,
        hasPreviousPage: rest.length < FC_ITEMS.length,
      };
    }
    const rest = FC_ITEMS.filter(
      (x) => !opts.before || x.cursor < opts.before,
    ).reverse();
    return {
      items: rest.slice(0, opts.last),
      hasNextPage: rest.length > opts.last,
      hasPreviousPage: rest.length < FC_ITEMS.length,
    };
  };
}

async function setup(
  clientOverrides: Record<string, unknown> = {},
  priceUsd: number | null = 2000,
) {
  const index = new Index(':memory:');
  const store = new BlockStore({
    source: {
      fetchRaw: async (h) => {
        if (h > TIP || h < 0)
          throw new (await import('../s3/S3BlockSource')).BlockNotFound(h);
        return new Uint8Array([h]);
      },
    },
    decode: (bytes) => fakeBlock(bytes[0]),
    dataDir: mkdtempSync(join(tmpdir(), 'api-')),
    memoryBytes: 50_000_000,
    diskBytes: 1e9,
    concurrency: 4,
  });
  const indexer = new Indexer({
    index,
    store,
    retentionDays: 1,
    maxBytes: 1e12,
    batch: 10,
  });
  store.opts.onDecoded = (b) => indexer.writeOnly(b);
  const client = {
    latestHeight: async () => TIP,
    heightForTx: async () => null,
    heightForBlock: async () => null,
    contractExists: async () => false,
    assetDetails: async () => null,
    query: async () => ({}),
    rawChain: async () => ({ consensusParameters: { chainId: '9889' } }),
    txsByOwner: async () => ({
      items: [],
      hasNextPage: false,
      hasPreviousPage: false,
    }),
    // fuel-core agrees with the index about every account's history.
    txIdsByOwner: async (owner: string, last: number) => {
      const refs = index.txsForAccount(owner, { limit: last + 1 });
      return {
        ids: refs.slice(0, last).map((r) => hex(r.height * 10 + r.txIndex)),
        headHeight: refs[0]?.height ?? 0,
        hasNextPage: refs.length > last,
      };
    },
    blockSignatures: async (heights: number[]) =>
      new Map(
        heights.map((h) => [
          h,
          { id: hex(1000 + h), signature: `0x${'ab'.repeat(64)}` },
        ]),
      ),
    ...clientOverrides,
  } as any;
  const tip = new TipTracker({
    client,
    store,
    pollMs: 1e9,
    onBlock: (b) => indexer.indexBlock(b),
  });
  await tip.tick();
  while (await indexer.backfillStep()) {}
  const price = { usd: async () => priceUsd } as any;
  const hot = new HotKeys(':memory:');
  const { yoga } = createApp({
    store,
    index,
    tip,
    client,
    chain: { chainId: 9889, baseAssetId: hex(0) },
    price,
    hot,
  });
  const gql = async (query: string, variables: object = {}) => {
    const res = await yoga.fetch('http://x/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    return json.data;
  };
  return { gql, index, hot, store };
}

describe('resolvers', () => {
  it('block by height and by hash', async () => {
    const { gql } = await setup();
    const d = await gql(
      '{ block(height: "100") { id height producer time { rawUnix } header { transactionsCount } transactions { id title } } }',
    );
    expect(d.block.id).toBe(hex(1100));
    expect(d.block.transactions[1].title).toBe('Mint');
    const byHash = await gql(
      'query($id: BlockId!) { block(id: $id) { height } }',
      { id: hex(1100) },
    );
    expect(byHash.block.height).toBe('100');
    const missing = await gql('{ block(height: "999") { id } }');
    expect(missing.block).toBeNull();
  });

  it('answers heights past the tip, negative or fractional with null before loading anything', async () => {
    const { gql, store } = await setup();
    const get = jest.spyOn(store, 'get');
    for (const height of ['121', '1000000', '-1', '1.5', '1e30']) {
      const d = await gql(`{ block(height: "${height}") { id } }`);
      expect(d.block).toBeNull();
    }
    const txs = await gql(
      '{ transactionsByBlockId(blockId: "121", first: 5) { nodes { id } } }',
    );
    expect(txs.transactionsByBlockId.nodes).toEqual([]);
    expect(get).not.toHaveBeenCalled();
    const atTip = await gql('{ block(height: "120") { height } }');
    expect(atTip.block.height).toBe('120');
  });

  it('blocks pagination newest first', async () => {
    const { gql } = await setup();
    const d = await gql(
      '{ blocks(first: 3) { edges { node { header { height } } } pageInfo { hasNextPage hasPreviousPage endCursor } } }',
    );
    expect(d.blocks.edges.map((e: any) => e.node.header.height)).toEqual([
      '120',
      '119',
      '118',
    ]);
    expect(d.blocks.pageInfo.hasNextPage).toBe(false);
    expect(d.blocks.pageInfo.hasPreviousPage).toBe(true);
    const older = await gql(
      'query($c: String) { blocks(first: 2, before: $c) { edges { node { header { height } } } } }',
      { c: d.blocks.pageInfo.endCursor },
    );
    expect(older.blocks.edges.map((e: any) => e.node.header.height)).toEqual([
      '117',
      '116',
    ]);

    const afterNearTip = await gql(
      '{ blocks(first: 3, after: "118") { edges { node { header { height } } } pageInfo { hasNextPage } } }',
    );
    expect(
      afterNearTip.blocks.edges.map((e: any) => e.node.header.height),
    ).toEqual(['120', '119']);
    expect(afterNearTip.blocks.pageInfo.hasNextPage).toBe(false);

    const afterMid = await gql(
      '{ blocks(first: 2, after: "110") { edges { node { header { height } } } pageInfo { hasNextPage } } }',
    );
    expect(afterMid.blocks.edges.map((e: any) => e.node.header.height)).toEqual(
      ['112', '111'],
    );
    expect(afterMid.blocks.pageInfo.hasNextPage).toBe(true);
  });

  it('transaction by id, exists, and byBlockId', async () => {
    const { gql } = await setup();
    const d = await gql(
      'query($id: TransactionId!) { transaction(id: $id) { id blockHeight statusType title gasCosts { fee gasUsed } groupedInputs { __typename } } }',
      { id: hex(1001) },
    );
    expect(d.transaction.blockHeight).toBe('100');
    expect(d.transaction.statusType).toBe('Success');
    expect(d.transaction.gasCosts.fee).toBe('1000000');
    const none = await gql(
      'query($id: TransactionId!) { transaction(id: $id) { id } }',
      { id: hex(5) },
    );
    expect(none.transaction).toBeNull();
    const byBlock = await gql(
      '{ transactionsByBlockId(blockId: "100", first: 10) { nodes { id } pageInfo { totalCount } } }',
    );
    expect(byBlock.transactionsByBlockId.nodes).toHaveLength(2);
    expect(byBlock.transactionsByBlockId.pageInfo.totalCount).toBe(2);
  });

  it('transaction computes mintAmountUsd like production: $0 for a non-mint tx, the real conversion for a base-asset mint, and empty only when the price is unavailable', async () => {
    const query =
      'query($id: TransactionId!) { transaction(id: $id) { mintAmountUsd } }';
    const { gql } = await setup();
    const script = await gql(query, { id: hex(1000) });
    expect(script.transaction.mintAmountUsd).toBe('$0');
    const mint = await gql(query, { id: hex(1001) });
    expect(mint.transaction.mintAmountUsd).toBe('$0.00001');

    const { gql: gqlNoPrice } = await setup({}, null);
    const mintNoPrice = await gqlNoPrice(query, { id: hex(1001) });
    expect(mintNoPrice.transaction.mintAmountUsd).toBe('');
  });

  it('transactions recent list walks down blocks', async () => {
    const { gql } = await setup();
    const d = await gql(
      '{ transactions(first: 5) { nodes { _id id title } pageInfo { endCursor hasPreviousPage } } }',
    );
    expect(d.transactions.nodes).toHaveLength(5);
    expect(d.transactions.nodes[0].id).toBe(hex(1201));
    expect(d.transactions.nodes[1].id).toBe(hex(1200));
    expect(d.transactions.nodes[2].id).toBe(hex(1191));
    const next = await gql(
      'query($c: String) { transactions(first: 2, before: $c) { nodes { id } } }',
      { c: d.transactions.pageInfo.endCursor },
    );
    expect(next.transactions.nodes[0].id).toBe(hex(1180));

    const afterMid = await gql(
      'query($c: String) { transactions(first: 2, after: $c) { nodes { id } pageInfo { hasNextPage } } }',
      { c: txCursor(118, 1) },
    );
    expect(afterMid.transactions.nodes.map((n: any) => n.id)).toEqual([
      hex(1191),
      hex(1190),
    ]);
    expect(afterMid.transactions.pageInfo.hasNextPage).toBe(true);

    const afterTip = await gql(
      'query($c: String) { transactions(first: 5, after: $c) { nodes { id } pageInfo { hasNextPage } } }',
      { c: txCursor(119, 1) },
    );
    expect(afterTip.transactions.nodes.map((n: any) => n.id)).toEqual([
      hex(1201),
      hex(1200),
    ]);
    expect(afterTip.transactions.pageInfo.hasNextPage).toBe(false);
  });

  it('transactionsByOwner from the index', async () => {
    const { gql } = await setup();
    const d = await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { nodes { id } pageInfo { totalCount hasPreviousPage } } }',
      { o: ACCOUNT },
    );
    expect(d.transactionsByOwner.nodes.map((n: any) => n.id)).toEqual([
      hex(1200),
      hex(1190),
      hex(1180),
    ]);
    expect(d.transactionsByOwner.pageInfo.hasPreviousPage).toBe(true);
    const none = await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { nodes { id } } }',
      { o: hex(1) },
    );
    expect(none.transactionsByOwner.nodes).toEqual([]);
  });

  it('transactions, transactionsByBlockId, and transactionsByOwner all price gasCosts.feeInUsd from the price client', async () => {
    const { gql } = await setup();
    const recent = await gql(
      '{ transactions(first: 1) { nodes { gasCosts { feeInUsd } } } }',
    );
    expect(recent.transactions.nodes[0].gasCosts.feeInUsd).toBe('$2.00');
    const byBlock = await gql(
      '{ transactionsByBlockId(blockId: "100", first: 1) { nodes { gasCosts { feeInUsd } } } }',
    );
    expect(byBlock.transactionsByBlockId.nodes[0].gasCosts.feeInUsd).toBe(
      '$2.00',
    );
    const byOwner = await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 1) { nodes { gasCosts { feeInUsd } } } }',
      { o: ACCOUNT },
    );
    expect(byOwner.transactionsByOwner.nodes[0].gasCosts.feeInUsd).toBe(
      '$2.00',
    );

    const { gql: gqlNoPrice } = await setup({}, null);
    const noPrice = await gqlNoPrice(
      '{ transactions(first: 4) { nodes { gasCosts { feeInUsd } } } }',
    );
    expect(noPrice.transactions.nodes[0].gasCosts.feeInUsd).toBeNull();
  });

  it('transactionsByOwner numbers the newest page 1..pageLength and continues on the next', async () => {
    const { gql } = await setup();
    const page1 = await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { pageInfo { startCount endCount totalCount endCursor } } }',
      { o: ACCOUNT },
    );
    const { startCount, endCount, totalCount, endCursor } =
      page1.transactionsByOwner.pageInfo;
    expect(totalCount).toBeGreaterThan(6);
    expect(startCount).toBe(1);
    expect(endCount).toBe(3);

    const page2 = await gql(
      'query($o: Address!, $c: String) { transactionsByOwner(owner: $o, first: 3, before: $c) { pageInfo { startCount endCount } } }',
      { o: ACCOUNT, c: endCursor },
    );
    expect(page2.transactionsByOwner.pageInfo.startCount).toBe(4);
    expect(page2.transactionsByOwner.pageInfo.endCount).toBe(6);
  });

  it('transactionsByOwner returns the same rows going back to newer as it showed going older', async () => {
    const { gql } = await setup();
    const q =
      'query($o: Address!, $b: String, $a: String) { transactionsByOwner(owner: $o, last: 3, before: $b, after: $a) { nodes { id } pageInfo { startCursor endCursor startCount endCount } } }';
    const p1 = await gql(q, { o: ACCOUNT });
    const p2 = await gql(q, {
      o: ACCOUNT,
      b: p1.transactionsByOwner.pageInfo.endCursor,
    });
    const p3 = await gql(q, {
      o: ACCOUNT,
      b: p2.transactionsByOwner.pageInfo.endCursor,
    });
    const back = await gql(q, {
      o: ACCOUNT,
      a: p3.transactionsByOwner.pageInfo.startCursor,
    });
    expect(back.transactionsByOwner.nodes).toEqual(
      p2.transactionsByOwner.nodes,
    );
    expect(back.transactionsByOwner.pageInfo.startCount).toBe(
      p2.transactionsByOwner.pageInfo.startCount,
    );
  });

  it('transactionsByOwner does not fall back to fuel-core -- and returns an empty page instead of a hang -- when an after cursor is already at the newest known transaction', async () => {
    let calls = 0;
    const { gql } = await setup({
      txsByOwner: async () => {
        calls += 1;
        return { items: [], hasNextPage: false, hasPreviousPage: false };
      },
    });
    const page1 = await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { pageInfo { startCursor } } }',
      { o: ACCOUNT },
    );
    calls = 0;
    const after = await gql(
      'query($o: Address!, $c: String) { transactionsByOwner(owner: $o, first: 3, after: $c) { nodes { id } pageInfo { hasNextPage hasPreviousPage startCount endCount } } }',
      { o: ACCOUNT, c: page1.transactionsByOwner.pageInfo.startCursor },
    );
    expect(after.transactionsByOwner.nodes).toEqual([]);
    expect(after.transactionsByOwner.pageInfo.hasNextPage).toBe(false);
    expect(after.transactionsByOwner.pageInfo.hasPreviousPage).toBe(true);
    expect(calls).toBe(0);
  });

  it('transactionsByOwner falls back to fuel-core when the index has no rows, tracking per-item cursors', async () => {
    const { gql } = await setup({ txsByOwner: fcFake(hex(555)) });
    // size+1=2 is fetched but only 1 is consumed; the next page must resume right
    // after the item actually returned, not after the whole fetched batch.
    const d = await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, last: 1) { nodes { id } pageInfo { endCursor hasNextPage hasPreviousPage } } }',
      { o: hex(555) },
    );
    expect(d.transactionsByOwner.nodes.map((n: any) => n.id)).toEqual([
      hex(930),
    ]);
    expect(d.transactionsByOwner.pageInfo.endCursor).toBe(
      `fc:${fuelCoreCursor(93, 0)}`,
    );
    expect(d.transactionsByOwner.pageInfo.hasPreviousPage).toBe(true);
    expect(d.transactionsByOwner.pageInfo.hasNextPage).toBe(false);
    const next = await gql(
      'query($o: Address!, $c: String) { transactionsByOwner(owner: $o, last: 1, before: $c) { nodes { id } } }',
      { o: hex(555), c: d.transactionsByOwner.pageInfo.endCursor },
    );
    expect(next.transactionsByOwner.nodes.map((n: any) => n.id)).toEqual([
      hex(920),
    ]);
  });

  it('transactionsByOwner pages the whole fuel-core list toward older via before, then reports no older page', async () => {
    const { gql } = await setup({ txsByOwner: fcFake(hex(555)) });
    const q =
      'query($o: Address!, $c: String) { transactionsByOwner(owner: $o, last: 2, before: $c) { nodes { id } pageInfo { endCursor hasPreviousPage } } }';
    const page1 = await gql(q, { o: hex(555) });
    const page2 = await gql(q, {
      o: hex(555),
      c: page1.transactionsByOwner.pageInfo.endCursor,
    });
    const seen = [
      ...page1.transactionsByOwner.nodes,
      ...page2.transactionsByOwner.nodes,
    ].map((n: any) => n.id);
    expect(seen).toEqual([hex(930), hex(920), hex(910), hex(900)]);
    expect(page1.transactionsByOwner.pageInfo.hasPreviousPage).toBe(true);
    expect(page2.transactionsByOwner.pageInfo.hasPreviousPage).toBe(false);
  });

  it('transactionsByOwner pages toward newer through fuel-core via an fc: after cursor, newest-first', async () => {
    const { gql } = await setup({ txsByOwner: fcFake(hex(555)) });
    const d = await gql(
      'query($o: Address!, $c: String) { transactionsByOwner(owner: $o, last: 2, after: $c) { nodes { id } pageInfo { hasNextPage } } }',
      { o: hex(555), c: `fc:${fuelCoreCursor(90, 0)}` },
    );
    expect(d.transactionsByOwner.nodes.map((n: any) => n.id)).toEqual([
      hex(920),
      hex(910),
    ]);
    expect(d.transactionsByOwner.pageInfo.hasNextPage).toBe(true);
  });

  it('caches a transactionsByOwner fuel-core fallback page across two calls within the TTL', async () => {
    const owner = hex(556);
    let calls = 0;
    const { gql } = await setup({
      txsByOwner: async (o: string, opts: any) => {
        calls += 1;
        return fcFake(owner)(o, opts);
      },
    });
    const query =
      'query($o: Address!) { transactionsByOwner(owner: $o, last: 1) { nodes { id } } }';
    const first = await gql(query, { o: owner });
    const second = await gql(query, { o: owner });
    expect(second).toEqual(first);
    expect(calls).toBe(1);
  });

  it('records a hot hit for the account on every transactionsByOwner call that finds history', async () => {
    const { gql, hot } = await setup();
    expect(hot.hits('account', ACCOUNT.toLowerCase())).toBe(0);
    await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { nodes { id } } }',
      { o: ACCOUNT },
    );
    hot.flush();
    expect(hot.hits('account', ACCOUNT.toLowerCase())).toBe(1);
  });

  it('records no hot hit for an owner without history', async () => {
    const { gql, hot } = await setup();
    await gql(
      'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { nodes { id } } }',
      { o: hex(1) },
    );
    hot.flush();
    expect(hot.counts().accounts).toBe(0);
  });

  it('rejects an owner that is not a 32-byte hex address before doing any work', async () => {
    const txsByOwner = jest.fn();
    const { gql, hot } = await setup({ txsByOwner });
    for (const o of ['0x1234', 'x'.repeat(5000), `${ACCOUNT}00`, 'fuel1abc']) {
      await expect(
        gql(
          'query($o: Address!) { transactionsByOwner(owner: $o, first: 3) { nodes { id } } }',
          { o },
        ),
      ).rejects.toThrow('Invalid owner address');
    }
    hot.flush();
    expect(hot.counts().accounts).toBe(0);
    expect(txsByOwner).not.toHaveBeenCalled();
  });

  it('records a hot hit for the block height and the tx id', async () => {
    const { gql, hot } = await setup();
    await gql('{ block(height: "100") { id } }');
    await gql(`{ transaction(id: "${hex(991)}") { id } }`);
    hot.flush();
    expect(hot.hits('block', '100')).toBe(1);
    expect(hot.hits('tx', hex(991))).toBe(1);
  });

  it('search', async () => {
    const { gql } = await setup();
    expect(
      (await gql('{ search(query: "100") { block { height } } }')).search.block
        .height,
    ).toBe('100');
    expect(
      (await gql(`{ search(query: "${hex(1100)}") { block { height } } }`))
        .search.block.height,
    ).toBe('100');
    expect(
      (await gql(`{ search(query: "${hex(991)}") { transaction { id } } }`))
        .search.transaction.id,
    ).toBe(hex(991));
    expect(
      (await gql(`{ search(query: "${ACCOUNT}") { account { address } } }`))
        .search.account.address,
    ).toBe(ACCOUNT);
    expect(
      (await gql('{ search(query: "zzz") { block { height } } }')).search,
    ).toBeNull();
  });

  it('looks up all the transactions of one request in one node request', async () => {
    const fetched = jest.fn(
      async () => new Response(JSON.stringify({ data: { t0: null } })),
    );
    const node = new FuelCoreClient('http://x', fetched);
    const { gql } = await setup({
      heightForTx: (h: string) => node.heightForTx(h),
    });
    const fields = Array.from(
      { length: 20 },
      (_, i) => `a${i}: transaction(id: "${hex(900_000 + i)}") { id }`,
    );
    const d = await gql(`{ ${fields.join(' ')} }`);
    expect(Object.values(d)).toEqual(Array(20).fill(null));
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('says the explorer is busy when the node keeps refusing a lookup', async () => {
    const node = new FuelCoreClient(
      'http://x',
      async () => new Response('<!doctype html>', { status: 429 }),
      60_000,
      1,
    );
    const { gql } = await setup({
      heightForTx: (h: string) => node.heightForTx(h),
    });
    await expect(
      gql(`{ transaction(id: "${hex(900_000)}") { id } }`),
    ).rejects.toThrow('OVERLOADED');
  });

  it('search resolves null instead of throwing on malformed or unknown hashes', async () => {
    // Mirrors fuel-core rejecting a malformed BlockId/TransactionId with a
    // GraphQL error, the way the live upstream does for row 23 of the parity
    // report: a truncated hash must not crash the resolver.
    const strictClient = {
      heightForBlock: async (h: string) => {
        if (!/^0x[0-9a-fA-F]{64}$/.test(h))
          throw new Error('fuel-core: Invalid value for BlockId');
        return null;
      },
      heightForTx: async (h: string) => {
        if (!/^0x[0-9a-fA-F]{64}$/.test(h))
          throw new Error('fuel-core: Invalid value for TransactionId');
        return null;
      },
    };
    const { gql } = await setup(strictClient);

    const truncated = `0x${'a'.repeat(63)}`;
    expect(
      (await gql(`{ search(query: "${truncated}") { block { height } } }`))
        .search,
    ).toBeNull();

    expect(
      (await gql('{ search(query: "0x") { block { height } } }')).search,
    ).toBeNull();

    expect(
      (await gql('{ search(query: "not a hash at all") { block { height } } }'))
        .search,
    ).toBeNull();

    // Well-formed 64-hex id that fuel-core (and the local index) simply
    // doesn't know about: every lookup returns null cleanly, no throw.
    expect(
      (await gql(`{ search(query: "${hex(999999)}") { block { height } } }`))
        .search,
    ).toBeNull();
  });

  it('search finds an account whose history is older than the index window', async () => {
    const OLD_ACCOUNT = `0x${'c4'.repeat(32)}`;
    const { gql } = await setup({
      txIdsByOwner: async (owner: string) => ({
        ids: owner === OLD_ACCOUNT ? [hex(1)] : [],
        headHeight: 0,
        hasNextPage: false,
      }),
    });
    expect(
      (await gql(`{ search(query: "${OLD_ACCOUNT}") { account { address } } }`))
        .search.account.address,
    ).toBe(OLD_ACCOUNT);
  });

  it('search finds a contract created before the index window as a contract, not an account', async () => {
    const OLD_CONTRACT = `0x${'f3'.repeat(32)}`;
    const { gql } = await setup({
      contractExists: async (id: string) => id === OLD_CONTRACT,
      txIdsByOwner: async () => ({
        ids: [hex(1)],
        headHeight: 0,
        hasNextPage: false,
      }),
    });
    const d = await gql(
      `{ search(query: "${OLD_CONTRACT}") { contract { id } account { address } } }`,
    );
    expect(d.search.contract.id).toBe(OLD_CONTRACT);
    expect(d.search.account).toBeNull();
  });

  it('search resolves null when fuel-core throws even for a well-formed id', async () => {
    const throwingClient = {
      heightForBlock: async () => {
        throw new Error('fuel-core: upstream unavailable');
      },
      heightForTx: async () => {
        throw new Error('fuel-core: upstream unavailable');
      },
    };
    const { gql } = await setup(throwingClient);
    const d = await gql(
      `{ search(query: "${hex(999999)}") { block { height } } }`,
    );
    expect(d.search).toBeNull();
  });

  it('search logs each caught lookup failure once per stage instead of swallowing silently', async () => {
    const throwingClient = {
      heightForBlock: async () => {
        throw new Error('fuel-core: upstream unavailable');
      },
      heightForTx: async () => {
        throw new Error('fuel-core: upstream unavailable');
      },
    };
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { gql } = await setup(throwingClient);
      const d = await gql(
        `{ search(query: "${hex(999999)}") { block { height } } }`,
      );
      expect(d.search).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(
        'search block failed',
        expect.any(Error),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        'search transaction failed',
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('dashboard and stats do not throw', async () => {
    const { gql } = await setup();
    const d = await gql(
      '{ getBlocksDashboard { nodes { blockNo transactionsCount totalFee } } tps { nodes { txCount } } statistics { nodes { rollingStats60s { tps } totalFee24hrs } } }',
    );
    expect(d.getBlocksDashboard.nodes).toHaveLength(6);
    expect(d.getBlocksDashboard.nodes[0].blockNo).toBe(120);
    expect(typeof d.statistics.nodes.totalFee24hrs).toBe('string');
  });

  it('getBlocksDashboard serves numeric fields as JSON numbers, matching prod', async () => {
    DataCache.getInstance().save('getBlocksDashboard', 0, undefined);
    const { gql } = await setup();
    const d = await gql(
      '{ getBlocksDashboard { nodes { timestamp gasUsed totalFee blockNo transactionsCount blockSize } } }',
    );
    const node = d.getBlocksDashboard.nodes[0];
    for (const field of [
      'timestamp',
      'gasUsed',
      'totalFee',
      'blockNo',
      'transactionsCount',
      'blockSize',
    ] as const) {
      expect(typeof node[field]).toBe('number');
    }
    expect(node.blockNo).toBe(120);
    expect(node.transactionsCount).toBe(2);
    expect(node.gasUsed).toBe(8);
    expect(node.totalFee).toBe(2000000);
    // Prod serves epoch milliseconds (parity/raw/prod_dash.json:
    // 1788005795000); confirm the *1000 conversion against the same tai64
    // math fakeBlock used to build height 120's header.time, rather than
    // comparing to a live Date.now() (which drifts with suite runtime).
    const expectedSeconds = DateHelper.tai64toDate(
      (T0 + 120n * 60n).toString(),
    ).unix();
    expect(node.timestamp).toBe(expectedSeconds * 1000);
  });

  it('statistics and tps read hourly/10-minute series from the index, priced in USD', async () => {
    const { gql, index } = await setup();
    // Matches the resolver's own boundary: the first full hour at or after
    // now - 24h, so the series never starts with a partial (and therefore
    // artificially low) bucket.
    const firstFullHourSecs =
      Math.ceil((Date.now() / 1000 - 86400) / 3600) * 3600;
    const truth = index.hourlySeries(firstFullHourSecs);
    const totalTxs = truth.reduce((s, r) => s + r.txCount, 0);

    const d = await gql(`{
      statistics { nodes {
        totalTps { date value }
        totalFee { date value valueInUsd }
        totalFee24hrs
        averageTpsPerMinute { date value }
      } }
      tps { nodes { start end txCount } }
    }`);
    const nodes = d.statistics.nodes;

    expect(nodes.totalTps.length).toBe(truth.length);
    expect(nodes.totalTps.length).toBeGreaterThan(0);
    const txSum = nodes.totalTps.reduce(
      (s: number, r: any) => s + Number(r.value),
      0,
    );
    expect(txSum).toBe(totalTxs);
    // Allow a few seconds of clock skew between this computation and the
    // resolver's own `Date.now()` call.
    const firstFullHourMs = firstFullHourSecs * 1000 - 5000;
    for (const row of nodes.totalTps) {
      expect(Number.isFinite(Number(row.date))).toBe(true);
      expect(Number(row.date)).toBeGreaterThanOrEqual(firstFullHourMs);
    }

    const usdPattern = /^\$[\d,]+\.\d{2}$/;
    expect(nodes.totalFee24hrs).toMatch(usdPattern);
    expect(nodes.totalFee.length).toBe(truth.length);
    for (const row of nodes.totalFee)
      expect(row.valueInUsd).toMatch(usdPattern);

    expect(nodes.averageTpsPerMinute.length).toBeGreaterThan(0);

    expect(d.tps.nodes.length).toBe(truth.length);
    for (const row of d.tps.nodes) {
      expect(Number.isFinite(Number(row.start))).toBe(true);
      expect(Number.isFinite(Number(row.end))).toBe(true);
    }
  });

  it('averageTpsPerMinute equals txCount/60 for each minute bucket', async () => {
    const { gql, index } = await setup();
    // The 'statistics' query result is cache-shared (DataCache) across every
    // test in this file, so evict any entry left by an earlier test.
    DataCache.getInstance().save('statistics', 0, undefined);
    const firstFullMinuteSecs =
      Math.ceil((Date.now() / 1000 - 86400) / 60) * 60;
    const truth = index.minuteSeries(firstFullMinuteSecs);

    const d = await gql(`{
      statistics { nodes { averageTpsPerMinute { date value } } }
    }`);
    const rows = d.statistics.nodes.averageTpsPerMinute;
    expect(rows.length).toBe(truth.length);
    expect(rows.length).toBeGreaterThan(0);
    rows.forEach((row: { date: string; value: number }, i: number) => {
      expect(row.date).toBe(String(truth[i].bucketStart * 1000));
      expect(row.value).toBe(Number((truth[i].txCount / 60).toFixed(2)));
    });
  });

  it('statistics and tps numeric fields are JSON numbers, not numeric strings', async () => {
    DataCache.getInstance().save('statistics', 0, undefined);
    DataCache.getInstance().save('tps', 0, undefined);
    const { gql } = await setup();
    const d = await gql(`{
      statistics { nodes {
        totalTps { value }
        averageTps { value }
        maxTps { value }
        averageTpsPerMinute { value }
        totalGasUsed { value }
        averageGasUsed { value }
        maxGasUsed { value }
        totalFee { value }
      } }
      tps { nodes { txCount totalGas } }
    }`);
    const nodes = d.statistics.nodes;
    for (const series of [
      'totalTps',
      'averageTps',
      'maxTps',
      'averageTpsPerMinute',
      'totalGasUsed',
      'averageGasUsed',
      'maxGasUsed',
      'totalFee',
    ] as const) {
      expect(nodes[series].length).toBeGreaterThan(0);
      for (const row of nodes[series]) expect(typeof row.value).toBe('number');
    }
    expect(d.tps.nodes.length).toBeGreaterThan(0);
    for (const row of d.tps.nodes) {
      expect(typeof row.txCount).toBe('number');
      expect(typeof row.totalGas).toBe('number');
    }
  });

  it('statistics returns null USD fields when the price is unavailable', async () => {
    const { gql } = await setup({}, null);
    // The 'statistics' query result is cache-shared (DataCache) across every
    // test in this file, so evict any entry left by an earlier test's price.
    DataCache.getInstance().save('statistics', 0, undefined);
    const d = await gql(`{
      statistics { nodes {
        totalFee { valueInUsd }
        totalFee24hrs
      } }
    }`);
    expect(d.statistics.nodes.totalFee24hrs).toBeNull();
    expect(d.statistics.nodes.totalFee.length).toBeGreaterThan(0);
    for (const row of d.statistics.nodes.totalFee)
      expect(row.valueInUsd).toBeNull();
  });

  it('stubs return empty', async () => {
    const { gql } = await setup();
    const d = await gql(
      '{ predicate(address: "0x00") { address bytecode } asset(assetId: "0x00") { assetId } contracts(first: 5) { nodes { _id } } }',
    );
    expect(d.predicate).toBeNull();
    expect(d.asset).toBeNull();
    expect(d.contracts.nodes).toEqual([]);
  });

  it('balances passthrough enriches asset metadata (null when verified assets are unreachable)', async () => {
    const { gql } = await setup({
      query: async () => ({
        balances: { nodes: [{ amount: '1', assetId: hex(0), owner: ACCOUNT }] },
      }),
    });
    const d = await gql(
      `{ balances(filter: { owner: "${ACCOUNT}" }, first: 10) { nodes { amount assetId name } } }`,
    );
    expect(d.balances.nodes[0].amount).toBe('1');
    expect(d.balances.nodes[0].name).toBeNull();
  });
});
