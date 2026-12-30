import { isAttributionEnabled } from './attribution-feature';
import type { MianjingAttributionJob as Job } from '../../generated/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import { prepareInput } from './attribution-input';
import { complete } from './ai-provider';
import { estimate, v2Prompt } from './attribution-v2';
import { threadReceipt } from './thread-receipt';
import type { Event, Plan } from './focus-attribution';
import {
  budget,
  retention,
  digest,
  turns,
  turnKey,
  missing,
  partition,
  schedule,
  AttemptError,
  coveredSpans,
  type Batch,
  type Progress,
} from './attribution-batches';

const jobs = prisma.mianjingAttributionJob;
export const activeStatuses = ['waiting', 'preparing', 'reading', 'processing'];
type BufferState = {
  data: Map<string, Event[]>;
  events: number;
  bytes: number;
  abort: AbortController;
  idle?: NodeJS.Timeout;
};
// The service has one Node worker. Only sanitized events live here, never in JSON or logs.
const buffers = new Map<string, BufferState>();
export function interrupt(id: string) {
  const state = buffers.get(id);
  if (!state) return;
  clearTimeout(state.idle);
  state.abort.abort();
  state.data.clear();
  buffers.delete(id);
}
const conflict = () => new AppError(409, '本轮分析已变化，请刷新进度');
const stateOf = (job: Job) => job.result as Progress;
const planOf = (job: Job) => job.snapshot as Plan;
const identity = (job: Job) => ({
  id: job.id,
  userId: job.userId,
  requestId: job.requestId,
  deviceId: job.deviceId,
  grant: job.grant,
  device: { aiGrant: job.grant, expiresAt: { gt: new Date() } },
});

function summary(p: Progress) {
  const completed = p.batches.filter((b) => b.hits).length;
  const ranges = p.batches
    .filter((b) => !b.hits && b.error)
    .map((b) => ({
      start: b.start,
      end: b.end,
      error: b.error,
      attempts: b.attempts,
    }));
  return {
    run: p.run,
    completed,
    total: p.batches.length,
    calls: p.calls,
    attempts: Math.max(0, ...p.batches.map((b) => b.attempts)),
    deadline: p.deadline,
    ranges,
    reason: p.reason,
    selective: p.selective,
    incompleteUpload: !p.last,
    missingTurns: p.manifest ? missing(p).length : undefined,
  };
}

function suggestion(job: Job, p: Progress) {
  const plan = planOf(job);
  const hits = p.batches.flatMap((b) => b.hits ?? []);
  if (!hits.length) return null;
  try {
    const result = estimate(hits, coveredSpans(plan.spans, p.batches), plan.selected!);
    return {
      ...result,
      auto: job.status === 'done' && result.auto,
      segments: result.segments.map((s) => ({
        ...s,
        receipt: threadReceipt(job.userId, job.roundId, s.thread),
      })),
      candidates: plan.tasks
        .filter((t) => result.missing.includes(t.id))
        .map(({ id, title, parentTask }) => ({
          id,
          title,
          parentTask: parentTask ?? { id, title },
        })),
      used: p.used,
      fallback: p.fallback,
      legacy: plan.legacy,
      draftVersion: plan.draftVersion,
    };
  } catch (e) {
    if (e instanceof AppError && e.statusCode === 422) return null;
    throw e;
  }
}

function terminal(job: Job, p: Progress) {
  if (!p.keepUntil) p.keepUntil = Date.now() + retention;
  const complete = p.last && !p.reason && !missing(p).length && p.batches.every((b) => b.hits);
  const usable = isAttributionEnabled() ? suggestion(job, p) : null;
  if (!usable && !p.reason) p.reason = p.batches.find((b) => b.error)?.error ?? 'empty';
  return {
    status: usable ? (complete ? 'done' : 'partial') : 'failed',
    ticket: null,
    result: p,
    expiresAt: new Date(p.keepUntil),
  };
}

export function present(job: Job, detail = true) {
  const p = stateOf(job);
  if (!p?.run) return null;
  const plan = planOf(job);
  const ended = !activeStatuses.includes(job.status);
  return {
    jobId: job.id,
    roundId: job.roundId,
    status: job.status,
    run: p.run,
    expiresAt: +job.expiresAt,
    ...(detail && {
      progress: summary(p),
      result: ended ? suggestion(job, p) : null,
      fromMs: plan.fromMs,
      toMs: plan.toMs,
      elapsedMs: plan.elapsedMs,
      selected: plan.selected,
      canRetry:
        ended && job.status !== 'done' && (!!missing(p).length || (!p.selective && !p.last)),
    }),
  };
}

