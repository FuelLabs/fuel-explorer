import { Badge, Box, Flex, Link, Popover, Text } from '@fuels/ui';
import { type FlowStatus, useBridgeStatus } from '../../hooks/useBridgeStatus';
import { BRIDGE_PAUSE_NOTICE } from '../../utils/bridgePauseNotice';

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
  partial: 'Partly paused',
  unknown: 'Unknown',
};

function StatusRow({
  label,
  status,
  partialLabel = FLOW_LABEL.partial,
}: { label: string; status: FlowStatus; partialLabel?: string }) {
  return (
    <Flex justify="between" align="center" gap="4">
      <Text size="2">{label}</Text>
      <Badge color={PILL[status].color} size="1" radius="full">
        {status === 'partial' ? partialLabel : FLOW_LABEL[status]}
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
  const notice =
    status.overall === 'paused' || status.overall === 'partial'
      ? BRIDGE_PAUSE_NOTICE
      : null;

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
          <StatusRow
            label="Deposits"
            status={status.fuelDeposits}
            partialLabel="Tokens paused"
          />
          <StatusRow
            label="Withdrawals"
            status={status.fuelWithdrawals}
            partialLabel="Tokens paused"
          />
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
          {status.o2Deposits && status.o2Withdrawals && (
            <>
              <Text size="2" weight="bold" className="mt-2">
                o2 bridge
              </Text>
              <StatusRow label="Deposits" status={status.o2Deposits} />
              <StatusRow label="Withdrawals" status={status.o2Withdrawals} />
            </>
          )}
          {notice && (
            <Box className="mt-2 pt-3 border-t border-border">
              <Text size="2" as="p">
                Paused {notice.reason}
              </Text>
              <Link href={notice.url} isExternal size="2">
                Read the announcement
              </Link>
            </Box>
          )}
        </Flex>
      </Popover.Content>
    </Popover>
  );
}
