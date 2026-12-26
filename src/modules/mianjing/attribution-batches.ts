import { createHash } from 'node:crypto';

import type { Event, Hit, Span } from './focus-attribution';

export const budget = 480_000;
export const retention = 86_400_000;
export type Batch = {
  keys: string[];
  start: number;
  end: number;
  attempts: number;
  hits?: Hit[];
  error?: string;
};
export type Progress = {
  run: number;
  calls: number;
  batches: Batch[];
  used: string[];
  fallback: boolean;
  selective?: boolean;
  compact?: boolean;
  manifest?: string[];
  last?: boolean;
  uploads: number;
  deadline?: number;
  keepUntil?: number;
  reason?: string;
  retryIds: string[];
  ack?: { digest: string; next?: string };
};
export const initial = (): Progress => ({
  run: 1,
  calls: 0,
  batches: [],
  used: [],
  fallback: false,
  uploads: 0,
  retryIds: [],
});
export function digest(s: string) {
  return createHash('sha256').update(s).digest('hex');
}
// Same wire format as CodexEvidence.turnKey. A renamed thread is still the same turn.
export function turnKey(turn: Event[]) {
  return digest(
    turn
      .map((e) =>
        [
          e.thread,
          e.project,
          e.at,
          e.role,
          digest(e.text),
          ...(e.replyChars === undefined ? [] : [e.replyChars]),
        ].join(':'),
      )
      .join('\n'),
  );
}
export function turns(events: Event[]) {
  const groups: Event[][] = [];
  for (const e of events) {
    if (e.role === 'user') groups.push([e]);
    else if (groups.at(-1)?.[0].thread === e.thread) groups.at(-1)!.push(e);
  }
  return groups;
}

export function partition(
  input: Map<string, Event[]>,
  order: string[],
  availableBytes: number,
  maxTurns = 10,
) {
  const batches: Batch[] = [];
  let bytes = 0;
  for (const key of order) {
    const turn = input.get(key);
    if (!turn) continue;
    const size = Buffer.byteLength(JSON.stringify(turn));
    let b = batches.at(-1);
    if (!b || b.keys.length >= maxTurns || bytes + size > availableBytes) {
      b = { keys: [], start: turn[0].at, end: turn[0].at, attempts: 0 };
      batches.push(b);
      bytes = 0;
    }
    b.keys.push(key);
    b.start = Math.min(b.start, turn[0].at);
    b.end = Math.max(b.end, ...turn.map((e) => e.at));
    bytes += size;
  }
  return batches;
}

export function missing(p: Progress) {
  const done = new Set(p.batches.filter((b) => b.hits).flatMap((b) => b.keys));
  return p.manifest?.filter((k) => !done.has(k)) ?? [];
}

export function coveredSpans(spans: Span[], batches: Batch[]): Span[] {
  // Break continuity across missing evidence, including within a single thread.
  const cuts = batches.filter((b) => !b.hits).flatMap((b) => [b.start, b.end + 1]);
  return spans.flatMap(([l, r]) => {
    const points = [...new Set([l, ...cuts.filter((t) => t > l && t < r), r])].sort(
      (a, b) => a - b,
    );
    return points.slice(1).map((t, i): Span => [points[i], t]);
  });
}

export class AttemptError extends Error {
  constructor(
    reason: string,
    readonly retryAfter = 0,
    readonly permanent = false,
  ) {
    super(reason);
  }
}

// First pass for every batch, then bounded retries. The deadline also includes queue time.
export async function schedule(
  p: Progress,
  signal: AbortSignal,
  attempt: (b: Batch, index: number) => Promise<Hit[]>,
  checkpoint: () => Promise<void>,
  availableAt: () => number = () => 0,
  data?: Map<string, Event[]>,
) {
  const pending = new Map(p.batches.filter((b) => !b.hits && !b.error).map((b) => [b, 0]));
  while (pending.size && !signal.aborted && p.calls < 24 && Date.now() < p.deadline!) {
    const [batch, due] = [...pending].sort(([a, x], [b, y]) => x - y || a.attempts - b.attempts)[0];
    const ready = Math.max(due, availableAt());
    if (!Number.isFinite(ready)) {
      for (const b of pending.keys()) b.error ??= 'provider_error';
      break;
    }
    if (ready > Date.now()) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(ready, p.deadline!) - Date.now());
        signal.addEventListener('abort', done, { once: true });
      });
      continue;
    }
    pending.delete(batch);
    batch.attempts++;
    p.calls++;
    delete batch.error;
    await checkpoint();
    if (Date.now() >= p.deadline! || signal.aborted) break;
    try {
      const hits = await attempt(batch, p.batches.indexOf(batch));
      if (Date.now() >= p.deadline! || signal.aborted) break;
      batch.hits = hits;
    } catch (err) {
      if (!(err instanceof AttemptError)) throw err;
      batch.error = err.message;
      if (!err.permanent && batch.attempts < 4) {
        const due = Date.now() + Math.max(err.retryAfter, 500 * 2 ** (batch.attempts - 1));
        if (
          p.compact &&
          data &&
          batch.keys.length > 10 &&
          ['model_timeout', 'invalid_response', 'oversized'].includes(err.message)
        ) {
          // A large response may time out or get truncated. Each smaller batch
          // inherits the attempt count so no turn exceeds its original budget.
          const parts = partition(data, batch.keys, 90000);
          p.batches.splice(p.batches.indexOf(batch), 1, ...parts);
          for (const part of parts) {
            part.attempts = batch.attempts;
            pending.set(part, due);
          }
        } else pending.set(batch, due);
      }
    }
    await checkpoint();
  }
  for (const b of p.batches)
    if (!b.hits && !b.error) b.error = p.calls >= 24 ? 'call_limit' : 'model_timeout';
}
