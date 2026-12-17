import { QueryErrorState } from 'app-commons';
import { useAccountBalances } from '~/hooks/useApi';
import { AccountAssets } from '../components/AccountAssets/AccountAssets';
import { AccountAssetsLoader } from '../components/AccountAssets/AccountAssetsLoader';

type AccountAssetsProps = {
  id: string;
};

export function AccountAssetsSync({ id }: AccountAssetsProps) {
  const {
    data: balances,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useAccountBalances(id);

  if (isLoading) {
    return <AccountAssetsLoader />;
  }

  if (error) {
    return (
      <QueryErrorState
        title="Couldn't load account balances"
        error={error}
        onRetry={() => refetch()}
        isRetrying={isFetching}
      />
    );
  }

  return <AccountAssets balances={balances || []} id={id} />;
}
