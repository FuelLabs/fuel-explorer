import { QueryErrorState } from 'app-commons';
import { useAccountBalances } from '~/hooks/useApi';
import { AccountNfts } from '../components/AccountNfts/AccountNfts';
import { AccountNftsLoader } from '../components/AccountNfts/AccountNftsLoader';

type AccountNftsProps = {
  id: string;
};

export function AccountNftsSync({ id }: AccountNftsProps) {
  const {
    data: balances,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useAccountBalances(id);

  if (isLoading) {
    return <AccountNftsLoader />;
  }

  if (error) {
    return (
      <QueryErrorState
        title="Couldn't load account NFTs"
        error={error}
        onRetry={() => refetch()}
        isRetrying={isFetching}
      />
    );
  }

  return <AccountNfts balances={balances || []} />;
}
