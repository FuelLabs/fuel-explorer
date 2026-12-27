import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useReadContract } from 'wagmi';
import { BridgePausedBanner } from '../../components/BridgePausedBanner/BridgePausedBanner';
import { useFuelStreamXPaused } from './useFuelStreamXPaused';

jest.mock('wagmi', () => ({ useReadContract: jest.fn() }));
const mockNotice: { current: { reason: string; url: string } | null } = {
  current: null,
};
jest.mock('../../utils/bridgePauseNotice', () => ({
  get BRIDGE_PAUSE_NOTICE() {
    return mockNotice.current;
  },
}));
jest.mock('../../chains/eth', () => ({ ETH_CHAIN: { id: 1 } }));
jest.mock('../../utils/stakingAddresses', () => ({
  CURRENT_NETWORK_CONTRACTS: {
    FUEL_STREAM_X: '0x481aeEB9bdFe08f050d22F0b352356691c4B0b59',
  },
}));
jest.mock('@fuels/ui', () => {
  const Alert = ({ children }: { children: React.ReactNode }) => (
    <div role="alert">{children}</div>
  );
  Alert.Icon = ({ children }: { children: React.ReactNode }) => children;
  Alert.Text = ({ children }: { children: React.ReactNode }) => children;
  const Link = ({ href }: { href: string }) => <a href={href}>link</a>;
  return { Alert, Link };
});

const mockedUseReadContract = useReadContract as jest.Mock;

const render = (ui: React.ReactElement) => {
  const container = document.createElement('div');
  act(() => createRoot(container).render(ui));
  return container;
};

const HookProbe = () => <span>{String(useFuelStreamXPaused())}</span>;

describe('useFuelStreamXPaused', () => {
  afterEach(() => mockedUseReadContract.mockReset());

  it('reads paused() on FuelStreamX and polls every 60 s', () => {
    mockedUseReadContract.mockReturnValue({ data: false });
    render(<HookProbe />);
    expect(mockedUseReadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: '0x481aeEB9bdFe08f050d22F0b352356691c4B0b59',
        functionName: 'paused',
        chainId: 1,
        query: expect.objectContaining({ refetchInterval: 60_000 }),
      }),
    );
  });

  it('shows the reason and its link when paused() returns true', () => {
    mockNotice.current = { reason: 'for a test.', url: 'https://example.com' };
    mockedUseReadContract.mockReturnValue({ data: true });
    const container = render(<BridgePausedBanner />);
    expect(container.textContent).toContain(
      'Withdrawals are paused for a test.',
    );
    expect(container.querySelector('a')?.href).toBe('https://example.com/');
  });

  it('gives no reason when none is set', () => {
    mockNotice.current = null;
    mockedUseReadContract.mockReturnValue({ data: true });
    const container = render(<BridgePausedBanner />);
    expect(container.textContent).toContain('temporarily paused');
    expect(container.querySelector('a')).toBeNull();
  });

  it('hides the banner when paused() returns false', () => {
    mockedUseReadContract.mockReturnValue({ data: false });
    const container = render(<BridgePausedBanner />);
    expect(container.innerHTML).toBe('');
  });

  it('hides the banner when the read fails', () => {
    mockedUseReadContract.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('rpc down'),
    });
    const container = render(<BridgePausedBanner />);
    expect(container.innerHTML).toBe('');
  });

  it('hides the banner while the read is loading', () => {
    mockedUseReadContract.mockReturnValue({ data: undefined, isLoading: true });
    const container = render(<BridgePausedBanner />);
    expect(container.innerHTML).toBe('');
  });
});