export async function retry(userId: number, id: string, run: number, requestId: string) {
  const job = await jobs.findFirst({ where: { id, userId, expiresAt: { gt: new Date() } } });
  if (!job || !stateOf(job)?.run) throw conflict();
  const p = stateOf(job);
  if (p.retryIds.includes(requestId) || (run + 1 === p.run && activeStatuses.includes(job.status)))
    return;
  if (p.run !== run || !present(job)?.canRetry || !p.keepUntil) throw conflict();
  const session = await prisma.mianjingFocusSession.findFirst({
    where: { userId, roundId: job.roundId, revision: job.revision, endedAt: { not: null } },
  });
  if (!session) throw conflict();
  p.run++;
  p.calls = 0;
  p.uploads = 0;
  p.retryIds.push(requestId);
  delete p.deadline;
  delete p.reason;
  delete p.ack;
  for (const b of p.batches)
    if (!b.hits) {
      delete b.error;
      b.attempts = 0;
    }
  const saved = await jobs.updateMany({
    where: { ...identity(job), status: job.status, expiresAt: { gt: new Date() } },
    data: {
      requestId,
      status: 'waiting',
      ticket: null,
      result: p,
      expiresAt: new Date(Math.min(p.keepUntil, Date.now() + 15_000)),
    },
  });
  if (!saved.count) {
    const other = await jobs.findFirst({ where: { id, userId } });
    if (!other || stateOf(other)?.run !== run + 1) throw conflict();
  }
}

async function processBatches(job: Job, p: Progress, buf: BufferState) {
  const plan = planOf(job);
  const signal = buf.abort.signal;
  const checkpoint = async () => {
    if (signal.aborted) throw conflict();
    const wrote = await jobs.updateMany({
      where: { ...identity(job), status: 'processing', expiresAt: { gt: new Date() } },
      data: { result: p },
    });
    if (!wrote.count) throw conflict();
  };
  const blocked = new Map<number, number>();
  const availableAt = () => Math.min(...plan.configs.map((_, i) => blocked.get(i) ?? 0));
  const attempt = async (b: Batch, index: number) => {
    const events = b.keys.flatMap((k) => buf.data.get(k) ?? []);
    const earlier = p.batches.slice(0, index);
    const history = earlier
      .slice(earlier.map((v) => !!v.hits).lastIndexOf(false) + 1)
      .flatMap((v) => v.hits ?? []);
    const preparing = performance.now();
    const { input, parse } = await prepareInput({ userId: job.userId }, plan, events, {
      hits: history,
    });
    const prepareMs = Math.round(performance.now() - preparing);
    const bytes = Buffer.byteLength(input);
    if (bytes > 160000) throw new AttemptError('oversized', 0, !p.compact || b.keys.length <= 10);
    for (let i = 0; i < plan.configs.length; i++) {
      const slot = (b.attempts - 1 + i) % plan.configs.length;
      if ((blocked.get(slot) ?? 0) > Date.now()) continue;
      const row = await prisma.mianjingAiConfig.findFirst({
        where: { ...plan.configs[slot], userId: job.userId, approved: true, enabled: true },
      });
      if (!row) {
        blocked.set(slot, Infinity);
        continue;
      }
      const started = Date.now();
      if (started >= p.deadline! || signal.aborted) throw conflict();
      const timeout = AbortSignal.timeout(Math.min(78000, p.deadline! - started));
      const modelStarted = performance.now();
      let reason = 'ok';
      try {
        const output = await complete(row, v2Prompt, input, AbortSignal.any([signal, timeout]));
        if (timeout.aborted) throw new Error();
        const hits = parse(output);
        if (!p.used.includes(row.model)) p.used.push(row.model);
        if (slot > 0) p.fallback = true;
        return hits;
      } catch (e) {
        const provider = e as { providerStatus?: number; retryAfter?: number; code?: string };
        const status = provider.providerStatus;
        const permanent = !!status && [400, 401, 402, 403, 404, 405].includes(status);
        reason =
          timeout.aborted || provider.code === 'ETIMEDOUT' || status === 408 || status === 504
            ? 'model_timeout'
            : status === 413
              ? 'oversized'
              : status === 429
                ? 'rate_limit'
                : status === 401
                  ? 'invalid_key'
                  : status === 402
                    ? 'quota'
                    : e instanceof AppError
                      ? 'provider_error'
                      : provider.code
                        ? 'connection_error'
                        : 'invalid_response';
        if (permanent || provider.retryAfter)
          blocked.set(slot, permanent ? Infinity : Date.now() + provider.retryAfter!);
        const next = availableAt();
        throw new AttemptError(reason, Math.max(0, next - Date.now()), next === Infinity);
      } finally {
        console.info('focus-analysis', {
          job: job.id,
          batch: index + 1,
          attempt: b.attempts,
          slot,
          bytes,
          prepareMs,
          modelMs: Math.round(performance.now() - modelStarted),
          ms: Date.now() - started,
          reason,
        });
      }
    }
    const earliest = Math.min(...blocked.values());
    throw new AttemptError(
      'provider_error',
      Math.max(0, earliest - Date.now()),
      earliest === Infinity,
    );
  };
  await schedule(p, signal, attempt, checkpoint, availableAt, buf.data);
}

