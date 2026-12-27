import { Contract, type JsonAbi, Provider } from 'fuels';
import {
  http,
  type Address,
  createPublicClient,
  fallback,
  parseAbi,
} from 'viem';
import { FUEL_CHAIN } from '../../chains/fuel';
import { O2_BRIDGE_CONTRACTS } from '../../utils/o2BridgeContracts';
import type { O2PauseFlags } from './bridgeStatus';

const evmAbi = parseAbi(['function paused() view returns (bool)']);

// Both Fuel contracts share this function.
const BOOL = 'b760f44fa5965c2474a3b471467a22c43185152129295af588b022ae50b50903';
const fuelAbi: JsonAbi = {
  programType: 'contract',
  specVersion: '1',
  encodingVersion: '1',
  concreteTypes: [{ type: 'bool', concreteTypeId: BOOL }],
  metadataTypes: [],
  functions: [
    {
      inputs: [],
      name: 'is_paused',
      output: BOOL,
      attributes: [{ name: 'storage', arguments: ['read'] }],
    },
  ],
  loggedTypes: [],
  messagesTypes: [],
  configurables: [],
};

// app-explorer's non-strict tsc finds viem's inferred types here too deep.
type PausedReader = {
  readContract: (args: {
    address: Address;
    abi: typeof evmAbi;
    functionName: 'paused';
  }) => Promise<boolean>;
};

const evmChains = (O2_BRIDGE_CONTRACTS?.evm ?? []).map((chain) => ({
  ...chain,
  client: createPublicClient({
    transport: fallback(
      chain.rpcUrls.map((url) => http(url, { timeout: 8_000, retryCount: 0 })),
      { retryCount: 1 },
    ),
  }) as unknown as PausedReader,
}));

let provider: Provider | undefined;

async function readFuel(contractId: string): Promise<boolean> {
  provider ??= new Provider(FUEL_CHAIN.providerUrl);
  const contract = new Contract(contractId, fuelAbi, provider);
  const { value } = await contract.functions.is_paused().get();
  return value === true;
}

const orUnread = (read: Promise<boolean>) => read.catch(() => undefined);

/** Each read fails on its own, so one bad RPC leaves the others usable. */
export async function fetchO2PauseFlags(): Promise<O2PauseFlags | null> {
  if (!O2_BRIDGE_CONTRACTS) return null;

  const readAll = (contract: 'messenger' | 'outpost') =>
    Promise.all(
      evmChains.map(({ client, [contract]: address }) =>
        orUnread(
          client.readContract({
            address,
            abi: evmAbi,
            functionName: 'paused',
          }),
        ),
      ),
    );

  const [fastBridge, assetRegistry, messengers, outposts] = await Promise.all([
    orUnread(readFuel(O2_BRIDGE_CONTRACTS.fastBridge)),
    orUnread(readFuel(O2_BRIDGE_CONTRACTS.assetRegistry)),
    readAll('messenger'),
    readAll('outpost'),
  ]);

  return { fastBridge, assetRegistry, messengers, outposts };
}
