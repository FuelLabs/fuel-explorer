import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { ApiError } from '../../utils/apiError';
import { QueryErrorState } from './QueryErrorState';

jest.mock('@fuels/ui', () => {
  const Pass = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Alert = ({ children }: { children: React.ReactNode }) => (
    <div role="alert">{children}</div>
  );
  Alert.Icon = Pass;
  Alert.Text = Pass;
  const Button = ({
    children,
    disabled,
    onClick,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
  return { Alert, Button, HStack: Pass, Text: Pass, VStack: Pass };
});

const render = (ui: React.ReactElement) => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return { container, root };
};

// The ClientError message graphql-request 6.1.0 builds for an nginx 429.
const RAW_CLIENT_ERROR_MESSAGE = `GraphQL Error (Code: 429): ${JSON.stringify({
  response: { error: '<html>429 Too Many Requests</html>', status: 429 },
  request: { query: 'query balances { balances { nodes { amount } } }' },
})}`;

describe('QueryErrorState', () => {
  afterEach(() => {
    jest.useRealTimers();
    document.body.innerHTML = '';
  });

  it('shows friendly copy and never the raw error message', () => {
    const { container } = render(
      <QueryErrorState
        title="Couldn't load account balances"
        error={new Error(RAW_CLIENT_ERROR_MESSAGE)}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain("Couldn't load account balances");
    expect(text).toContain('Something went wrong while loading this data');
    expect(text).not.toContain('{');
    expect(text).not.toContain('query balances');
  });

  it('explains a 429 and a 504', () => {
    const { container } = render(
      <QueryErrorState title="T" error={new ApiError(429, 'x')} />,
    );
    expect(container.textContent).toContain('Too many requests right now');

    const { container: c2 } = render(
      <QueryErrorState title="T" error={new ApiError(504, 'x')} />,
    );
    expect(c2.textContent).toContain('taking too long to respond');
  });

  it('shows a short ApiError message as detail', () => {
    const { container } = render(
      <QueryErrorState
        title="T"
        error={new ApiError(200, 'Invalid address')}
      />,
    );
    expect(container.textContent).toContain('Invalid address');
  });

  it('calls onRetry when Try again is clicked', () => {
    const onRetry = jest.fn();
    const { container } = render(
      <QueryErrorState
        title="T"
        error={new ApiError(500, 'x')}
        onRetry={onRetry}
      />,
    );
    const button = container.querySelector('button') as HTMLButtonElement;
    expect(button.textContent).toBe('Try again');
    expect(button.disabled).toBe(false);
    act(() => button.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables Try again while retrying', () => {
    const { container } = render(
      <QueryErrorState
        title="T"
        error={new ApiError(500, 'x')}
        onRetry={jest.fn()}
        isRetrying
      />,
    );
    expect(container.querySelector('button')?.disabled).toBe(true);
  });

  it('waits out Retry-After before allowing a retry', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-02T13:00:00Z'));
    const onRetry = jest.fn();
    const error = new ApiError(429, 'x', { retryAfterMs: 3000 });
    const { container } = render(
      <QueryErrorState title="T" error={error} onRetry={onRetry} />,
    );
    const button = () => container.querySelector('button') as HTMLButtonElement;

    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('Try again in 3s');
    act(() => button().click());
    expect(onRetry).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(3000);
    });
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe('Try again');
    act(() => button().click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
