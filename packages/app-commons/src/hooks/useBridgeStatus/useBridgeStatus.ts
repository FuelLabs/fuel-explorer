import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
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
import { loadFlags, saveFlags } from './savedFlags';

const POLL_INTERVAL_MS = 60_000;

const abi = parseAbi([
  'function paused() view returns (bool)',
  'function withdrawalsPaused() view returns (bool)',
]);

// app-explorer's non-strict tsc finds the types wagmi infers here too deep.
const useReads = useReadContracts as (options: object) => {
  data?: { result?: unknown }[];
  isError: boolean;
  isPlaceholderData: boolean;
  dataUpdatedAt: number;
};

const O2_UNREAD: O2PauseFlags = {
  messengers: [undefined],
  outposts: [undefined],
};

type LiveBridgeStatus = BridgeStatus & {
  /** Something has neither been read yet nor failed. */
  isChecking: boolean;
  /** The Fuel and sequencer statuses come from the last visit, not a read. */
  isSaved: boolean;
};

export function useBridgeStatus(): LiveBridgeStatus {
  // Shown until the first read of this visit finishes or fails.
  const [saved] = useState(() => ({
    eth: loadFlags('eth'),
    o2: loadFlags('o2'),
  }));

  const { data: bridge, isError: isBridgeError } = useQuery({
    queryKey: ['bridge-status-contracts'],
    queryFn: getBridgeSolidityContracts,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const {
    data: o2,
    isError: isO2Error,
    isPlaceholderData: isO2Saved,
    dataUpdatedAt: o2ReadAt,
  } = useQuery({
    queryKey: ['o2-bridge-pause-flags'],
    queryFn: fetchO2PauseFlags,
    enabled: !!O2_BRIDGE_CONTRACTS,
    placeholderData: saved.o2,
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

  const {
    data,
    isError: isReadError,
    isPlaceholderData: isSaved,
    dataUpdatedAt: readAt,
  } = useReads({
    contracts: reads.map((read) => ({
      ...read,
      abi,
      chainId: ETH_CHAIN.id,
    })),
    query: {
      enabled: !!bridge,
      placeholderData: saved.eth,
      refetchInterval: POLL_INTERVAL_MS,
      staleTime: POLL_INTERVAL_MS / 2,
      meta: { persist: false },
    },
  });

  const isError = isBridgeError || isReadError;

  useEffect(() => {
    if (!isError && !isSaved) saveFlags('eth', data, readAt);
  }, [data, isError, isSaved, readAt]);

  useEffect(() => {
    if (!isO2Error && !isO2Saved) saveFlags('o2', o2, o2ReadAt);
  }, [o2, isO2Error, isO2Saved, o2ReadAt]);

  // A failed refresh keeps the previous data, which may no longer be true.
  const read = (index: number) => {
    const result = isError ? undefined : data?.[index]?.result;
    return typeof result === 'boolean' ? result : undefined;
  };

  const o2Flags = isO2Error || !o2 ? O2_UNREAD : o2;

  const status = getBridgeStatus(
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

  const isChecking =
    (!data && !isError) || (!!O2_BRIDGE_CONTRACTS && !o2 && !isO2Error);

  return { ...status, isChecking, isSaved };
}
