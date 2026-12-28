import { IS_FUEL_MAINNET_CHAIN } from '../config';

type PauseNotice = {
  /** Completes "Paused ..." and "Withdrawals are paused ...". */
  reason: string;
  url: string;
};

// Why the mainnet bridges are paused. The contracts only expose a flag, so this
// is written by hand: update it when a pause is announced, and set it to null
// after the bridges reopen so the next pause does not show an old reason.
const MAINNET_NOTICE: PauseNotice | null = {
  reason:
    'as a precaution after the o2 security incident, while an additional security review is carried out.',
  url: 'https://x.com/fuel_network/status/2136463429909258346',
};

export const BRIDGE_PAUSE_NOTICE: PauseNotice | null = IS_FUEL_MAINNET_CHAIN
  ? MAINNET_NOTICE
  : null;
