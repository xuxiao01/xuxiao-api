import { randomUUID } from 'node:crypto';
import { Prisma, type MianjingFocusSession } from '../../generated/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import { recordView, rewardCode, write } from './personal.service';
import type { SessionAction } from './focus-session.schema';

const minuteMs = 60_000;
const statsTimeZone = 'Asia/Shanghai';
type Task = { id: string; title: string };
type Snapshot = { items: Task[]; parentTask?: Task };
type State = MianjingFocusSession;
type Phase = 'idle' | 'running' | 'paused' | 'review';
type Reader = Pick<Prisma.TransactionClient, 'mianjingFocusTask'>;
const idleRound = {
  roundId: null, openedAt: null, runningSince: null, endedAt: null, elapsedMs: 0n,
};
function empty(userId: number): State {
  return {
    ...idleRound, userId, revision: 0, mode: 'count-up', minutes: 25,
    selectedTaskId: null, excludedSubtaskIds: [], taskSnapshot: null,
  };
}

function phase(session: State): Phase {
  if (!session.roundId) return 'idle';
  if (session.endedAt) return 'review';
  return session.runningSince ? 'running' : 'paused';
}

function tally(session: State, now: Date) {
  const runningMs = session.runningSince ? Math.max(0, +now - +session.runningSince) : 0;
  return Number(session.elapsedMs) + runningMs;
}

function endDueAt(session: State) {
  if (session.mode !== 'countdown' || !session.runningSince) return null;
  return new Date(+session.runningSince + session.minutes * minuteMs - Number(session.elapsedMs));
}

async function taskSelection(db: Reader, session: State) {
  const emptySnapshot: Snapshot = { items: [] };
  if (!session.selectedTaskId) return { label: '自由专注', snapshot: emptySnapshot, canStart: true };
  const task = await db.mianjingFocusTask.findFirst({
    where: { id: session.selectedTaskId, userId: session.userId, parentId: null, completedAt: null },
    select: {
      id: true,
      title: true,
      children: {
        where: { userId: session.userId, completedAt: null },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: { id: true, title: true },
      },
    },
  });
  if (!task) return { label: '任务不可用', snapshot: emptySnapshot, canStart: false };
  const { children, ...root } = task;
  const items = children.filter(({ id }) => !session.excludedSubtaskIds.includes(id));
  const snapshot = children.length ? { items, parentTask: root } : { items: [root] };
  const label = items.length > 1 ? `${root.title} · ${items.length} 项` :
    children.length && items.length === 1 ? `${root.title} / ${items[0].title}` : root.title;
  return { label, snapshot, canStart: snapshot.items.length > 0 };
}

function roundTasks({ items, parentTask }: Snapshot): { task?: Task; tasks?: Task[]; parentTask?: Task } {
  return {
    ...(items.length > 1 ? { tasks: items } : items.length ? { task: items[0] } : {}),
    ...(parentTask && { parentTask }),
  };
}

async function reviewTasks(tx: Prisma.TransactionClient, state: State, ids?: string[]): Promise<Snapshot> {
  const snapshot = state.taskSnapshot as Snapshot;
  if (!ids) return snapshot;
  const { items, parentTask } = snapshot;
  if (!parentTask || !items.length || items.length + ids.length > 1_000)
    throw new AppError(400, '本轮不能补选这些子任务');
  const allIds = [...items.map(({ id }) => id), ...ids];
  if (new Set(allIds).size !== allIds.length) throw new AppError(400, '子任务不能重复');

  const children = await tx.mianjingFocusTask.findMany({
    where: { id: { in: ids }, userId: state.userId, parentId: parentTask.id, completedAt: null },
    select: { id: true, title: true },
  });
  const byId = new Map(children.map((child) => [child.id, child]));
  // Keep the frozen order and append in request order, independent of database ordering.
  const added = ids.map((id) => {
    const task = byId.get(id);
    if (!task) throw new AppError(409, '补选的子任务已不可用，请撤销后重新选择');
    return task;
  });
  return { parentTask, items: [...items, ...added] };
}

