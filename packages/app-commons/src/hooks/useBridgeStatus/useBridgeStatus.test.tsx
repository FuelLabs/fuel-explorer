import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useReadContracts } from 'wagmi';
import { BridgeStatusPill } from '../../components/BridgeStatusPill/BridgeStatusPill';
import {
  type O2PauseFlags,
  type PauseFlags,
  getBridgeStatus,
} from './bridgeStatus';
import { loadFlags, saveFlags } from './savedFlags';

let mockO2: { data?: O2PauseFlags; isError?: boolean } = {};

const BRIDGE_LOOKUP = {
  data: { FuelMessagePortal: '0xportal', FuelERC20GatewayV4: '0xgateway' },
};
let mockBridge: { data?: object; isError?: boolean } = BRIDGE_LOOKUP;
const mockSequencer = {
  SEQUENCER_INTERFACE: '0xinterface',
  SEQUENCER_PROXY: '0xproxy',
  FUEL_STREAM_X: '0xstreamx',
};

jest.mock('wagmi', () => ({ useReadContracts: jest.fn() }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) =>
    queryKey[0] === 'o2-bridge-pause-flags' ? mockO2 : mockBridge,
}));
jest.mock('./fetchO2PauseFlags', () => ({ fetchO2PauseFlags: jest.fn() }));
jest.mock('../../utils/o2BridgeContracts', () => ({ O2_BRIDGE_CONTRACTS: {} }));
jest.mock('../../utils/bridgePauseNotice', () => ({
  BRIDGE_PAUSE_NOTICE: { reason: 'for a test.', url: 'https://example.com' },
}));
jest.mock('../../constants/chainName', () => ({
  FUEL_CHAIN_NAME: 'fuelMainnet',
}));
jest.mock('../../chains/eth', () => ({ ETH_CHAIN: { id: 1 } }));
jest.mock('../../utils/contractIds', () => ({
  getBridgeSolidityContracts: jest.fn(),
}));
jest.mock('../../utils/stakingAddresses', () => ({
  get CURRENT_NETWORK_CONTRACTS() {
    return mockSequencer;
  },
}));
jest.mock('@fuels/ui', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Popover = Object.assign(Pass, { Trigger: Pass, Content: Pass });
  const Link = ({ href }: { href: string }) => <a href={href}>link</a>;
  return { Badge: Pass, Box: Pass, Flex: Pass, Link, Text: Pass, Popover };
});

const mockedRead = useReadContracts as jest.Mock;

const NONE_PAUSED: Required<PauseFlags> = {
  portal: false,
  portalWithdrawals: false,
  gateway: false,
  sequencerInterface: false,
  sequencerProxy: false,
  streamX: false,
};

const o2Flags = (paused: boolean): O2PauseFlags => ({
  fastBridge: paused,
  assetRegistry: paused,
  messengers: [paused, paused],
  outposts: [paused, paused],
});

const ok = (result: boolean) => ({ status: 'success', result });
const failed = { status: 'failure', error: new Error('rpc down') };

const renderPill = () => {
  const container = document.createElement('div');
  act(() => createRoot(container).render(<BridgeStatusPill />));
  return container;
};

const pillLabel = () =>
  renderPill().querySelector('button')?.getAttribute('aria-label');

describe('getBridgeStatus', () => {
  it('is open only when every contract reads as not paused', () => {
    expect(getBridgeStatus(NONE_PAUSED, null).overall).toBe('open');
    for (const key of Object.keys(NONE_PAUSED)) {
      const status = getBridgeStatus(
        { ...NONE_PAUSED, [key]: undefined },
        null,
      );
      expect(status.overall).toBe('unknown');
    }
  });

  it('is never open when any contract is paused', () => {
    for (const key of Object.keys(NONE_PAUSED)) {
      const status = getBridgeStatus({ ...NONE_PAUSED, [key]: true }, null);
      expect(status.overall).toBe('partial');
    }
  });

  it('is paused when all four flows are paused, even with the gateway open', () => {
    const status = getBridgeStatus(
      {
        ...NONE_PAUSED,
        portal: true,
        sequencerInterface: true,
        streamX: true,
      },
      null,
    );
    expect(status.overall).toBe('paused');
  });

  it('is partly paused when sequencer deposits stay open', () => {
    expect(
      getBridgeStatus({ ...NONE_PAUSED, portal: true, streamX: true }, null),
    ).toEqual({
      overall: 'partial',
      fuelDeposits: 'paused',
      fuelWithdrawals: 'paused',
      sequencerDeposits: 'open',
      sequencerWithdrawals: 'paused',
    });
  });

  it('keeps deposits open when only portal withdrawals are paused', () => {
    const status = getBridgeStatus(
      { ...NONE_PAUSED, portalWithdrawals: true },
      null,
    );
    expect(status.fuelDeposits).toBe('open');
    expect(status.fuelWithdrawals).toBe('paused');
  });

  it('marks the Fuel bridge partial when only the token gateway is paused', () => {
    const status = getBridgeStatus({ ...NONE_PAUSED, gateway: true }, null);
    expect(status.fuelDeposits).toBe('partial');
    expect(status.fuelWithdrawals).toBe('partial');
  });
});

