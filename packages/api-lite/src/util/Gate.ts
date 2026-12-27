import { GraphQLError } from 'graphql';

/**
 * Work refused because the server is saturated: a 503, never a missing block.
 * Keeps GraphQLError's `name`, which is how yoga knows not to mask the message.
 */
export class OverloadedError extends GraphQLError {
  constructor(what: string) {
    super('The explorer is busy, please try again in a moment', {
      extensions: { code: 'OVERLOADED', what, http: { status: 503 } },
    });
  }
}

type Opts = {
  name: string;
  limit: number;
  /** Callers allowed to wait; past this, acquire() throws OverloadedError. */
  maxQueue?: number;
  maxWaitMs?: number;
};

type Waiter = { grant: () => void; timer?: NodeJS.Timeout };

/** A FIFO semaphore with a bounded queue. */
export class Gate {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly opts: Opts) {}

  /** Resolves with a release function that is safe to call more than once. */
  async acquire(): Promise<() => void> {
    if (this.active < this.opts.limit) {
      this.active += 1;
    } else {
      await this.wait();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (!next) {
        this.active -= 1;
        return;
      }
      // The slot passes straight to the next waiter, so `active` is unchanged.
      clearTimeout(next.timer);
      next.grant();
    };
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private wait(): Promise<void> {
    const { name, maxQueue = Number.POSITIVE_INFINITY, maxWaitMs } = this.opts;
    if (this.queue.length >= maxQueue) throw new OverloadedError(name);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { grant: resolve };
      if (maxWaitMs != null) {
        waiter.timer = setTimeout(() => {
          this.queue.splice(this.queue.indexOf(waiter), 1);
          reject(new OverloadedError(name));
        }, maxWaitMs);
      }
      this.queue.push(waiter);
    });
  }
}
