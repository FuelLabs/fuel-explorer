import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useReadContracts } from 'wagmi';
import { BridgeStatusPill } from '../../components/BridgeStatusPill/BridgeStatusPill';
import { type PauseFlags, getBridgeStatus } from './bridgeStatus';

jest.mock('wagmi', () => ({ useReadContracts: jest.fn() }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: { FuelMessagePortal: '0xportal', FuelERC20GatewayV4: '0xgateway' },
  }),
}));
jest.mock('../../utils/bridgePauseNotice', () => ({
  BRIDGE_PAUSE_NOTICE: { reason: 'for a test.', url: 'https://example.com' },
}));
jest.mock('../../chains/eth', () => ({ ETH_CHAIN: { id: 1 } }));
jest.mock('../../utils/contractIds', () => ({
  getBridgeSolidityContracts: jest.fn(),
}));
jest.mock('../../utils/stakingAddresses', () => ({
  CURRENT_NETWORK_CONTRACTS: {
    SEQUENCER_INTERFACE: '0xinterface',
    SEQUENCER_PROXY: '0xproxy',
    FUEL_STREAM_X: '0xstreamx',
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
    expect(getBridgeStatus(NONE_PAUSED).overall).toBe('open');
    for (const key of Object.keys(NONE_PAUSED)) {
      const status = getBridgeStatus({ ...NONE_PAUSED, [key]: undefined });
      expect(status.overall).toBe('unknown');
    }
  });

  it('is never open when any contract is paused', () => {
    for (const key of Object.keys(NONE_PAUSED)) {
      const status = getBridgeStatus({ ...NONE_PAUSED, [key]: true });
      expect(status.overall).toBe('partial');
    }
  });

  it('is paused when all four flows are paused, even with the gateway open', () => {
    const status = getBridgeStatus({
      ...NONE_PAUSED,
      portal: true,
      sequencerInterface: true,
      streamX: true,
    });
    expect(status.overall).toBe('paused');
  });

  it('is partly paused when sequencer deposits stay open', () => {
    expect(
      getBridgeStatus({ ...NONE_PAUSED, portal: true, streamX: true }),
    ).toEqual({
      overall: 'partial',
      fuelDeposits: 'paused',
      fuelWithdrawals: 'paused',
      sequencerDeposits: 'open',
      sequencerWithdrawals: 'paused',
    });
  });

  it('keeps deposits open when only portal withdrawals are paused', () => {
    const status = getBridgeStatus({ ...NONE_PAUSED, portalWithdrawals: true });
    expect(status.fuelDeposits).toBe('open');
    expect(status.fuelWithdrawals).toBe('paused');
  });

  it('marks the Fuel bridge partial when only the token gateway is paused', () => {
    const status = getBridgeStatus({ ...NONE_PAUSED, gateway: true });
    expect(status.fuelDeposits).toBe('partial');
    expect(status.fuelWithdrawals).toBe('partial');
  });
});

describe('BridgeStatusPill', () => {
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
    ['Bridge paused', Array(6).fill(ok(true))],
    ['Bridge status unknown', Array(6).fill(failed)],
    ['Bridge status unknown', undefined],
  ])('shows "%s"', (label, data) => {
    mockedRead.mockReturnValue({ data });
    expect(pillLabel()).toBe(label);
  });

  it.each([
    ['links the reason when all is paused', Array(6).fill(ok(true)), 1],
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
});
