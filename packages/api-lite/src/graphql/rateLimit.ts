import { isIPv6 } from 'node:net';
import { GraphQLError, getOperationAST } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { rootFieldCount } from './rootFieldLimit';

type Visitor = {
  tokens: number;
  at: number;
  asked: number;
  refused: number;
};

type Opts = {
  perMinute: number;
  /** Visitors asking for more than this in a minute are logged, not refused. */
  logAbove: number;
  now?: () => number;
};

/** A token bucket per visitor, holding at most one minute's allowance. */
export class RateLimiter {
  private readonly visitors = new Map<string, Visitor>();
  private readonly now: () => number;

  constructor(private readonly opts: Opts) {
    this.now = opts.now ?? Date.now;
  }

  /** Seconds until `cost` would be allowed, or 0 when it is allowed now. */
  take(key: string, cost: number): number {
    const { perMinute } = this.opts;
    const visitor = this.refill(key);
    visitor.asked += cost;
    // More than a full bucket could never be allowed, however long the wait.
    const price = Math.min(cost, perMinute);
    if (visitor.tokens < price) {
      visitor.refused += cost;
      return Math.ceil(((price - visitor.tokens) * 60) / perMinute);
    }
    visitor.tokens -= price;
    return 0;
  }

  /** Call once a minute: logs the heaviest visitors and forgets idle ones. */
  report(log: (line: string) => void = console.log): void {
    for (const [key, visitor] of this.visitors) {
      if (visitor.asked > this.opts.logAbove)
        log(
          `rate limit: ${key} asked for ${visitor.asked} fields in a minute, ${visitor.refused} refused`,
        );
      if (visitor.asked === 0) this.visitors.delete(key);
      visitor.asked = 0;
      visitor.refused = 0;
    }
  }

  private refill(key: string): Visitor {
    const { perMinute } = this.opts;
    const now = this.now();
    let visitor = this.visitors.get(key);
    if (!visitor) {
      visitor = { tokens: perMinute, at: now, asked: 0, refused: 0 };
      this.visitors.set(key, visitor);
    }
    const earned = ((now - visitor.at) * perMinute) / 60_000;
    visitor.tokens = Math.min(perMinute, visitor.tokens + Math.max(0, earned));
    visitor.at = now;
    return visitor;
  }
}

// Railway's edge overwrites X-Real-IP, so a caller cannot choose it; the other
// forwarding headers can be forged. Without it there is no telling visitors
// apart, and limiting them as one would lock everybody out.
export function visitorKey(headers: Headers): string | null {
  const ip = headers.get('x-real-ip')?.trim();
  if (!ip) return null;
  if (!isIPv6(ip) || ip.includes('.')) return ip;
  // One IPv6 subscriber holds a whole /64.
  const [head, tail] = ip.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(':') : [];
    while (groups.length + after.length < 8) groups.push('0');
    groups.push(...after);
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** Charges a visitor one point per top-level field, each its own lookup. */
export function useRateLimit(limiter: RateLimiter): Plugin {
  return {
    onExecute({ args, setResultAndStopExecution }) {
      const operation = getOperationAST(args.document, args.operationName);
      const request = (args.contextValue as { request?: Request }).request;
      const key = request && visitorKey(request.headers);
      if (!operation || !key) return;
      const wait = limiter.take(key, rootFieldCount(args.document, operation));
      if (wait === 0) return;
      setResultAndStopExecution({
        errors: [
          new GraphQLError(
            `Too many requests, please try again in ${wait} seconds`,
            {
              extensions: {
                code: 'RATE_LIMITED',
                http: { status: 429, headers: { 'retry-after': `${wait}` } },
              },
            },
          ),
        ],
      });
    },
  };
}
