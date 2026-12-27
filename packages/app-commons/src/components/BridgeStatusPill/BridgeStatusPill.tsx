import { Badge, Box, Flex, Popover, Text } from '@fuels/ui';
import { type FlowStatus, useBridgeStatus } from '../../hooks/useBridgeStatus';

const PILL: Record<
  FlowStatus,
  { label: string; color: 'green' | 'red' | 'orange' | 'gray'; dot: string }
> = {
  on: { label: 'Bridge on', color: 'green', dot: 'bg-green-9' },
  paused: { label: 'Bridge off', color: 'red', dot: 'bg-red-9' },
  partial: { label: 'Bridge partly off', color: 'orange', dot: 'bg-orange-9' },
  unknown: {
    label: 'Bridge status unknown',
    color: 'gray',
    dot: 'bg-gray-9',
  },
};

const FLOW_LABEL: Record<FlowStatus, string> = {
  on: 'On',
  paused: 'Off',
  partial: 'ETH only',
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

/** `compact` keeps only the dot and "Bridge", for the mobile header. */
export function BridgeStatusPill({ compact = false }: { compact?: boolean }) {
  const status = useBridgeStatus();
  const { label, color, dot } = PILL[status.overall];

  return (
    <Popover>
      <Popover.Trigger>
        <button type="button" aria-label={label} className="cursor-pointer">
          <Badge
            color={color}
            size="2"
            radius="full"
            className="whitespace-nowrap"
          >
            <Box className={`h-2 w-2 rounded-full ${dot}`} />
            {compact ? 'Bridge' : label}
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
        </Flex>
      </Popover.Content>
    </Popover>
  );
}