describe('token pause with an unread portal', () => {
  it('is still reported', () => {
    const status = getBridgeStatus(
      { ...NONE_PAUSED, portal: undefined, gateway: true },
      null,
    );
    expect(status.fuelDeposits).toBe('partial');
    expect(status.fuelWithdrawals).toBe('partial');
    expect(status.overall).toBe('partial');
  });

  it('does not hide a full pause', () => {
    const status = getBridgeStatus(
      { ...NONE_PAUSED, portal: true, gateway: true },
      null,
    );
    expect(status.fuelDeposits).toBe('paused');
  });
});

describe('o2 bridge status', () => {
  const status = (flags: Partial<O2PauseFlags>) =>
    getBridgeStatus(NONE_PAUSED, { ...o2Flags(false), ...flags });

  it.each([
    ['all open', {}, 'open', 'open', 'open'],
    ['fast bridge paused', { fastBridge: true }, 'partial', 'open', 'partial'],
    [
      'registry paused',
      { assetRegistry: true },
      'partial',
      'paused',
      'partial',
    ],
    [
      'fast bridge and registry paused',
      { fastBridge: true, assetRegistry: true },
      'paused',
      'paused',
      'partial',
    ],
    [
      'every messenger paused',
      { messengers: [true, true] },
      'partial',
      'open',
      'partial',
    ],
    [
      'every outpost paused',
      { outposts: [true, true] },
      'open',
      'partial',
      'partial',
    ],
    [
      'one messenger paused, one unread',
      { messengers: [true, undefined] },
      'partial',
      'open',
      'partial',
    ],
    [
      'one outpost unread',
      { outposts: [false, undefined] },
      'open',
      'unknown',
      'unknown',
    ],
    [
      'registry unread',
      { assetRegistry: undefined },
      'unknown',
      'unknown',
      'unknown',
    ],
  ] as const)('%s', (_name, flags, deposits, withdrawals, overall) => {
    const result = status(flags as Partial<O2PauseFlags>);
    expect(result.o2Deposits).toBe(deposits);
    expect(result.o2Withdrawals).toBe(withdrawals);
    expect(result.overall).toBe(overall);
  });

  it('is left out where o2 has no bridge', () => {
    const result = getBridgeStatus(NONE_PAUSED, null);
    expect(result.overall).toBe('open');
    expect(result).not.toHaveProperty('o2Deposits');
  });
});

