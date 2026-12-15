import { Prisma, type MianjingMemo } from '../../generated/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../utils/app-error';
import type { MemoContent, MemoQuery } from './memo.schema';
import { write } from './personal.service';

const select = {
  id: true,
  content: true,
  position: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
} as const;
type Memo = Omit<MianjingMemo, 'userId'>;

export async function list(userId: number, query: MemoQuery) {
  const { page, pageSize, archived, keyword, sort } = query;
  const state = archived ? Prisma.sql`archived_at IS NOT NULL` : Prisma.sql`archived_at IS NULL`;
  // Match literal text only, including checklist entries beyond the card preview.
  const search = keyword
    ? Prisma.sql`AND (
    strpos(lower(content->>'title'), lower(${keyword})) > 0 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(content->'lines') AS entry
      WHERE strpos(lower(entry->>'text'), lower(${keyword})) > 0
    )
  )`
    : Prisma.empty;
  const filter = Prisma.sql`FROM mianjing_memos WHERE user_id = ${userId} AND ${state} ${search}`;
  const order = archived
    ? Prisma.sql`archived_at DESC`
    : sort === 'manual'
      ? Prisma.sql`position ASC`
      : Prisma.sql`created_at DESC`;
  const [items, [count]] = await prisma.$transaction(
    [
      prisma.$queryRaw<Memo[]>`
      SELECT id, content, position, created_at AS "createdAt", updated_at AS "updatedAt",
             archived_at AS "archivedAt"
      ${filter} ORDER BY ${order}, id ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total ${filter}`,
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  return { items, total: count.total, page, pageSize };
}

export async function get(userId: number, id: string, tx: Prisma.TransactionClient = prisma) {
  const memo = await tx.mianjingMemo.findUnique({ where: { id, userId }, select });
  if (!memo) throw new AppError(404, '便签不存在');
  return memo;
}

// Active positions are dense and zero-based. Archived rows keep their former slot.
// All writes share the personal-data transaction lock for the current owner.
async function shift(
  tx: Prisma.TransactionClient,
  userId: number,
  start: number,
  end: number | null,
  delta: 1 | -1,
) {
  if (end !== null && end < start) return;
  await tx.$executeRaw`
    UPDATE mianjing_memos
    SET position = position + ${delta}::int,
        updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
    WHERE user_id = ${userId} AND archived_at IS NULL AND position >= ${start}
    ${end === null ? Prisma.empty : Prisma.sql`AND position <= ${end}`}`;
}

export function create(userId: number, content: MemoContent) {
  return write(userId, async (tx) => {
    await shift(tx, userId, 0, null, 1);
    // Stamp creation after acquiring the account lock, even when concurrent writes wait.
    const createdAt = new Date();
    return tx.mianjingMemo.create({
      data: { userId, content, position: 0, createdAt, updatedAt: createdAt },
      select,
    });
  });
}

type Change = { updatedAt: Date } & (
  | { action: 'edit'; content: MemoContent }
  | { action: 'move'; position: number }
  | { action: 'archive' | 'delete' }
  | { action: 'restore'; placement: 'first' | 'original' }
);

export function change(userId: number, id: string, input: Change) {
  return write(userId, async (tx) => {
    const memo = await get(userId, id, tx);
    if (memo.updatedAt.getTime() !== input.updatedAt.getTime()) {
      throw new AppError(409, '便签已更新，请刷新后重试');
    }
    const needsArchive = input.action === 'restore' || input.action === 'delete';
    if (needsArchive !== (memo.archivedAt !== null)) {
      throw new AppError(409, needsArchive ? '请先撕下便签' : '便签已撕下');
    }

    const where = { id, userId, updatedAt: memo.updatedAt };
    const updatedAt = new Date(Math.max(Date.now(), memo.updatedAt.getTime() + 1));
    const data: Prisma.MianjingMemoUpdateInput = { updatedAt };
    switch (input.action) {
      case 'delete':
        await tx.mianjingMemo.delete({ where });
        return null;
      case 'edit':
        data.content = input.content;
        break;
      case 'archive':
        data.archivedAt = new Date();
        await shift(tx, userId, memo.position + 1, null, -1);
        break;
      case 'restore': {
        const count = await tx.mianjingMemo.count({ where: { userId, archivedAt: null } });
        const position = input.placement === 'first' ? 0 : Math.min(memo.position, count);
        await shift(tx, userId, position, null, 1);
        data.position = position;
        data.archivedAt = null;
        break;
      }
      case 'move': {
        const target = input.position;
        if (target === memo.position) return memo;
        if (target < memo.position) {
          await shift(tx, userId, target, memo.position - 1, 1);
        } else {
          const count = await tx.mianjingMemo.count({ where: { userId, archivedAt: null } });
          if (target >= count) throw new AppError(400, '排序位置超出范围');
          await shift(tx, userId, memo.position + 1, target, -1);
        }
        data.position = target;
        break;
      }
    }
    return tx.mianjingMemo.update({ where, data, select });
  });
}
