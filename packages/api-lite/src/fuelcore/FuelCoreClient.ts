import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { GQLBlock } from '~/graphql/generated/sdk-provider';
import type { FeeParams } from '../decoder/fee';

export function providerDocPath(name: string): string {
  const candidates = [
    join(__dirname, 'provider', `${name}.graphql`), // bundled: dist/provider/
    join(
      __dirname,
      '..',
      '..',
      '..',
      'graphql',
      'src',
      'graphql',
      'queries',
      'provider',
      `${name}.graphql`,
    ), // source tree from src/fuelcore/
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found)
    throw new Error(
      `provider document ${name}.graphql not found in ${candidates.join(', ')}`,
    );
  return found;
}

const CHAIN_DOC = readFileSync(providerDocPath('chain'), 'utf8');

const BLOCKS_DOC = readFileSync(providerDocPath('blocks'), 'utf8');
// blocks.graphql is `fragment BlockItems on Block { ... }` followed by query
// operations that consume it; slice just the fragment (see scripts/fetch-fixture.ts)
// and pair it with a single-block-by-height query of our own.
const BLOCK_ITEMS_FRAGMENT = BLOCKS_DOC.slice(0, BLOCKS_DOC.indexOf('query '));
const BLOCK_QUERY = `${BLOCK_ITEMS_FRAGMENT}\nquery($h: U32!) { block(height: $h) { ...BlockItems } }`;

export type AssetDetails = {
  contractId: string;
  subId: string;
  totalSupply: string;
};

const ASSET_DETAILS_QUERY =
  'query($id: AssetId!) { assetDetails(id: $id) { contractId subId totalSupply } }';

// Signatures are decoration, and they share the node's rate limit with the
// lookups pages cannot do without, so they back off when the node refuses us.
const SIGNATURE_BACKOFF_MS = 10_000;

const HASH = /^0x[0-9a-f]{64}$/;
const TX_HEIGHT_BATCH = 40;
const TX_HEIGHT_RETRY_MS = 1_000;
const TX_HEIGHT_FIELDS =
  '{ status { __typename ... on SuccessStatus { block { height } } ... on FailureStatus { block { height } } } }';

type TxHeight = { status: { block?: { height: string } } | null } | null;
type NodeResponse<T> = {
  data?: T | null;
  errors?: { message: string; path?: (string | number)[] }[];
};
type TxHeightWaiter = {
  resolve: (height: number | null) => void;
  reject: (error: unknown) => void;
};

function txHeight(tx: TxHeight | undefined): number | null {
  const h = tx?.status?.block?.height;
  return h == null ? null : Number(h);
}

function nodeError(errors: { message: string }[]): Error {
  return new Error(`fuel-core: ${errors.map((e) => e.message).join('; ')}`);
}

/** The node, or the proxy in front of it, refused the request. */
export class NodeUnavailable extends Error {
  constructor(status: number) {
    super(`fuel-core: HTTP ${status}, body is not JSON`);
  }
}

export class FuelCoreClient {
  private signaturesPausedUntil = 0;
  private static readonly ASSET_DETAILS_CACHE_MAX = 1000;

  private readonly assetDetailsCache = new Map<
    string,
    { at: number; value: AssetDetails | null }
  >();