describe('BridgeStatusPill', () => {
  beforeEach(() => {
    localStorage.clear();
    mockO2 = { data: o2Flags(false) };
    mockBridge = BRIDGE_LOOKUP;
    mockSequencer.SEQUENCER_PROXY = '0xproxy';
  });
  afterEach(() => mockedRead.mockReset());

  it('reads each contract in the order the hook maps the results', () => {
    mockedRead.mockReturnValue({ data: undefined });
    pillLabel();
    const { contracts } = mockedRead.mock.calls[0][0];
    expect(
      contracts.map((c: { address: string; functionName: string }) => [
        c.address,
        c.functionName,
      ]),
    ).toEqual([
      ['0xportal', 'paused'],
      ['0xportal', 'withdrawalsPaused'],
      ['0xgateway', 'paused'],
      ['0xinterface', 'paused'],
      ['0xproxy', 'paused'],
      ['0xstreamx', 'paused'],
    ]);
    expect(contracts.every((c: { chainId: number }) => c.chainId === 1)).toBe(
      true,
    );
  });

  it.each([
    ['Bridge open', Array(6).fill(ok(false))],
    ['Bridge partly paused', Array(6).fill(ok(true))],
    ['Bridge status unknown', Array(6).fill(failed)],
    ['Checking bridge', undefined],
  ])('shows "%s"', (label, data) => {
    mockedRead.mockReturnValue({ data });
    expect(pillLabel()).toBe(label);
  });

  it.each([
    [
      'links the reason when partly paused',
      [ok(true), ...Array(5).fill(ok(false))],
      1,
    ],
    ['shows no reason when open', Array(6).fill(ok(false)), 0],
    ['shows no reason when unknown', undefined, 0],
  ])('%s', (_name, data, links) => {
    mockedRead.mockReturnValue({ data });
    expect(renderPill().querySelectorAll('a')).toHaveLength(links);
  });

  it('stops trusting the last data when a refresh fails', () => {
    mockedRead.mockReturnValue({
      data: Array(6).fill(ok(false)),
      isError: true,
    });
    expect(pillLabel()).toBe('Bridge status unknown');
  });

  it('is paused and links the reason when the o2 bridge is paused too', () => {
    mockO2 = { data: o2Flags(true) };
    mockedRead.mockReturnValue({ data: Array(6).fill(ok(true)) });
    const pill = renderPill();
    expect(pill.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Bridge paused',
    );
    expect(pill.querySelectorAll('a')).toHaveLength(1);
  });

  it('still reads the sequencer when the Fuel bridge lookup fails', () => {
    mockBridge = { isError: true };
    mockedRead.mockReturnValue({ data: [ok(false), ok(false), ok(true)] });
    expect(pillLabel()).toBe('Bridge partly paused');
    const { contracts, query } = mockedRead.mock.calls[0][0];
    expect(query.enabled).toBe(true);
    expect(contracts.map((c: { address: string }) => c.address)).toEqual([
      '0xinterface',
      '0xproxy',
      '0xstreamx',
    ]);
  });

  it('skips a sequencer contract the network does not have', () => {
    mockSequencer.SEQUENCER_PROXY = '0x';
    mockedRead.mockReturnValue({ data: Array(5).fill(ok(false)) });
    expect(pillLabel()).toBe('Bridge open');
    expect(mockedRead.mock.calls[0][0].contracts).toHaveLength(5);
  });

  it('says it is checking while the o2 status loads', () => {
    mockO2 = {};
    mockedRead.mockReturnValue({ data: Array(6).fill(ok(false)) });
    expect(pillLabel()).toBe('Checking bridge');
  });

  it('is unknown when the o2 status failed to refresh', () => {
    mockO2 = { data: o2Flags(false), isError: true };
    mockedRead.mockReturnValue({ data: Array(6).fill(ok(false)) });
    expect(pillLabel()).toBe('Bridge status unknown');
  });

  it('shows the saved status until the first read finishes', () => {
    saveFlags('eth', { ...NONE_PAUSED, portal: true }, Date.now());
    mockedRead.mockReturnValue({});
    expect(pillLabel()).toBe('Bridge partly paused');
    mockedRead.mockReturnValue({ isError: true });
    expect(pillLabel()).toBe('Bridge status unknown');
  });

  it('saves a finished read by contract', () => {
    mockedRead.mockReturnValue({
      data: [...Array(5).fill(ok(false)), ok(true)],
      dataUpdatedAt: Date.now(),
    });
    renderPill();
    expect(loadFlags('eth')).toEqual({ ...NONE_PAUSED, streamX: true });
  });
});

describe('saved flags', () => {
  beforeEach(() => localStorage.clear());

  it('returns what was saved', () => {
    saveFlags('eth', NONE_PAUSED, Date.now());
    saveFlags('o2', o2Flags(true), Date.now());
    expect(loadFlags('eth')).toEqual(NONE_PAUSED);
    expect(loadFlags('o2')).toEqual(o2Flags(true));
  });

  it.each([
    ['older than 5 minutes', -5 * 60_000],
    ['dated in the future', 60_000],
  ])('ignores flags %s', (_name, offset) => {
    saveFlags('eth', NONE_PAUSED, Date.now() + offset);
    expect(loadFlags('eth')).toBeUndefined();
  });

  it('never saves an incomplete read', () => {
    saveFlags('eth', { ...NONE_PAUSED, gateway: undefined }, Date.now());
    saveFlags(
      'o2',
      { ...o2Flags(false), messengers: [false, undefined] },
      Date.now(),
    );
    expect(localStorage).toHaveLength(0);
  });

  it('ignores a corrupted entry', () => {
    saveFlags('eth', NONE_PAUSED, Date.now());
    localStorage.setItem(localStorage.key(0) as string, '{"readAt":');
    expect(loadFlags('eth')).toBeUndefined();
  });
});