async function start(job: Job, p: Progress, buf: BufferState, interrupted = false) {
  if (buffers.get(job.id) !== buf) return;
  clearTimeout(buf.idle);
  const covered = new Set(p.batches.flatMap((b) => b.keys));
  const order = (p.manifest ?? []).filter((k) => !covered.has(k));
  p.batches.push(
    ...partition(
      buf.data,
      order,
      Math.min(90000, 158000 - Buffer.byteLength(JSON.stringify(planOf(job).tasks))),
      p.compact ? 48 : 10,
    ),
  );
  if ((interrupted || !p.last) && !p.reason) p.reason = 'upload_incomplete';
  for (const b of p.batches) {
    if (!b.hits && b.keys.some((k) => !buf.data.has(k))) b.error = 'missing';
  }
  const where = { ...identity(job), status: 'processing' };
  try {
    const claimed = await jobs.updateMany({
      where: { ...identity(job), ticket: job.ticket, status: 'reading' },
      data: { ticket: null, status: 'processing', result: p },
    });
    if (!claimed.count) return;
    const monitor = setInterval(() => {
      void jobs
        .count({ where })
        .then((n) => {
          if (!n && buffers.get(job.id) === buf) interrupt(job.id);
        })
        .catch(() => buf.abort.abort());
    }, 1500);
    monitor.unref();
    try {
      await processBatches(job, p, buf);
    } catch {
      if (buf.abort.signal.aborted) return;
      p.reason = Date.now() >= p.deadline! ? 'model_timeout' : 'interrupted';
    } finally {
      clearInterval(monitor);
    }
    if (!buf.abort.signal.aborted) await jobs.updateMany({ where, data: terminal(job, p) });
  } finally {
    if (buffers.get(job.id) === buf) interrupt(job.id);
  }
}

