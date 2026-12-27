import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import {
  type PauseFlags,
  getBridgeStatus,
} from '../../hooks/useBridgeStatus/bridgeStatus';
import { BridgePausedBanner } from './BridgePausedBanner';

const mockState: {
  status: unknown;
  notice: { reason: string; url: string } | null;
} = { status: null, notice: null };

jest.mock('../../hooks/useBridgeStatus', () => ({
  useBridgeStatus: () => mockState.status,
}));
jest.mock('../../utils/bridgePauseNotice', () => ({
  get BRIDGE_PAUSE_NOTICE() {
    return mockState.notice;
  },
}));
jest.mock('@fuels/ui', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Alert = Object.assign(Pass, { Icon: Pass, Text: Pass });
  const Link = ({ href }: { href: string }) => <a href={href}>link</a>;
  return { Alert, Link };
});

const OPEN: PauseFlags = {
  portal: false,
  portalWithdrawals: false,
  gateway: false,
  sequencerInterface: false,
  sequencerProxy: false,
  streamX: false,
};

const render = (bridge: 'fuel' | 'sequencer', flags: PauseFlags) => {
  mockState.status = getBridgeStatus(flags, null);
  const container = document.createElement('div');
  act(() =>
    createRoot(container).render(<BridgePausedBanner bridge={bridge} />),
  );
  return container;
};

describe('BridgePausedBanner', () => {
  beforeEach(() => {
    mockState.notice = null;
  });

  it.each([
    ['fuel', { portal: true }, 'Deposits and withdrawals are'],
    ['fuel', { portalWithdrawals: true }, 'Withdrawals are'],
    ['fuel', { gateway: true }, 'Token deposits and token withdrawals are'],
    ['sequencer', { streamX: true }, 'Withdrawals are'],
    ['sequencer', { sequencerProxy: true }, 'Deposits and staking are'],
    [
      'sequencer',
      { sequencerInterface: true, streamX: true },
      'Deposits, staking and withdrawals are',
    ],
  ] as const)('on the %s bridge, %j says "%s"', (bridge, paused, text) => {
    expect(render(bridge, { ...OPEN, ...paused }).textContent).toBe(
      `${text} temporarily paused.`,
    );
  });

  it('ignores a pause on the other bridge', () => {
    expect(render('fuel', { ...OPEN, streamX: true }).innerHTML).toBe('');
    expect(render('sequencer', { ...OPEN, portal: true }).innerHTML).toBe('');
  });

  it('stays hidden when open or when nothing could be read', () => {
    expect(render('fuel', OPEN).innerHTML).toBe('');
    expect(render('fuel', {}).innerHTML).toBe('');
    expect(render('sequencer', {}).innerHTML).toBe('');
  });

  it('links the reason when one is set', () => {
    mockState.notice = { reason: 'for a test.', url: 'https://example.com/' };
    const container = render('fuel', { ...OPEN, portal: true });
    expect(container.textContent).toContain(
      'Deposits and withdrawals are paused for a test.',
    );
    expect(container.querySelector('a')?.href).toBe('https://example.com/');
  });
});
