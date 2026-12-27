import { useQuery } from '@tanstack/react-query';
import { type Address, parseAbi } from 'viem';
import { useReadContracts } from 'wagmi';
import { ETH_CHAIN } from '../../chains/eth';
import { getBridgeSolidityContracts } from '../../utils/contractIds';
import { CURRENT_NETWORK_CONTRACTS } from '../../utils/stakingAddresses';
import { type BridgeStatus, getBridgeStatus } from './bridgeStatus';

const POLL_INTERVAL_MS = 60_000;

const abi = parseAbi([
  'function paused() view returns (bool)',
  'function withdrawalsPaused() view returns (bool)',
]);

// app-explorer's non-strict tsc finds the types wagmi infers here too deep.
const useReads = useReadContracts as (options: object) => {
  data?: { result?: unknown }[];
  isError: boolean;
};

export function useBridgeStatus(): BridgeStatus {
  const { data: bridge } = useQuery({
    queryKey: ['bridge-status-contracts'],
    queryFn: getBridgeSolidityContracts,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const portal = bridge?.FuelMessagePortal ?? '0x';
  const gateway = bridge?.FuelERC20GatewayV4 ?? '0x';
  const reads: { address: Address; functionName: string }[] = [
    { address: portal, functionName: 'paused' },
    { address: portal, functionName: 'withdrawalsPaused' },
    { address: gateway, functionName: 'paused' },
    {
      address: CURRENT_NETWORK_CONTRACTS.SEQUENCER_INTERFACE,
      functionName: 'paused',
    },
    {
      address: CURRENT_NETWORK_CONTRACTS.SEQUENCER_PROXY,
      functionName: 'paused',
    },
    {
      address: CURRENT_NETWORK_CONTRACTS.FUEL_STREAM_X,
      functionName: 'paused',
    },
  ];

  const { data, isError } = useReads({
    contracts: reads.map((read) => ({
      ...read,
      abi,
      chainId: ETH_CHAIN.id,
    })),
    query: {
      enabled: !!bridge,
      refetchInterval: POLL_INTERVAL_MS,
      staleTime: POLL_INTERVAL_MS / 2,
      meta: { persist: false },
    },
  });

  // A failed refresh keeps the previous data, which may no longer be true.
  const read = (index: number) => {
    const result = isError ? undefined : data?.[index]?.result;
    return typeof result === 'boolean' ? result : undefined;
  };

  return getBridgeStatus({
    portal: read(0),
    portalWithdrawals: read(1),
    gateway: read(2),
    sequencerInterface: read(3),
    sequencerProxy: read(4),
    streamX: read(5),
  });
}
