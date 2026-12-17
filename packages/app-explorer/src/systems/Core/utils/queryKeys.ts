import type { QueryKey } from '@tanstack/react-query';

export const QUERY_KEYS = {
  base: ['fuel', 'explorer'] as QueryKey,
  verifiedAssets: ['fuel', 'explorer', 'verifiedAssets'] as QueryKey,
  nft: (assetId: string | null): QueryKey => {
    if (assetId) {
      return QUERY_KEYS.base.concat('nft', assetId.toLowerCase());
    }

    return QUERY_KEYS.base.concat('nft');
  },
  transactionStatus: (txId: string | undefined = ''): QueryKey => {
    return QUERY_KEYS.base.concat('transaction', 'status', txId.toLowerCase());
  },
};
