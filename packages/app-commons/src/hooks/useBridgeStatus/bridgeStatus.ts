export type FlowStatus = 'open' | 'paused' | 'partial' | 'unknown';

// `undefined` means the contract could not be read.
export type PauseFlags = {
  portal?: boolean;
  portalWithdrawals?: boolean;
  gateway?: boolean;
  sequencerInterface?: boolean;
  sequencerProxy?: boolean;
  streamX?: boolean;
};

export type O2PauseFlags = {
  fastBridge?: boolean;
  assetRegistry?: boolean;
  /** One entry per EVM chain. */
  messengers: (boolean | undefined)[];
  outposts: (boolean | undefined)[];
};

export type BridgeStatus = {
  overall: FlowStatus;
  fuelDeposits: FlowStatus;
  fuelWithdrawals: FlowStatus;
  sequencerDeposits: FlowStatus;
  sequencerWithdrawals: FlowStatus;
  /** Missing on networks where o2 has no bridge. */
  o2Deposits?: FlowStatus;
  o2Withdrawals?: FlowStatus;
};

// One paused contract stops the flow, whatever the others say. "open" needs
// every read to have succeeded.
function flowStatus(...flags: (boolean | undefined)[]): FlowStatus {
  if (flags.includes(true)) return 'paused';
  return flags.includes(undefined) ? 'unknown' : 'open';
}

// The ERC20 gateway only carries tokens, so ETH still moves while it is paused.
function withGateway(flow: FlowStatus, gateway?: boolean): FlowStatus {
  if (flow === 'paused') return flow;
  // Tokens are known to be paused even if the portal could not be read.
  if (gateway) return 'partial';
  return gateway === undefined ? 'unknown' : flow;
}

// A transfer takes one route: straight from or to Fuel, where the asset
// registry wraps or unwraps the coins, or through one EVM chain, which needs
// both the Fuel contract and that chain's contract.
function o2Flow(
  assetRegistry: boolean | undefined,
  evmFuelContract: boolean | undefined,
  chains: (boolean | undefined)[],
): FlowStatus {
  const routes = [
    flowStatus(assetRegistry),
    ...chains.map((chain) => flowStatus(evmFuelContract, chain)),
  ];
  if (routes.every((route) => route === 'paused')) return 'paused';
  if (routes.includes('paused')) return 'partial';
  return routes.includes('unknown') ? 'unknown' : 'open';
}

/** Pass `o2` as null on networks where o2 has no bridge. */
export function getBridgeStatus(
  flags: PauseFlags,
  o2: O2PauseFlags | null,
): BridgeStatus {
  const flows = {
    fuelDeposits: withGateway(flowStatus(flags.portal), flags.gateway),
    fuelWithdrawals: withGateway(
      flowStatus(flags.portal, flags.portalWithdrawals),
      flags.gateway,
    ),
    sequencerDeposits: flowStatus(
      flags.sequencerInterface,
      flags.sequencerProxy,
    ),
    sequencerWithdrawals: flowStatus(flags.streamX),
    ...(o2 && {
      o2Deposits: o2Flow(o2.assetRegistry, o2.fastBridge, o2.messengers),
      o2Withdrawals: o2Flow(o2.assetRegistry, o2.assetRegistry, o2.outposts),
    }),
  };
  const all = Object.values(flows);

  let overall: FlowStatus = 'unknown';
  if (all.every((flow) => flow === 'open')) overall = 'open';
  else if (all.every((flow) => flow === 'paused')) overall = 'paused';
  else if (all.some((flow) => flow === 'paused' || flow === 'partial'))
    overall = 'partial';

  return { overall, ...flows };
}
