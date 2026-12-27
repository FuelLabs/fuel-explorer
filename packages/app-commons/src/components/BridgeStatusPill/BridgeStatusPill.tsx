import { Badge, Box, Flex, Link, Popover, Text } from '@fuels/ui';
import { IS_FUEL_MAINNET_CHAIN } from '../../config';
import { type FlowStatus, useBridgeStatus } from '../../hooks/useBridgeStatus';

import { BRIDGE_PAUSE_NOTICE } from './pauseNotice';

const PILL: Record<
  FlowStatus,
  { state: string; color: 'green' | 'red' | 'orange' | 'gray'; dot: string }
> = {
  open: { state: 'open', color: 'green', dot: 'bg-green-9' },
  paused: { state: 'paused', color: 'red', dot: 'bg-red-9' },
  partial: { state: 'partly paused', color: 'orange', dot: 'bg-orange-9' },
  unknown: {
    state: 'status unknown',
    color: 'gray',
    dot: 'bg-gray-9',
  },
};

const FLOW_LABEL: Record<FlowStatus, string> = {
  open: 'Open',
  paused: 'Paused',
  partial: 'Tokens paused',
  unknown: 'Unknown',
};

function StatusRow({ label, status }: { label: string; status: FlowStatus }) {
  return (
    <Flex justify="between" align="center" gap="4">
      <Text size="2">{label}</Text>
      <Badge color={PILL[status].color} size="1" radius="full">
        {FLOW_LABEL[status]}
      </Badge>
    </Flex>
  );
}

/**
 * `compact` keeps only the dot and "Bridge", for the mobile header. The desktop
 * header does the same between md and lg, where the full label does not fit.
 */
export function BridgeStatusPill({ compact = false }: { compact?: boolean }) {
  const status = useBridgeStatus();
  const { state, color, dot } = PILL[status.overall];
  const showNotice =
    IS_FUEL_MAINNET_CHAIN &&
    (status.overall === 'paused' || status.overall === 'partial');

  return (
    <Popover>
      <Popover.Trigger>
        <button
          type="button"
          aria-label={`Bridge ${state}`}
          className="cursor-pointer"
        >
          <Badge
            color={color}
            size="2"
            radius="full"
            className="h-[28px] !px-[10px] !text-[13px] whitespace-nowrap"
          >
            <Box className={`h-2 w-2 rounded-full ${dot}`} />
            <span>
              Bridge
              {!compact && <span className="md:max-lg:hidden"> {state}</span>}
            </span>
          </Badge>
        </button>
      </Popover.Trigger>
      <Popover.Content className="w-[280px]">
        <Flex direction="column" gap="2">
          <Text size="2" weight="bold">
            Fuel bridge
          </Text>
          <StatusRow label="Deposits" status={status.fuelDeposits} />
          <StatusRow label="Withdrawals" status={status.fuelWithdrawals} />
          <Text size="2" weight="bold" className="mt-2">
            Sequencer bridge (FUEL staking)
          </Text>
          <StatusRow
            label="Deposits and staking"
            status={status.sequencerDeposits}
          />
          <StatusRow
            label="Finalizing withdrawals"
            status={status.sequencerWithdrawals}
          />
          {showNotice && (
            <Box className="mt-2 pt-3 border-t border-border">
              <Text size="2" as="p">
                {BRIDGE_PAUSE_NOTICE.reason}
              </Text>
              <Link href={BRIDGE_PAUSE_NOTICE.url} isExternal size="2">
                Read the announcement
              </Link>
            </Box>
          )}
        </Flex>
      </Popover.Content>
    </Popover>
  );
}
