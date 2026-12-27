import { FUEL_CHAIN_NAME } from '../../constants/chainName';
import type { O2PauseFlags, PauseFlags } from './bridgeStatus';

const MAX_AGE_MS = 5 * 60_000;

const isBoolean = (value: unknown) => typeof value === 'boolean';
const isBooleanList = (value: unknown) =>
  Array.isArray(value) && value.length > 0 && value.every(isBoolean);

// Only complete reads are saved. JSON would turn an unread flag into null,
// which must never pass for "not paused".
const isComplete = {
  eth: (data: unknown) => {
    const flags = data as PauseFlags | null | undefined;
    return (
      isBoolean(flags?.portal) &&
      isBoolean(flags?.portalWithdrawals) &&
      isBoolean(flags?.gateway) &&
      isBoolean(flags?.sequencerInterface) &&
      isBoolean(flags?.sequencerProxy) &&
      isBoolean(flags?.streamX)
    );
  },
  o2: (data: unknown) => {
    const flags = data as O2PauseFlags | null | undefined;
    return (
      isBoolean(flags?.fastBridge) &&
      isBoolean(flags?.assetRegistry) &&
      isBooleanList(flags?.messengers) &&
      isBooleanList(flags?.outposts)
    );
  },
};

type Saved = { eth: PauseFlags; o2: O2PauseFlags };

const storageKey = (source: keyof Saved) =>
  `bridge-pause-flags:${FUEL_CHAIN_NAME}:${source}`;

export function saveFlags<S extends keyof Saved>(
  source: S,
  flags: Saved[S] | null | undefined,
  readAt: number,
) {
  if (!isComplete[source](flags)) return;
  try {
    localStorage.setItem(storageKey(source), JSON.stringify({ readAt, flags }));
  } catch {
    // Storage can be full or blocked. The next load just starts empty.
  }
}

export function loadFlags<S extends keyof Saved>(
  source: S,
): Saved[S] | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(source)) ?? '');
    const age = Date.now() - saved.readAt;
    if (!(age >= 0 && age < MAX_AGE_MS)) return undefined;
    return isComplete[source](saved.flags) ? saved.flags : undefined;
  } catch {
    return undefined;
  }
}
