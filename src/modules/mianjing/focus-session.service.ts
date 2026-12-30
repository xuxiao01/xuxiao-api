import { isAttributionEnabled } from './attribution-feature';
import { threadReceipt } from './thread-receipt';
import { randomUUID } from 'node:crypto';
import { Prisma, type MianjingFocusSession } from '../../generated/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import { recordsRevision, recordView, rewardCode, write } from './personal.service';
import type { SessionAction } from './focus-session.schema';

const minuteMs = 60_000;
const statsTimeZone = 'Asia/Shanghai';
type Task = { id: string; title: string };
type Item = Task & { parentTask?: Task };
type Snapshot = { items: Item[]; parentTask?: Task };
type State = MianjingFocusSession;
type Phase = 'idle' | 'running' | 'paused' | 'review';
type Reader = Pick<Prisma.TransactionClient, 'mianjingFocusTask'>;
const idleRound = {
  roundId: null, openedAt: null, runningSince: null, endedAt: null, elapsedMs: 0n,
};
function empty(userId: number): State {
  return {
    ...idleRound, spans: null, userId, revision: 0, mode: 'count-up', minutes: 25,
    selectionMode: 'single', selectedParentIds: [], multiExcludedSubtaskIds: [],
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

function multiLabel(count: number, items: number) {
  return `多任务 · ${count} 组 · ${items} 项`;
}

async function multiSelection(db: Reader, state: State) {
  const { userId, selectedParentIds: ids, multiExcludedSubtaskIds } = state;
  const roots = await db.mianjingFocusTask.findMany({
    where: { id: { in: ids }, userId, parentId: null, completedAt: null },
    select: {
      id: true, title: true,
      children: {
        where: { userId, completedAt: null },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: { id: true, title: true },
      },
    },
  });
  const byId = new Map(roots.map((root) => [root.id, root]));
  const excluded = new Set(multiExcludedSubtaskIds);
  const items: Item[] = [];
  let valid = ids.length >= 2 && ids.length === byId.size;
  for (const id of ids) {
    const root = byId.get(id);
    if (!root) continue;
    const { children, ...parentTask } = root;
    const selected = children.length ? children.filter((child) => !excluded.has(child.id)) : [parentTask];
    if (!selected.length) valid = false;
    for (const task of selected) items.push({ ...task, parentTask });
  }
  const canStart = valid && items.length <= 1000;
  return {
    label: canStart ? multiLabel(ids.length, items.length) : '请在网页完善多任务选择',
    snapshot: { items } as Snapshot, canStart,
  };
}

async function taskSelection(db: Reader, session: State) {
  if (session.selectionMode === 'multi') return multiSelection(db, session);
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

function roundTasks({ items, parentTask }: Snapshot): { task?: Item; tasks?: Item[]; parentTask?: Task } {
  return {
    ...(items.length > 1 ? { tasks: items } : items.length ? { task: items[0] } : {}),
    ...(parentTask && { parentTask }),
  };
}

export async function reviewTasks(tx: Prisma.TransactionClient, state: State, ids?: string[], crossGroup = false): Promise<Snapshot> {
  const snapshot = state.taskSnapshot as Snapshot;
  if (!ids) return snapshot;
  const { items, parentTask } = snapshot;
  const parents = new Map<string, Task>();
  if (parentTask) parents.set(parentTask.id, parentTask);
  for (const item of items) {
    if (item.parentTask) parents.set(item.parentTask.id, item.parentTask);
  }
  if ((!parents.size && !crossGroup) || !items.length || items.length + ids.length > 1_000)
    throw new AppError(400, '本轮不能补选这些子任务');
  const allIds = [...items.map(({ id }) => id), ...ids];
  if (new Set(allIds).size !== allIds.length) throw new AppError(400, '子任务不能重复');

  if (crossGroup) {
    const rows = await tx.mianjingFocusTask.findMany({
      where: { userId: state.userId, id: { in: ids }, completedAt: null,
        OR: [{parent: {userId:state.userId,completedAt:null}},
             {parentId:null, children:{none:{completedAt:null}}}] },
      select: {id:true,title:true,parent:{select:{id:true,title:true}}},
    });
    if (rows.length !== ids.length) throw new AppError(400, '补选任务已不可用，请移除后重试');
    const byId = new Map(rows.map(({parent,...row})=>[row.id,{...row,parentTask:parent ?? row}]));
    return {items:[
      ...items.map(item=>({...item,parentTask:item.parentTask ?? parentTask ?? {id:item.id,title:item.title}})),
      ...ids.map(id=>byId.get(id)!),
    ]};
  }
  const children = await tx.mianjingFocusTask.findMany({
    where: { id: { in: ids }, userId: state.userId, parentId: { in: [...parents.keys()] }, completedAt: null },
    select: { id: true, title: true, parentId: true },
  });
  const byId = new Map(children.map((child) => [child.id, child]));
  // Keep the frozen order and append in request order, independent of database ordering.
  const added = ids.map((id) => {
    const task = byId.get(id);
    if (!task) throw new AppError(409, '补选的子任务已不可用，请撤销后重新选择');
    const { parentId, ...child } = task;
    return parentTask ? child : { ...child, parentTask: parents.get(parentId!)! };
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

async function view(db: Reader & Pick<Prisma.TransactionClient, 'mianjingFocusHistoryVersion'>, session: State, now: Date) {
  const currentPhase = phase(session);
  const selection = currentPhase === 'idle' ? await taskSelection(db, session) : null;
  const snapshot = session.taskSnapshot as Snapshot | null;
  const pending = currentPhase === 'review' ? pendingRecord(session) : null;
  return {
    revision: session.revision,
    recordsRevision: await recordsRevision(db, session.userId),
    serverNow: +now,
    statsTimeZone,
    phase: currentPhase,
    mode: session.mode,
    minutes: session.minutes,
    selectionMode: session.selectionMode,
    selectedParentIds: session.selectedParentIds,
    multiExcludedSubtaskIds: session.multiExcludedSubtaskIds,
    selectedTaskId: session.selectedTaskId,
    excludedSubtaskIds: session.excludedSubtaskIds,
    taskLabel: selection?.label ?? (snapshot?.items[0]?.parentTask
      ? multiLabel(session.selectedParentIds.length, snapshot.items.length)
      : snapshot?.parentTask?.title ?? snapshot?.items[0]?.title ?? '自由专注'),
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

function closedSpans(session: State, end: Date) {
  if (!Array.isArray(session.spans)) return Prisma.DbNull;
  const spans = session.spans as number[][];
  return session.runningSince ? [...spans, [+session.runningSince, +end]] : spans;
}

export function validRange(session: State, from: number, to: number, elapsed: number) {
  const day = 86400000;
  if (!session.openedAt || !session.endedAt || from < +session.openedAt - day ||
      to > +session.endedAt + day || to <= from || elapsed > to - from ||
      (session.mode === 'countdown' && Number(session.elapsedMs) === session.minutes * minuteMs &&
        elapsed !== Number(session.elapsedMs))) throw new AppError(400, '请检查本轮起止时间和专注时长');
}

async function clear(tx: Prisma.TransactionClient, session: State) {
  if (isAttributionEnabled() && session.roundId) {
    await tx.mianjingAttributionJob.deleteMany({ where: { roundId: session.roundId } });
  }
  return persist(tx, session, { ...idleRound, spans: Prisma.DbNull, taskSnapshot: Prisma.DbNull });
}

async function save(tx: Prisma.TransactionClient, session: State, record = pendingRecord(session)) {
  const { task, allocations, parentTask, elapsedMs, status } = record;
  const stillExists = task && await tx.mianjingFocusTask.findFirst({
    where: { id: task.id, userId: session.userId }, select: { id: true },
  });
  return tx.mianjingFocusRecord.create({
    data: {
      id: record.id, userId: session.userId, startedAt: new Date(record.openedAt), endedAt: new Date(record.endedAt),
      corrected: record.openedAt !== +session.openedAt! || record.endedAt !== +session.endedAt!,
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
    return persist(tx, session, { spans: closedSpans(session, due), endedAt: due, runningSince: null, elapsedMs: ended.elapsedMs });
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
        const { selectedParentIds, multiExcludedSubtaskIds } = input;
        const selectionMode = input.selectionMode ?? (selectedTaskId !== undefined ? 'single' : state.selectionMode);
        const parents = selectedParentIds ?? state.selectedParentIds;
        let excluded: string[] | undefined;
        if (selectedParentIds || multiExcludedSubtaskIds) {
          const count = await tx.mianjingFocusTask.count({
            where: { userId, id: { in: parents }, parentId: null, completedAt: null },
          });
          if (count !== parents.length) throw new AppError(409, '父任务重复或不可用，请重新选择');
          const ids = multiExcludedSubtaskIds ?? state.multiExcludedSubtaskIds;
          const children = ids.length ? await tx.mianjingFocusTask.findMany({
            where: { userId, parentId: { in: parents }, id: { in: ids } }, select: { id: true },
          }) : [];
          excluded = children.map((child) => child.id);
        }
        const id = selectedTaskId === undefined ? state.selectedTaskId : selectedTaskId;
        if (selectedTaskId && !await tx.mianjingFocusTask.findFirst({
          where: { id: selectedTaskId, userId, parentId: null, completedAt: null }, select: { id: true },
        })) throw new AppError(409, '请选择可用的一级任务');
        const requested = excludedSubtaskIds ?? (id === state.selectedTaskId ? state.excludedSubtaskIds : []);
        const exclusions = id && requested.length ? await tx.mianjingFocusTask.findMany({
          where: { id: { in: requested }, parentId: id, userId }, select: { id: true },
        }) : [];
        state = await persist(tx, state, {
          selectionMode, selectedParentIds, multiExcludedSubtaskIds: excluded,
          mode, minutes, selectedTaskId: id, excludedSubtaskIds: exclusions.map(({ id }) => id),
        });
        break;
      }
      case 'start': {
        const selection = await taskSelection(tx, state);
        if (!selection.canStart) throw new AppError(409, '请选择任务或至少一项子任务');
        state = await persist(tx, state, {
          roundId: randomUUID(), spans: [], openedAt: now, runningSince: now, taskSnapshot: selection.snapshot,
        });
        break;
      }
      case 'pause':
        requirePhase(currentPhase === 'running');
        state = await persist(tx, state, { spans: closedSpans(state, now), runningSince: null, elapsedMs: BigInt(tally(state, now)) });
        break;
      case 'resume':
        requirePhase(currentPhase === 'paused');
        state = await persist(tx, state, { runningSince: now });
        break;
      case 'finish': {
        requirePhase(currentPhase === 'running' || currentPhase === 'paused');
        const elapsedMs = tally(state, now);
        state = elapsedMs < 1000 ? await clear(tx, state) :
          await persist(tx, state, { spans: closedSpans(state, now), runningSince: null, endedAt: now, elapsedMs: BigInt(elapsedMs) });
        break;
      }
      case 'save': {
        requirePhase(currentPhase === 'review');
        const candidate = pendingRecord(state, await reviewTasks(tx, state, input.additionalTaskIds, input.crossGroup));
        if (state.selectionMode === 'multi' || input.crossGroup) {
          const rows = candidate.allocations;
          const shares = new Map(input.taskShares?.map(({ id, percent }) => [id, percent]));
          if (input.shares || !rows || !input.taskShares || shares.size !== input.taskShares.length ||
              shares.size !== rows.length || rows.some(({ id }) => !shares.has(id)) ||
              input.taskShares.reduce((sum, task) => sum + task.percent, 0) !== 100)
            throw new AppError(400, '请为本轮每个任务分配比例，合计必须为 100%');
          for (const row of rows) row.percent = shares.get(row.id)!;
        } else if (input.taskShares) {
          throw new AppError(400, '单任务模式不支持跨组分配');
        } else if (candidate.allocations) {
          const shares = input.shares;
          if (!shares || shares.length !== candidate.allocations.length ||
            shares.reduce((sum, share) => sum + share, 0) !== 100) {
            throw new AppError(400, '分配比例合计必须为 100%');
          }
          candidate.allocations.forEach((task, index) => { task.percent = shares[index]; });
        }
        if (state.mode === 'count-up' || candidate.status === 'ended-early')
          candidate.elapsedMs = input.elapsedMs;
        if (input.fromMs !== undefined || input.toMs !== undefined) {
          if (!input.fromMs || !input.toMs) throw new AppError(400, '请同时填写开始和结束时间');
          validRange(state, input.fromMs, input.toMs, candidate.elapsedMs);
          candidate.openedAt = input.fromMs;
          candidate.endedAt = input.toMs;
        }
        const targets = new Set((candidate.allocations ?? (candidate.task ? [candidate.task] : [])).map(t=>t.id));
        const corrections = isAttributionEnabled() ? input.corrections : undefined;
        for (const { thread, receipt, taskId } of corrections ?? []) {
          if (!targets.has(taskId) || receipt !== threadReceipt(userId,input.roundId,thread))
            throw new AppError(400,'会话纠正与本轮不符');
          const task = await tx.mianjingFocusTask.findFirst({where:{id:taskId,userId,completedAt:null}});
          if (!task) throw new AppError(409,'纠正任务已失效');
          await tx.mianjingThreadLink.upsert({
            where:{userId_thread:{userId,thread}},create:{userId,thread,taskId},update:{taskId},
          });
        }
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
