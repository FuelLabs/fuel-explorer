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

export type BridgeStatus = {
  overall: FlowStatus;
  fuelDeposits: FlowStatus;
  fuelWithdrawals: FlowStatus;
  sequencerDeposits: FlowStatus;
  sequencerWithdrawals: FlowStatus;
};

// One paused contract stops the flow, whatever the others say. "open" needs
// every read to have succeeded.
function flowStatus(...flags: (boolean | undefined)[]): FlowStatus {
  if (flags.includes(true)) return 'paused';
  return flags.includes(undefined) ? 'unknown' : 'open';
}

// The ERC20 gateway only carries tokens, so ETH still moves while it is paused.
function withGateway(flow: FlowStatus, gateway?: boolean): FlowStatus {
  if (flow !== 'open') return flow;
  if (gateway === undefined) return 'unknown';
  return gateway ? 'partial' : 'open';
}

export function getBridgeStatus(flags: PauseFlags): BridgeStatus {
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
  };
  const all = Object.values(flows);

  let overall: FlowStatus = 'unknown';
  if (all.every((flow) => flow === 'open')) overall = 'open';
  else if (all.every((flow) => flow === 'paused')) overall = 'paused';
  else if (all.some((flow) => flow === 'paused' || flow === 'partial'))
    overall = 'partial';

  return { overall, ...flows };
}
