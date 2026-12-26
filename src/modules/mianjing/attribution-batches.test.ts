import { expect, it, vi, afterEach } from 'vitest';
import {
  budget,
  initial,
  partition,
  turnKey,
  schedule,
  AttemptError,
  type Progress,
} from './attribution-batches';
afterEach(() => {
  vi.useRealTimers();
});
function fixture(n: number) {
  const events = Array.from({ length: n }, (_, i) => [
    {
      at: 1 + i,
      thread: 'a'.repeat(64),
      project: 'b'.repeat(64),
      role: 'user' as const,
      label: 'x',
      text: '练习',
    },
  ]);
  const data = new Map(events.map((t) => [turnKey(t), t]));
  return {
    ...initial(),
    deadline: Date.now() + budget,
    batches: partition(data, [...data.keys()], 90000),
  } as Progress;
}
it('45 轮，第一批超时不阻塞其他批次，每批最多四次', async () => {
  vi.useFakeTimers();
  const p = fixture(45);
  const task = schedule(
    p,
    new AbortController().signal,
    async (_, i) => {
      if (!i) throw new AttemptError('model_timeout');
      return [];
    },
    async () => {},
  );
  await vi.runAllTimersAsync();
  await task;
  expect(p.batches.map((b) => b.attempts)).toEqual([4, 1, 1, 1, 1]);
  expect(p.calls).toBe(8);
});
it('480 秒包含排队和限流等待，不重置截止时间', async () => {
  vi.useFakeTimers();
  const p = fixture(15);
  const task = schedule(
    p,
    new AbortController().signal,
    async () => {
      throw new AttemptError('limit', 600000);
    },
    async () => {},
  );
  await vi.runAllTimersAsync();
  await task;
  expect(p.calls).toBe(2);
  expect(Date.now()).toBe(p.deadline);
});
it('优先首次请求，最多调用 24 次', async () => {
  vi.useFakeTimers();
  const p = fixture(250);
  await schedule(
    p,
    new AbortController().signal,
    async () => {
      throw new AttemptError('timeout');
    },
    async () => {},
  );
  expect(p.calls).toBe(24);
  expect(p.batches[24].error).toBe('call_limit');
});

it('精简的 45 轮先合并，超时后拆分并继承尝试次数', async () => {
  vi.useFakeTimers();
  const data = new Map(
    Array.from({ length: 45 }, (_, i) => {
      const turn = [
        { at: i + 1, thread: 't', project: 'p', label: '测试', role: 'user' as const, text: '问' },
      ];
      return [turnKey(turn), turn] as const;
    }),
  );
  const p = {
    ...initial(),
    compact: true,
    deadline: Date.now() + budget,
    batches: partition(data, [...data.keys()], 90000, 48),
  };
  expect(p.batches).toHaveLength(1);
  const calls: number[] = [];
  const task = schedule(
    p,
    new AbortController().signal,
    async (b) => {
      calls.push(b.keys.length);
      if (b.start === 1) throw new AttemptError('model_timeout');
      return [];
    },
    async () => {},
    undefined,
    data,
  );
  await vi.runAllTimersAsync();
  await task;
  expect(calls).toEqual([45, 10, 10, 10, 10, 5, 10, 10]);
  expect(p.batches.map((b) => b.attempts)).toEqual([4, 2, 2, 2, 2]);
  expect(p.batches.flatMap((b) => b.keys)).toEqual([...data.keys()]);
});