type Upload = {
  ticket: string;
  last: boolean;
  events: Event[];
  manifest?: string[];
  failed?: boolean;
};
export async function receive(job: Job, device: { id: string }, body: Upload) {
  const p = stateOf(job),
    plan = planOf(job);
  const packet = JSON.stringify(body);
  const receipt = digest(packet);
  if (p.ack?.digest === receipt) return p.ack.next ? { ticket: p.ack.next } : {};
  if (
    job.ticket !== body.ticket ||
    !['reading', 'preparing'].includes(job.status) ||
    job.deviceId !== device.id ||
    p.uploads >= 16
  )
    throw conflict();
  const known = buffers.get(job.id);
  if (known && known.events === 0 && !p.uploads) throw conflict();
  if (!known && buffers.size >= 8) throw new AppError(503, '分析队列已满，请稍后重试');
  if (!known && p.uploads) throw conflict();
  const buf: BufferState = known ?? {
    data: new Map(),
    events: 0,
    bytes: 0,
    abort: new AbortController(),
  };
  if (
    buf.bytes + Buffer.byteLength(packet) > 3000000 ||
    buf.events + body.events.length > 4000 ||
    body.events.some((e) => !plan.spans.some(([l, r]) => e.at >= l && e.at < r))
  )
    throw conflict();
  if (body.manifest) {
    if (
      !p.selective ||
      p.run !== 1 ||
      p.uploads ||
      new Set(body.manifest).size !== body.manifest.length
    )
      throw conflict();
    p.manifest = body.manifest;
  }
  if (p.selective && !p.manifest && !body.failed) throw conflict();
  const expected = new Set(missing(p));
  if (p.compact) {
    let question: Event | undefined;
    for (const e of body.events) {
      if (e.role === 'user') {
        if (e.replyChars !== undefined || Array.from(e.text).length > 4010) throw conflict();
        question = e;
      } else {
        if (
          !question ||
          e.thread !== question.thread ||
          e.project !== question.project ||
          e.at < question.at ||
          !e.replyChars ||
          Array.from(e.text).length > 100
        )
          throw conflict();
        question = undefined;
      }
    }
  } else if (body.events.some((e) => e.replyChars !== undefined)) throw conflict();
  const incoming = new Map<string, Event[]>();
  for (const turn of turns(body.events)) {
    const key = turnKey(turn);
    if (p.selective && !expected.has(key)) throw conflict();
    if (!p.selective && (p.run === 1 || !p.last)) {
      p.manifest ??= [];
      if (!p.manifest.includes(key)) {
        p.manifest.push(key);
        expected.add(key);
      }
    }
    if (!expected.has(key)) continue;
    if (incoming.has(key) || buf.data.has(key)) throw conflict();
    incoming.set(key, turn);
  }
  p.deadline ??= Math.min(Date.now() + budget, p.keepUntil ?? Infinity);
  if (Date.now() >= p.deadline) throw conflict();
  const next = body.last || body.failed ? null : crypto.randomUUID();
  p.uploads++;
  p.ack = { digest: receipt, ...(next && { next }) };
  if (body.failed) p.reason = 'incompatible';
  else if (body.last) {
    p.last = true;
    if ([...expected].some((k) => !buf.data.has(k) && !incoming.has(k))) p.reason = 'missing';
  }
  // Reserve capacity before awaiting the ticket compare-and-swap.
  if (!known) buffers.set(job.id, buf);
  const updated = await jobs
    .updateMany({
      where: {
        ...identity(job),
        status: job.status,
        ticket: body.ticket,
        expiresAt: { gt: new Date() },
      },
      data: { status: 'reading', ticket: next, result: p, expiresAt: new Date(p.deadline) },
    })
    .catch((e) => {
      if (!known && buffers.get(job.id) === buf) interrupt(job.id);
      throw e;
    });
  if (!updated.count) {
    if (!known && buffers.get(job.id) === buf) interrupt(job.id);
    throw conflict();
  }
  clearTimeout(buf.idle);
  buf.events += body.events.length;
  buf.bytes += Buffer.byteLength(packet);
  for (const [key, value] of incoming) buf.data.set(key, value);
  // If the 1.4 client drops mid-transfer, still classify the received prefix.
  buf.idle = setTimeout(
    () => {
      void start({ ...job, ticket: next }, p, buf, !!next).catch(() =>
        console.warn('focus-analysis interrupted', job.id),
      );
    },
    next ? Math.min(30000, Math.max(0, p.deadline - Date.now())) : 0,
  );
  buf.idle.unref();
  return next ? { ticket: next } : {};
}

// An interrupted process has no transcript to resume. Retain its checkpoints
// and require the original device to provide only the unfinished evidence.
export async function expire(job: Job) {
  const p = stateOf(job);
  if (!p?.run || !activeStatuses.includes(job.status) || (p.keepUntil && p.keepUntil <= Date.now()))
    return;
  p.reason =
    job.status === 'waiting'
      ? 'offline'
      : job.status === 'preparing'
        ? 'index_timeout'
        : job.status === 'reading'
          ? 'upload_incomplete'
          : 'model_timeout';
  const saved = await jobs.updateMany({
    where: { id: job.id, requestId: job.requestId, status: job.status, expiresAt: job.expiresAt },
    data: terminal(job, p),
  });
  if (saved.count) interrupt(job.id);
}
export async function recover() {
  // Recover from a restart once the persisted checkpoint has lost its memory buffer.
  const orphaned = await jobs.findMany({
    where: { status: { in: ['reading', 'processing'] }, result: { path: ['run'], gt: 0 } },
    take: 100,
  });
  for (const job of orphaned) {
    if (buffers.has(job.id) || !stateOf(job).uploads) continue;
    const state = stateOf(job);
    state.reason = 'interrupted';
    for (const batch of state.batches) if (!batch.hits) batch.error = 'interrupted';
    await jobs.updateMany({
      where: { ...identity(job), status: job.status, ticket: job.ticket },
      data: terminal(job, state),
    });
  }
  await cleanExpiredJobs();
}

// Retain the original expiry policy even when no work can be claimed.
export async function cleanExpiredJobs() {
  const expired = await jobs.findMany({ where: { expiresAt: { lte: new Date() } }, take: 100 });
  for (const job of expired) {
    if (
      stateOf(job)?.run &&
      activeStatuses.includes(job.status) &&
      (stateOf(job).keepUntil ?? Infinity) > Date.now()
    )
      await expire(job);
    else
      await jobs.deleteMany({
        where: { id: job.id, expiresAt: job.expiresAt, status: job.status },
      });
  }
}
