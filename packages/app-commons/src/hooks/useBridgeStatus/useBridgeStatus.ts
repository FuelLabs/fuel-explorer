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
  type PauseFlags,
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
  dataUpdatedAt: number;
};

const O2_UNREAD: O2PauseFlags = {
  messengers: [undefined],
  outposts: [undefined],
};

const isDeployed = (address?: Address) => !!address && address !== '0x';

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

  const contracts: Record<keyof PauseFlags, Address | undefined> = {
    portal: bridge?.FuelMessagePortal,
    portalWithdrawals: bridge?.FuelMessagePortal,
    gateway: bridge?.FuelERC20GatewayV4,
    sequencerInterface: CURRENT_NETWORK_CONTRACTS.SEQUENCER_INTERFACE,
    sequencerProxy: CURRENT_NETWORK_CONTRACTS.SEQUENCER_PROXY,
    streamX: CURRENT_NETWORK_CONTRACTS.FUEL_STREAM_X,
  };
  const keys = Object.keys(contracts) as (keyof PauseFlags)[];
  const readable = keys.filter((key) => isDeployed(contracts[key]));

  const {
    data,
    isError,
    dataUpdatedAt: readAt,
  } = useReads({
    contracts: readable.map((key) => ({
      address: contracts[key],
      functionName:
        key === 'portalWithdrawals' ? 'withdrawalsPaused' : 'paused',
      abi,
      chainId: ETH_CHAIN.id,
    })),
    query: {
      // The sequencer contracts can be read even if the bridge lookup failed.
      enabled: !!bridge || isBridgeError,
      refetchInterval: POLL_INTERVAL_MS,
      staleTime: POLL_INTERVAL_MS / 2,
      meta: { persist: false },
    },
  });

  const readFlag = (key: keyof PauseFlags) => {
    // "0x" marks a contract this network does not have, so it blocks nothing.
    if (contracts[key] === '0x') return false;
    // A failed refresh keeps the previous data, which may no longer be true.
    const result = isError ? undefined : data?.[readable.indexOf(key)]?.result;
    return typeof result === 'boolean' ? result : undefined;
  };
  const live: PauseFlags = Object.fromEntries(
    keys.map((key) => [key, readFlag(key)]),
  );

  const isPending = !data && !isError;
  const isSaved = isPending && !!saved.eth;

  // Every render builds a new `live`, but it only changes with these.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    if (data && !isError) saveFlags('eth', live, readAt);
  }, [data, isError, readAt]);

  useEffect(() => {
    if (!isO2Error && !isO2Saved) saveFlags('o2', o2, o2ReadAt);
  }, [o2, isO2Error, isO2Saved, o2ReadAt]);

  const o2Flags = isO2Error || !o2 ? O2_UNREAD : o2;

  const status = getBridgeStatus(
    isSaved && saved.eth ? saved.eth : live,
    O2_BRIDGE_CONTRACTS ? o2Flags : null,
  );

  const isChecking =
    (isPending && !isSaved) || (!!O2_BRIDGE_CONTRACTS && !o2 && !isO2Error);

  return { ...status, isChecking, isSaved };
}
