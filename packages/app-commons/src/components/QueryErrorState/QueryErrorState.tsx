import { Alert, Button, HStack, Text, VStack } from '@fuels/ui';
import { IconAlertTriangle, IconRefresh } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { ApiError, getErrorStatus, getRetryWaitMs } from '../../utils/apiError';

export type QueryErrorStateProps = {
  /** What failed, e.g. "Couldn't load account balances". */
  title: string;
  error: unknown;
  onRetry?: () => void;
  isRetrying?: boolean;
  className?: string;
};

const MAX_DETAIL_LENGTH = 160;

export function getQueryErrorDescription(error: unknown): string {
  const status = getErrorStatus(error);
  if (status === 429) {
    return 'Too many requests right now. Wait a few seconds and try again.';
  }
  if (status === 404) {
    return "We couldn't find this data. It may not be indexed yet, so try again in a moment.";
  }
  if (status === 504) {
    return 'The server is taking too long to respond. Please try again in a moment.';
  }
  if (status !== undefined && status >= 500) {
    return 'The server is having trouble right now. Please try again in a moment.';
  }
  return 'Something went wrong while loading this data. Please try again.';
}

export function getQueryErrorDetail(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const status = getErrorStatus(error);
  if (status === 429 || status === 404 || (status ?? 0) >= 500) {
    return undefined;
  }
  const message = error.message.trim();
  if (!message || message.length > MAX_DETAIL_LENGTH || /[{}]/.test(message)) {
    return undefined;
  }
  return message;
}

function useRetryCountdown(error: unknown): number {
  const [waitMs, setWaitMs] = useState(() => getRetryWaitMs(error));

  useEffect(() => {
    setWaitMs(getRetryWaitMs(error));
    if (getRetryWaitMs(error) <= 0) return;
    const timer = setInterval(() => {
      const next = getRetryWaitMs(error);
      setWaitMs(next);
      if (next <= 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [error]);

  return Math.ceil(waitMs / 1000);
}

export function QueryErrorState({
  title,
  error,
  onRetry,
  isRetrying,
  className,
}: QueryErrorStateProps) {
  const secondsLeft = useRetryCountdown(error);
  const detail = getQueryErrorDetail(error);
  const isWaiting = secondsLeft > 0;

  return (
    <Alert
      role="alert"
      variant="soft"
      color="red"
      size="3"
      className={className ?? 'my-6'}
    >
      <Alert.Icon>
        <IconAlertTriangle size={20} />
      </Alert.Icon>
      <VStack gap="2" className="min-w-0">
        <Text weight="medium" size="3" className="text-gray-12">
          {title}
        </Text>
        <Text size="2" className="text-gray-11">
          {getQueryErrorDescription(error)}
        </Text>
        {detail && (
          <Text size="1" className="text-gray-10 break-words">
            {detail}
          </Text>
        )}
        {onRetry && (
          <HStack>
            <Button
              size="2"
              variant="soft"
              color="gray"
              leftIcon={IconRefresh}
              disabled={isWaiting || isRetrying}
              onClick={onRetry}
            >
              {isWaiting ? `Try again in ${secondsLeft}s` : 'Try again'}
            </Button>
          </HStack>
        )}
      </VStack>
    </Alert>
  );
}
