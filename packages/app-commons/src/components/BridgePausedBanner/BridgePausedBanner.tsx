import { Alert, Link } from '@fuels/ui';
import { IconInfoCircle } from '@tabler/icons-react';
import { useFuelStreamXPaused } from '../../hooks/useFuelStreamXPaused/useFuelStreamXPaused';
import { BRIDGE_PAUSE_NOTICE } from '../../utils/bridgePauseNotice';

export const BridgePausedBanner = () => {
  const isPaused = useFuelStreamXPaused();

  if (!isPaused) return null;

  return (
    <Alert color="orange" size="2" variant="surface" className="mb-4">
      <Alert.Icon>
        <IconInfoCircle size={20} />
      </Alert.Icon>
      <Alert.Text>
        {BRIDGE_PAUSE_NOTICE ? (
          <>
            Withdrawals are paused {BRIDGE_PAUSE_NOTICE.reason}{' '}
            <Link href={BRIDGE_PAUSE_NOTICE.url} isExternal size="2">
              Read the announcement
            </Link>
          </>
        ) : (
          'Withdrawals are temporarily paused. You can finalize them once the bridge reopens.'
        )}
      </Alert.Text>
    </Alert>
  );
};