function pendingRecord(session: State, snapshot = session.taskSnapshot as Snapshot) {
  const { tasks, ...fields } = roundTasks(snapshot);
  const elapsedMs = Number(session.elapsedMs);
  const status = session.mode === 'countdown' && elapsedMs < session.minutes * minuteMs
    ? 'ended-early' as const : 'completed' as const;
  const reward = rewardCode({ status, elapsedMs });
  return {
    ...fields,
    id: session.roundId!,
    mode: session.mode,
    openedAt: +session.openedAt!,
    endedAt: +session.endedAt!,
    elapsedMs,
    status,
    reward: reward === 'none' ? null :
      reward === 'half_regular' ? { grade: 'regular', count: 0.5 } : { grade: reward, count: 1 },
    ...(tasks && { allocations: tasks.map((task, index) => ({
      ...task,
      percent: Math.floor(100 / tasks.length) + Number(index < 100 % tasks.length),
    })) }),
  };
}

async function view(db: Reader, session: State, now: Date) {
  const currentPhase = phase(session);
  const selection = currentPhase === 'idle' ? await taskSelection(db, session) : null;
  const snapshot = session.taskSnapshot as Snapshot | null;
  const pending = currentPhase === 'review' ? pendingRecord(session) : null;
  return {
    revision: session.revision,
    serverNow: +now,
    statsTimeZone,
    phase: currentPhase,
    mode: session.mode,
    minutes: session.minutes,
    selectedTaskId: session.selectedTaskId,
    excludedSubtaskIds: session.excludedSubtaskIds,
    taskLabel: selection?.label ?? snapshot?.parentTask?.title ??
      snapshot?.items[0]?.title ?? '自由专注',
    canStart: selection?.canStart ?? false,
    editableDuration: pending !== null && (session.mode === 'count-up' || pending.status === 'ended-early'),
    round: currentPhase === 'running' || currentPhase === 'paused' ? {
      ...roundTasks(snapshot!), id: session.roundId!, openedAt: +session.openedAt!,
      elapsedMs: Number(session.elapsedMs), runningSince: session.runningSince?.getTime() ?? null,
    } : null,
    pending,
  };
}

async function persist(tx: Prisma.TransactionClient, session: State, change: Prisma.MianjingFocusSessionUncheckedUpdateInput) {
  return tx.mianjingFocusSession.update({
    where: { userId: session.userId },
    data: { ...change, revision: { increment: 1 } },
  });
}

function clear(tx: Prisma.TransactionClient, session: State) {
  return persist(tx, session, { ...idleRound, taskSnapshot: Prisma.DbNull });
}

async function save(tx: Prisma.TransactionClient, session: State, record = pendingRecord(session)) {
  const { task, allocations, parentTask, elapsedMs, status } = record;
  const stillExists = task && await tx.mianjingFocusTask.findFirst({
    where: { id: task.id, userId: session.userId }, select: { id: true },
  });
  return tx.mianjingFocusRecord.create({
    data: {
      id: record.id, userId: session.userId, startedAt: session.openedAt!, endedAt: session.endedAt!,
      elapsedMs: BigInt(elapsedMs), mode: session.mode, rewardCode: rewardCode({ elapsedMs, status }),
      taskId: stillExists?.id, taskTitle: task?.title, allocations, parentTask,
    },
  });
}

async function settle(tx: Prisma.TransactionClient, session: State, now: Date) {
  const due = endDueAt(session);
  if (!due || due > now) return session;
  const ended = { ...session, endedAt: due, runningSince: null, elapsedMs: BigInt(session.minutes * minuteMs) };
  const snapshot = session.taskSnapshot as Snapshot;
  if (snapshot.items.length >= 2) {
    return persist(tx, session, { endedAt: due, runningSince: null, elapsedMs: ended.elapsedMs });
  }
  await save(tx, ended);
  return clear(tx, session);
}

export async function focusSession(userId: number) {
  const state = await prisma.mianjingFocusSession.findUnique({ where: { userId } }) ?? empty(userId);
  const due = endDueAt(state);
  const now = new Date();
  if (!due || due > now) return view(prisma, state, now);
  return write(userId, async (tx) => {
    const current = await tx.mianjingFocusSession.findUnique({ where: { userId } }) ?? empty(userId);
    const timestamp = new Date();
    return view(tx, await settle(tx, current, timestamp), timestamp);
  });
}

function requirePhase(condition: boolean) {
  if (!condition) throw new AppError(409, '计时状态已变化，请刷新后重试');
}

