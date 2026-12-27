import { useQuery } from '@tanstack/react-query';
import { type Address, parseAbi } from 'viem';
import { useReadContracts } from 'wagmi';
import { ETH_CHAIN } from '../../chains/eth';
import { getBridgeSolidityContracts } from '../../utils/contractIds';
import { O2_BRIDGE_CONTRACTS } from '../../utils/o2BridgeContracts';
import { CURRENT_NETWORK_CONTRACTS } from '../../utils/stakingAddresses';
import {
  type BridgeStatus,
  type O2PauseFlags,
  getBridgeStatus,
} from './bridgeStatus';
import { fetchO2PauseFlags } from './fetchO2PauseFlags';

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

const O2_UNREAD: O2PauseFlags = {
  messengers: [undefined],
  outposts: [undefined],
};

export function useBridgeStatus(): BridgeStatus {
  const { data: bridge } = useQuery({
    queryKey: ['bridge-status-contracts'],
    queryFn: getBridgeSolidityContracts,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const { data: o2, isError: isO2Error } = useQuery({
    queryKey: ['o2-bridge-pause-flags'],
    queryFn: fetchO2PauseFlags,
    enabled: !!O2_BRIDGE_CONTRACTS,
    refetchInterval: POLL_INTERVAL_MS,
    staleTime: POLL_INTERVAL_MS / 2,
    meta: { persist: false },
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

  const o2Flags = isO2Error || !o2 ? O2_UNREAD : o2;

  return getBridgeStatus(
    {
      portal: read(0),
      portalWithdrawals: read(1),
      gateway: read(2),
      sequencerInterface: read(3),
      sequencerProxy: read(4),
      streamX: read(5),
    },
    O2_BRIDGE_CONTRACTS ? o2Flags : null,
  );
}