  private txHeightWaiters = new Map<string, TxHeightWaiter[]>();

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly assetDetailsTtlMs = 60_000,
    private readonly txHeightRetryMs = TX_HEIGHT_RETRY_MS,
  ) {}

  private async post<T>(
    query: string,
    variables: object,
  ): Promise<NodeResponse<T>> {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    });
    try {
      return (await res.json()) as NodeResponse<T>;
    } catch (e) {
      if ((e as Error).name !== 'SyntaxError') throw e;
      // A proxy in front of the node answers with an HTML page when it is
      // rate limiting or the node is unreachable; the status says which.
      throw new NodeUnavailable(res.status);
    }
  }

  async query<T>(query: string, variables: object = {}): Promise<T> {
    const json = await this.post<T>(query, variables);
    if (json.errors?.length) throw nodeError(json.errors);
    if (!json.data) throw new Error('fuel-core: empty response');
    return json.data;
  }

  async latestHeight(): Promise<number> {
    const d = await this.query<{
      blocks: { nodes: { header: { height: string } }[] };
    }>('{ blocks(last: 1) { nodes { header { height } } } }');
    return Number(d.blocks.nodes[0]?.header.height ?? 0);
  }

  // One visitor request can ask for many transactions. A node request for each
  // trips the node's rate limit, which then refuses everything we send it, so
  // lookups made in the same pass of the event loop share one.
  heightForTx(hash: string): Promise<number | null> {
    // The node rejects a whole query over one malformed id.
    if (!HASH.test(hash)) return this.singleTxHeight(hash);
    return new Promise((resolve, reject) => {
      if (this.txHeightWaiters.size === 0)
        setImmediate(() => this.flushTxHeights());
      const waiters = this.txHeightWaiters.get(hash) ?? [];
      waiters.push({ resolve, reject });
      this.txHeightWaiters.set(hash, waiters);
    });
  }

  private async singleTxHeight(hash: string): Promise<number | null> {
    const d = await this.query<{ transaction: TxHeight }>(
      `query($id: TransactionId!) { transaction(id: $id) ${TX_HEIGHT_FIELDS} }`,
      { id: hash },
    );
    return txHeight(d.transaction);
  }

  private flushTxHeights(): void {
    const waiting = [...this.txHeightWaiters];
    this.txHeightWaiters = new Map();
    for (let i = 0; i < waiting.length; i += TX_HEIGHT_BATCH)
      void this.settleTxHeights(waiting.slice(i, i + TX_HEIGHT_BATCH));
  }

  private async settleTxHeights(
    batch: [string, TxHeightWaiter[]][],
  ): Promise<void> {
    let heights: (number | null | Error)[];
    try {
      heights = await this.txHeights(batch.map(([hash]) => hash));
    } catch (e) {
      for (const [, waiters] of batch) for (const w of waiters) w.reject(e);
      return;
    }
    batch.forEach(([, waiters], i) => {
      const height = heights[i];
      for (const w of waiters) {
        if (height instanceof Error) w.reject(height);
        else w.resolve(height);
      }
    });
  }

  // An id the node fails on comes back as an Error in its own slot.
  private async txHeights(
    hashes: string[],
  ): Promise<(number | null | Error)[]> {
    const params = hashes.map((_, i) => `$i${i}: TransactionId!`).join(', ');
    const fields = hashes
      .map((_, i) => `t${i}: transaction(id: $i${i}) ${TX_HEIGHT_FIELDS}`)
      .join(' ');
    const send = () =>
      this.post<Record<string, TxHeight>>(
        `query(${params}) { ${fields} }`,
        Object.fromEntries(hashes.map((hash, i) => [`i${i}`, hash])),
      );
    const { data, errors = [] } = await send().catch(async (e) => {
      if (!(e instanceof NodeUnavailable)) throw e;
      // Once only: a refusal can last a minute, and retries prolong it.
      await sleep(this.txHeightRetryMs * (1 + Math.random() / 2));
      return send();
    });
    if (!data)
      throw errors.length
        ? nodeError(errors)
        : new Error('fuel-core: empty response');
    return hashes.map((_, i) => {
      const own = errors.filter((e) => e.path?.[0] === `t${i}`);
      if (own.length) return nodeError(own);
      return txHeight(data[`t${i}`]);
    });
  }

  async heightForBlock(hash: string): Promise<number | null> {
    const d = await this.query<{ block: { height: string } | null }>(
      'query($id: BlockId!) { block(id: $id) { height } }',
      { id: hash },
    );
    return d.block ? Number(d.block.height) : null;
  }

  async contractExists(id: string): Promise<boolean> {
    const d = await this.query<{ contract: { id: string } | null }>(
      'query($id: ContractId!) { contract(id: $id) { id } }',
      { id },
    );
    return d.contract != null;
  }

  // fuel-core returns null for an asset it has no mint record for (e.g. the
  // chain's own base asset), so a null result here isn't itself an error --
  // callers decide what "unknown" means. Cached briefly, including misses,
  // so a hammered unknown id can't spam fuel-core. Bounded and LRU-evicted
  // (see setAssetDetailsCache) since assetId is caller-controlled input, and
  // a thrown fetch/network error is never cached -- only a real answer from
  // fuel-core (including a real `null`) counts as a cacheable miss.
  async assetDetails(assetId: string): Promise<AssetDetails | null> {
    const now = Date.now();
    const cached = this.assetDetailsCache.get(assetId);
    if (cached && now - cached.at < this.assetDetailsTtlMs) {
      // Refresh recency so a hot id survives eviction of colder entries.
      this.assetDetailsCache.delete(assetId);
      this.assetDetailsCache.set(assetId, cached);
      return cached.value;
    }
    let value: AssetDetails | null;
    try {
      const d = await this.query<{ assetDetails: AssetDetails | null }>(
        ASSET_DETAILS_QUERY,
        { id: assetId },
      );
      value = d.assetDetails ?? null;
    } catch {
      return null;
    }
    this.setAssetDetailsCache(assetId, { at: now, value });
    return value;
  }

  private setAssetDetailsCache(
    assetId: string,
    entry: { at: number; value: AssetDetails | null },
  ): void {
    this.assetDetailsCache.delete(assetId);
    this.assetDetailsCache.set(assetId, entry);
    if (this.assetDetailsCache.size > FuelCoreClient.ASSET_DETAILS_CACHE_MAX) {
      const oldest = this.assetDetailsCache.keys().next().value;
      if (oldest !== undefined) this.assetDetailsCache.delete(oldest);
    }
  }

  async txsByOwner(
    owner: string,
    opts: { first: number; after?: string } | { last: number; before?: string },
  ): Promise<{
    items: { id: string; height: number; cursor: string }[];
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  }> {
    const variables: Record<string, unknown> =
      'first' in opts
        ? {
            owner,
            first: opts.first,
            ...(opts.after !== undefined ? { after: opts.after } : {}),
          }
        : {
            owner,
            last: opts.last,
            ...(opts.before !== undefined ? { before: opts.before } : {}),
          };
    const d = await this.query<{
      transactionsByOwner: {
        pageInfo: { hasNextPage: boolean; hasPreviousPage: boolean };
        edges: {
          cursor: string;
          node: {
            id: string;
            status: { __typename: string; block?: { height: string } };
          };
        }[];
      };
    }>(
      'query($owner: Address!, $first: Int, $after: String, $last: Int, $before: String) { transactionsByOwner(owner: $owner, first: $first, after: $after, last: $last, before: $before) { pageInfo { startCursor endCursor hasNextPage hasPreviousPage } edges { cursor node { id status { __typename ... on SuccessStatus { block { height } } ... on FailureStatus { block { height } } } } } } }',
      variables,
    );
    const items: { id: string; height: number; cursor: string }[] = [];
    for (const edge of d.transactionsByOwner.edges) {
      const height = edge.node.status.block?.height;
      if (height != null)
        items.push({
          id: edge.node.id,
          height: Number(height),
          cursor: edge.cursor,
        });
    }
    return {
      items,
      hasNextPage: d.transactionsByOwner.pageInfo.hasNextPage,
      hasPreviousPage: d.transactionsByOwner.pageInfo.hasPreviousPage,
    };
  }

  // fuel-core rejects a page this size once each node also selects its status.
  async txIdsByOwner(
    owner: string,
    last: number,
  ): Promise<{ ids: string[]; headHeight: number; hasNextPage: boolean }> {
    const d = await this.query<{
      transactionsByOwner: {
        pageInfo: { hasNextPage: boolean };
        edges: { cursor: string; node: { id: string } }[];
      };
    }>(
      'query($owner: Address!, $last: Int) { transactionsByOwner(owner: $owner, last: $last) { pageInfo { hasNextPage } edges { cursor node { id } } } }',
      { owner, last },
    );
    const edges = d.transactionsByOwner.edges;
    return {
      ids: edges.map((e) => e.node.id),
      headHeight: edges[0]
        ? Number.parseInt(edges[0].cursor.slice(0, 8), 16)
        : 0,
      hasNextPage: d.transactionsByOwner.pageInfo.hasNextPage,
    };
  }

  // `signature` is null when consensus is not PoA or the block is unsigned.
  async blockSignatures(
    heights: number[],
  ): Promise<Map<number, { id: string; signature: string | null }>> {
    const result = new Map<number, { id: string; signature: string | null }>();
    if (Date.now() < this.signaturesPausedUntil) return result;
    try {
      for (let i = 0; i < heights.length; i += 20) {
        const chunk = heights.slice(i, i + 20);
        const query = `{ ${chunk
          .map(
            (h, j) =>
              `b${j}: block(height: "${h}") { id consensus { __typename ... on PoAConsensus { signature } } }`,
          )
          .join(' ')} }`;
        const data =
          await this.query<
            Record<
              string,
              {
                id?: string;
                consensus: { __typename: string; signature?: string } | null;
              } | null
            >
          >(query);
        chunk.forEach((h, j) => {
          const block = data[`b${j}`];
          if (!block?.id) return;
          const consensus = block.consensus;
          const signature =
            consensus?.__typename === 'PoAConsensus' && consensus.signature
              ? consensus.signature
              : null;
          result.set(h, { id: block.id, signature });
        });
      }
      return result;
    } catch (e) {
      if (e instanceof NodeUnavailable)
        this.signaturesPausedUntil = Date.now() + SIGNATURE_BACKOFF_MS;
      console.error(
        `FuelCoreClient.blockSignatures failed: ${(e as Error).message}`,
      );
      return new Map();
    }
  }

  async blockJson(height: number): Promise<GQLBlock | null> {
    const d = await this.query<{ block: GQLBlock | null }>(BLOCK_QUERY, {
      h: String(height),
    });
    return d.block ?? null;
  }

  async rawChain(): Promise<unknown> {
    const d = await this.query<{ chain: unknown }>(CHAIN_DOC);
    return d.chain;
  }

  async chainParams(): Promise<{
    chainId: number;
    baseAssetId: string;
    fee: FeeParams;
  }> {
    const chain = (await this.rawChain()) as any;
    const cp = chain.consensusParameters;
    return {
      chainId: Number(cp.chainId),
      baseAssetId: cp.baseAssetId,
      fee: {
        gasPriceFactor: cp.feeParams.gasPriceFactor,
        gasPerByte: cp.feeParams.gasPerByte,
        maxGasPerTx: cp.txParams.maxGasPerTx,
        gasCosts: cp.gasCosts,
      },
    };
  }
}
