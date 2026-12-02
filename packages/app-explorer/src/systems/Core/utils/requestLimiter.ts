type Task<T> = () => Promise<T>;

type LimiterOptions = {
  concurrency: number;
  minIntervalMs: number;
};

type QueuedTask = {
  start: () => void;
  signal?: AbortSignal;
};

const abortError = () => new DOMException('Aborted', 'AbortError');

export function createRequestLimiter({
  concurrency,
  minIntervalMs,
}: LimiterOptions) {
  let queue: QueuedTask[] = [];
  let running = 0;
  let lastStart = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pump = () => {
    if (timer !== undefined) return;
    while (running < concurrency && queue.length > 0) {
      const wait = lastStart + minIntervalMs - Date.now();
      if (wait > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          pump();
        }, wait);
        return;
      }
      lastStart = Date.now();
      running += 1;
      queue.shift()?.start();
    }
  };

  return function schedule<T>(task: Task<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const entry: QueuedTask = {
        signal,
        start: () => {
          signal?.removeEventListener('abort', onAbort);
          Promise.resolve()
            .then(task)
            .then(resolve, reject)
            .finally(() => {
              running -= 1;
              pump();
            });
        },
      };
      function onAbort() {
        queue = queue.filter((queued) => queued !== entry);
        reject(abortError());
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
      pump();
    });
  };
}
