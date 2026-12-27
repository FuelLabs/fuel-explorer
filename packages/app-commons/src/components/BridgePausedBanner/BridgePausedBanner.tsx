import { Alert, Link } from '@fuels/ui';
import { IconInfoCircle } from '@tabler/icons-react';
import {
  type BridgeStatus,
  type FlowStatus,
  useBridgeStatus,
} from '../../hooks/useBridgeStatus';
import { BRIDGE_PAUSE_NOTICE } from '../../utils/bridgePauseNotice';

type Bridge = 'fuel' | 'sequencer';

function pausedActions(status: BridgeStatus, bridge: Bridge): string[] {
  if (bridge === 'sequencer') {
    return [
      ...(status.sequencerDeposits === 'paused' ? ['deposits', 'staking'] : []),
      ...(status.sequencerWithdrawals === 'paused' ? ['withdrawals'] : []),
    ];
  }
  const name = (action: string, flow: FlowStatus) => {
    if (flow === 'paused') return [action];
    return flow === 'partial' ? [`token ${action}`] : [];
  };
  return [
    ...name('deposits', status.fuelDeposits),
    ...name('withdrawals', status.fuelWithdrawals),
  ];
}

function toSubject(actions: string[]): string {
  const list = [actions.slice(0, -1).join(', '), ...actions.slice(-1)]
    .filter(Boolean)
    .join(' and ');
  return list.charAt(0).toUpperCase() + list.slice(1);
}

export const BridgePausedBanner = ({ bridge }: { bridge: Bridge }) => {
  const actions = pausedActions(useBridgeStatus(), bridge);

  if (!actions.length) return null;

  const subject = toSubject(actions);

  return (
    <Alert color="orange" size="2" variant="surface" className="mb-4">
      <Alert.Icon>
        <IconInfoCircle size={20} />
      </Alert.Icon>
      <Alert.Text>
        {BRIDGE_PAUSE_NOTICE ? (
          <>
            {subject} are paused {BRIDGE_PAUSE_NOTICE.reason}{' '}
            <Link href={BRIDGE_PAUSE_NOTICE.url} isExternal size="2">
              Read the announcement
            </Link>
          </>
        ) : (
          `${subject} are temporarily paused.`
        )}
      </Alert.Text>
    </Alert>
  );
};
