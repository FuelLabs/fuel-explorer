import { createRequestLimiter } from './requestLimiter';

const deferred = () => {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('createRequestLimiter', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('never runs more than `concurrency` tasks at once', async () => {
    const schedule = createRequestLimiter({ concurrency: 2, minIntervalMs: 0 });
    const tasks = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const results = tasks.map((t, i) =>
      schedule(() => {
        started.push(i);
        return t.promise;
      }),
    );

    await flush();
    expect(started).toEqual([0, 1]);
    tasks[0].resolve('a');
    await results[0];
    await flush();
    expect(started).toEqual([0, 1, 2]);

    tasks[1].resolve('b');
    tasks[2].resolve('c');
    await expect(Promise.all(results)).resolves.toEqual(['a', 'b', 'c']);
  });

  it('spaces task starts by `minIntervalMs`', async () => {
    const schedule = createRequestLimiter({
      concurrency: 10,
      minIntervalMs: 100,
    });
    const started: number[] = [];
    for (let i = 0; i < 3; i++) {
      schedule(async () => {
        started.push(i);
      });
    }

    await flush();
    expect(started).toEqual([0]);
    jest.advanceTimersByTime(100);
    await flush();
    expect(started).toEqual([0, 1]);
    jest.advanceTimersByTime(100);
    await flush();
    expect(started).toEqual([0, 1, 2]);
  });

  it('propagates rejections and keeps going', async () => {
    const schedule = createRequestLimiter({ concurrency: 1, minIntervalMs: 0 });
    const failed = schedule(() => Promise.reject(new Error('boom')));
    const ok = schedule(async () => 'ok');
    await expect(failed).rejects.toThrow('boom');
    await expect(ok).resolves.toBe('ok');
  });

  it('drops a queued task whose signal aborts', async () => {
    const schedule = createRequestLimiter({ concurrency: 1, minIntervalMs: 0 });
    const first = deferred();
    schedule(() => first.promise);
    const controller = new AbortController();
    const ran = jest.fn(async () => 'x');
    const dropped = schedule(ran, controller.signal);

    controller.abort();
    await expect(dropped).rejects.toMatchObject({ name: 'AbortError' });
    first.resolve('a');
    await first.promise;
    await Promise.resolve();
    expect(ran).not.toHaveBeenCalled();
  });

  it('rejects an already-aborted signal without queueing', async () => {
    const schedule = createRequestLimiter({ concurrency: 1, minIntervalMs: 0 });
    const controller = new AbortController();
    controller.abort();
    const ran = jest.fn(async () => 'x');
    await expect(schedule(ran, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(ran).not.toHaveBeenCalled();
  });

  it('frees the slot when a task throws synchronously', async () => {
    const schedule = createRequestLimiter({ concurrency: 1, minIntervalMs: 0 });
    const failed = schedule((() => {
      throw new Error('sync');
    }) as () => Promise<string>);
    await expect(failed).rejects.toThrow('sync');
    await expect(schedule(async () => 'ok')).resolves.toBe('ok');
  });
});
