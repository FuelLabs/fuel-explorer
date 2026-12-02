import { type Address, erc20Abi } from 'viem';
import { useReadContract } from 'wagmi';
import { LIVE_STAKING_QUERY_OPTIONS } from '../../Core/utils/queryOptions';

export const useTokenBalance = (
  contract: Address,
  account: Address | undefined,
) => {
  return useReadContract({
    address: contract,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: account ? [account] : undefined,
    query: {
      ...LIVE_STAKING_QUERY_OPTIONS,
      enabled: !!account,
    },
  });
};
