import { useQuery } from '@tanstack/react-query';
import { ApiError, api } from '~/systems/Core/utils/api';
import { QUERY_KEYS } from '~/systems/Core/utils/queryKeys';
import { createRequestLimiter } from '~/systems/Core/utils/requestLimiter';

type UseNFTData = {
  name: string | null;
  symbol: string | null;
  nft: boolean;
  // A 404 or an NFT still missing its metadata may change on the next ask.
  final: boolean;
};

type UseNFTParams = {
  contractId: string | null | undefined;
  assetId: string | null | undefined;
};

type AssetBody = {
  name?: string;
  symbol?: string;
  collection?: string;
  isNFT?: boolean;
  metadata?: unknown;
};

const NOT_NFT: Omit<UseNFTData, 'final'> = {
  name: null,
  symbol: null,
  nft: false,
};

// ~10 r/s, leaving room for GraphQL under nginx's 20 r/s per-IP limit.
const scheduleAssetLookup = createRequestLimiter({
  concurrency: 4,
  minIntervalMs: 100,
});

const NOT_FINAL_STALE_TIME = 60_000;

const queryFn = async (
  assetId: string,
  signal?: AbortSignal,
): Promise<UseNFTData> => {
  try {
    const asset = await scheduleAssetLookup(
      () =>
        api.get<AssetBody>(
          `${import.meta.env.VITE_FUEL_INDEXER_API}/assets/${assetId}`,
          { signal },
        ),
      signal,
    );
    if (!asset.isNFT) return { ...NOT_NFT, final: true };
    return {
      name: asset.name ?? null,
      // Collection NFTs often have a name and collection but no symbol.
      symbol: asset.symbol ?? asset.collection ?? asset.name ?? null,
      nft: true,
      final: !asset.collection || asset.metadata != null,
    };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { ...NOT_NFT, final: false };
    }
    throw error;
  }
};

export const useNFT = ({ contractId = '', assetId = '' }: UseNFTParams) => {
  return useQuery({
    queryKey: QUERY_KEYS.nft(assetId),
    queryFn: ({ signal }) => queryFn(assetId as string, signal),
    enabled: !!contractId && !!assetId,
    staleTime: (query) =>
      query.state.data?.final ? Number.POSITIVE_INFINITY : NOT_FINAL_STALE_TIME,
  });
};