export async function applyFocusAction(
  userId: number, input: SessionAction, device?: { id: string; secretHash: string },
) {
  // Throwing inside a transaction would also roll back a countdown that just reached zero.
  const result = await write(userId, async (tx) => {
    const now = new Date();
    if (device) {
      const currentDevice = await tx.mianjingFocusDevice.findFirst({
        where: { ...device, userId, pkceChallenge: null, expiresAt: { gt: now } },
        select: { id: true },
      });
      if (!currentDevice) throw new AppError(401, 'Mac 授权已失效');
    }
    const original = await tx.mianjingFocusSession.findUnique({ where: { userId } });
    let state = await settle(tx, original ?? empty(userId), now);
    if (input.action === 'save' && input.roundId !== state.roundId) {
      const existing = await tx.mianjingFocusRecord.findFirst({
        where: { id: input.roundId, userId, deletedAt: null },
      });
      if (existing) return { session: await view(tx, state, now), record: recordView(existing) };
    }
    if (input.revision !== state.revision) return null;
    const currentPhase = phase(state);
    if (input.action === 'configure' || input.action === 'start') {
      requirePhase(currentPhase === 'idle');
    } else {
      requirePhase(state.roundId === input.roundId);
    }

    if (!original) {
      requirePhase(input.action === 'start' || input.action === 'configure');
      state = await tx.mianjingFocusSession.create({ data: { userId } });
    }
    let record;
    switch (input.action) {
      case 'configure': {
        const { mode, minutes, selectedTaskId, excludedSubtaskIds } = input;
        const id = selectedTaskId === undefined ? state.selectedTaskId : selectedTaskId;
        if (selectedTaskId && !await tx.mianjingFocusTask.findFirst({
          where: { id: selectedTaskId, userId, parentId: null, completedAt: null }, select: { id: true },
        })) throw new AppError(409, '请选择可用的一级任务');
        const requested = excludedSubtaskIds ?? (id === state.selectedTaskId ? state.excludedSubtaskIds : []);
        const exclusions = id && requested.length ? await tx.mianjingFocusTask.findMany({
          where: { id: { in: requested }, parentId: id, userId }, select: { id: true },
        }) : [];
        state = await persist(tx, state, {
          mode, minutes, selectedTaskId: id, excludedSubtaskIds: exclusions.map(({ id }) => id),
        });
        break;
      }
      case 'start': {
        const selection = await taskSelection(tx, state);
        if (!selection.canStart) throw new AppError(409, '请选择任务或至少一项子任务');
        state = await persist(tx, state, {
          roundId: randomUUID(), openedAt: now, runningSince: now, taskSnapshot: selection.snapshot,
        });
        break;
      }
      case 'pause':
        requirePhase(currentPhase === 'running');
        state = await persist(tx, state, { runningSince: null, elapsedMs: BigInt(tally(state, now)) });
        break;
      case 'resume':
        requirePhase(currentPhase === 'paused');
        state = await persist(tx, state, { runningSince: now });
        break;
      case 'finish': {
        requirePhase(currentPhase === 'running' || currentPhase === 'paused');
        const elapsedMs = tally(state, now);
        state = elapsedMs < 1000 ? await clear(tx, state) :
          await persist(tx, state, { runningSince: null, endedAt: now, elapsedMs: BigInt(elapsedMs) });
        break;
      }
      case 'save': {
        requirePhase(currentPhase === 'review');
        const candidate = pendingRecord(state, await reviewTasks(tx, state, input.additionalTaskIds));
        if (candidate.allocations) {
          const shares = input.shares;
          if (!shares || shares.length !== candidate.allocations.length ||
            shares.reduce((sum, share) => sum + share, 0) !== 100) {
            throw new AppError(400, '分配比例合计必须为 100%');
          }
          candidate.allocations.forEach((task, index) => { task.percent = shares[index]; });
        }
        if (state.mode === 'count-up' || candidate.status === 'ended-early')
          candidate.elapsedMs = input.elapsedMs;
        record = recordView(await save(tx, state, candidate));
        state = await clear(tx, state);
        break;
      }
      case 'discard':
        requirePhase(currentPhase === 'review');
        state = await clear(tx, state);
        break;
    }
    return { session: await view(tx, state, now), ...(record && { record }) };
  });
  requirePhase(result !== null);
  return result!;
}
