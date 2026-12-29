import { createServer } from 'node:http';
import { createYoga } from 'graphql-yoga';
import { IpfsGateway } from './assets/IpfsGateway';
import { NftMetadata } from './assets/NftMetadata';
import type { Src7Reader } from './assets/Src7Reader';
import type { CosmosPoller } from './cosmos/CosmosPoller';
import { AssetDetailsClient } from './fuelcore/AssetDetailsClient';
import type { AppContext } from './graphql/context';
import { useMaxDepth } from './graphql/depthLimit';
import { type RateLimiter, useRateLimit } from './graphql/rateLimit';
import { buildBlocksDashboard } from './graphql/resolvers/analytics';
import { buildCharts } from './graphql/resolvers/charts';
import { useMaxRootFields } from './graphql/rootFieldLimit';
import { buildSchema } from './graphql/schema';
import { useUtxosBudget } from './graphql/utxosBudget';
import type { Indexer } from './index/Indexer';
import type { L1RpcStatus } from './l1/l1RpcClient';
import { buildAssetDetails } from './rest/assetDetails';
import { buildAssetBody } from './rest/assets';
import { type RestRouterDeps, handleRestRequest } from './rest/router';

const MAX_INDEX_LAG_BLOCKS = 100;

// `indexer`, `blockSource` and `cosmos` are optional so existing
// AppContext-only callers (tests) keep compiling; main.ts passes all three so
// /health can report them.
export type AppDeps = AppContext & {
  indexer?: Pick<Indexer, 'backfillPaused'>;
  blockSource?: 's3' | 'rpc';
  cosmos?: Pick<CosmosPoller, 'cursor' | 'tip' | 'tipAt'>;
  l1?: {
    enabled: boolean;
    cursors: () => Record<string, number>;
    rpc?: () => L1RpcStatus;
  };
  staking?: RestRouterDeps['staking'];
  apy?: RestRouterDeps['apy'];
  bridge?: RestRouterDeps['bridge'];
  publicUrl?: string;
  src7?: Pick<Src7Reader, 'read'>;
  assetDetails?: Pick<AssetDetailsClient, 'get'>;
  rateLimiter?: RateLimiter;
};

export function createApp(ctx: AppDeps) {
  const gateway = new IpfsGateway();
  const nft = new NftMetadata({
    gateway,
    publicUrl: ctx.publicUrl,
    src7: ctx.src7,
  });
  const gqlCtx: AppContext = { ...ctx, nft };
  const assetDetails = ctx.assetDetails ?? new AssetDetailsClient();
  const yoga = createYoga<AppContext>({
    schema: buildSchema(),
    graphqlEndpoint: '/graphql',
    batching: { limit: 10 },
    plugins: [
      ...(ctx.rateLimiter ? [useRateLimit(ctx.rateLimiter)] : []),
      useMaxDepth(15),
      useMaxRootFields(20),
      // One full balances page (first: 100), the most the explorer asks for.
      useUtxosBudget(100),
    ],
    // yoga's default maskError only touches errors that aren't already an
    // intentional GraphQLError (pageSize's validation error, "Either id or
    // height must be provided", etc. pass through unchanged in both modes).
    // In production it replaces everything else (AWS SDK messages naming the
    // S3 bucket, sqlite errors, providerDocPath's absolute container paths)
    // with a generic message and logs the original server-side; outside
    // production it's off entirely so the real error is visible while developing.
    maskedErrors: process.env.NODE_ENV === 'production',
    context: () => gqlCtx,
  });
  const health = () => {
    const range = ctx.index.range();
    // The two move together, so any real distance means the index is stuck.
    const indexLag =
      range.to == null ? null : Math.max(0, ctx.tip.servedTip - range.to);
    return {
      ok: ctx.tip.servedTip > 0 && (indexLag ?? 0) <= MAX_INDEX_LAG_BLOCKS,
      fuelCore: ctx.tip.fuelCoreUp ? 'up' : 'down',
      fuelCoreTip: ctx.tip.fuelCoreTip,
      servedTip: ctx.tip.servedTip,
      lag: ctx.tip.fuelCoreTip - ctx.tip.servedTip,
      backfillPaused: ctx.indexer?.backfillPaused ?? false,
      blockSource: ctx.blockSource ?? 's3',
      indexLag,
      index: { ...range, gaps: ctx.index.gaps() },
      indexBytes: ctx.index.fileBytes(),
      hot: ctx.hot.counts(),
      rss: process.memoryUsage().rss,
      cosmos: ctx.cosmos
        ? {
            cursor: ctx.cosmos.cursor,
            tip: ctx.cosmos.tip,
            tipAt: ctx.cosmos.tipAt,
          }
        : undefined,
      l1: ctx.l1
        ? {
            enabled: ctx.l1.enabled,
            cursors: ctx.l1.cursors(),
            rpc: ctx.l1.rpc?.(),
          }
        : undefined,
    };
  };
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      const h = health();
      res.writeHead(h.ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(h));
      return;
    }
    // router.ts catches its own synchronous/async errors and always resolves
    // (never rejects); this .catch() is defense in depth so a future
    // uncaught path there becomes a logged 500 instead of an unhandled
    // rejection that could crash the process.
    void handleRestRequest(req, res, {
      staking: ctx.staking ?? null,
      apy: ctx.apy ?? null,
      bridge: ctx.bridge ?? null,
      charts: { build: () => buildCharts(ctx) },
      dashboard: { build: () => buildBlocksDashboard(ctx) },
      assets: { get: (assetId) => buildAssetBody(assetId, ctx, nft) },
      assetDetails: { get: (ref) => buildAssetDetails(ref, ctx, assetDetails) },
      ipfs: { get: (ref) => gateway.fetch(ref) },
      rates: { get: () => ctx.price.rates() },
    })
      .then((handled) => {
        if (!handled) return yoga(req, res);
      })
      .catch((err) => {
        console.error('handleRestRequest failed', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        res.end(JSON.stringify({ message: 'internal error' }));
      });
  });
  return { yoga, server, health };
}
