import { describe, expect, it } from 'vitest';
import { createMemo, editMemo, memoQuery, moveMemo, restoreMemo } from './memo.schema';

const content = {
  title: '',
  color: '#FFD6DF',
  mode: 'list',
  lines: [{ text: '🐧 完成接口', done: true }],
};
const updatedAt = '2026-12-15T08:15:00.123Z';

describe('备忘录参数', () => {
  it('保留空标题、表情、勾选状态和文字换行，兼容六种纸张', () => {
    for (const color of ['#FFF1A8', '#FFD6DF', '#CDE7FF', '#CCF0D4', '#E4D9FF', '#FFD9B3']) {
      const note = { ...content, color };
      expect(createMemo.parse({ content: note })).toEqual({ content: note });
    }
    const note = { ...content, mode: 'text', lines: [...content.lines, { text: '', done: false }] };
    expect(editMemo.parse({ content: note, updatedAt })).toEqual({
      content: note,
      updatedAt: new Date(updatedAt),
    });
  });

  it.each([
    { lines: [] },
    { lines: [{ text: '  \n', done: false }] },
    { lines: [{ text: '任务', done: 'false' }] },
    { color: '#abcdef' },
    { mode: 'html' },
    { title: '\u0000' },
    { title: '\ud800' },
    { taskId: '不关联任务' },
  ])('拒绝无效内容 %j', (patch) => {
    expect(createMemo.safeParse({ content: { ...content, ...patch } }).success).toBe(false);
  });

  it('拒绝指定用户、无效版本、非法位置或恢复策略', () => {
    expect(createMemo.safeParse({ content, userId: 1 }).success).toBe(false);
    expect(editMemo.safeParse({ content }).success).toBe(false);
    expect(editMemo.safeParse({ content, updatedAt: '昨天' }).success).toBe(false);
    expect(moveMemo.safeParse({ updatedAt, position: -1 }).success).toBe(false);
    expect(restoreMemo.safeParse({ updatedAt, placement: 'end' }).success).toBe(false);
  });

  it('分页值严格校验，false 字符串不会被转换为 true', () => {
    expect(memoQuery.parse({ archived: 'false' })).toEqual({
      page: 1,
      pageSize: 12,
      keyword: '',
      sort: 'newest',
      archived: false,
    });
    for (const query of [
      { page: '0' },
      { page: '1.2' },
      { pageSize: '101' },
      { archived: 'yes' },
      { sort: 'id' },
      { userId: '1' },
    ]) {
      expect(memoQuery.safeParse(query).success).toBe(false);
    }
  });
});
