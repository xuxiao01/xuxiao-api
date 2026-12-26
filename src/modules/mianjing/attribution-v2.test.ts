import { describe, it, expect } from 'vitest';
import { estimate, parseV2, v2Input } from './attribution-v2';
import type { Event, Hit } from './focus-attribution';

const tasks = [
  { id: 'interview', title: '简历' },
  { id: 'product', title: '产品' },
];
const minute = 60000;
const event = (at: number, text = '技术讨论', thread = 'a'): Event => ({
  at: at * minute,
  thread,
  project: 'dir',
  label: '同一个目录',
  role: 'user',
  text,
});
function parse(events: Event[], history: Hit[] = [], memory = new Map<string, string>()) {
  return parseV2(
    events,
    tasks,
    JSON.stringify(
      events.map((e, i) => ({ i, task: 1, kind: 'learn', change: e.text === '修复线上' })),
    ),
    history,
    memory,
  );
}

describe('V2 目的与时间分离', () => {
  it('目录默认、会话例外和明确转场跨批生效，忽略失效映射', () => {
    const memory = new Map([
      ['private-thread', 'interview'],
      ['stale', 'missing'],
    ]);
    const projects = new Map([['dir', 'product']]);
    const events = [
      event(0, '技术讨论', 'private-thread'),
      event(1, '技术讨论', 'stale'),
      event(2, '准备面试', 'study'),
      event(3, '继续', 'new'),
    ];
    const input = v2Input(events, tasks, [], memory, projects);
    expect(input).not.toContain('private-thread');
    expect(JSON.parse(input).context[0]).toMatchObject({ projectDefault: 1, remembered: 0 });
    const output = JSON.stringify(
      [1, 0, 1, null].map((task, i) => ({ task, i, kind: 'learn', change: false })),
    );
    const first = parseV2(events, tasks, output, [], memory, projects);
    expect(first.map((h) => [h.task, h.mapping])).toEqual([
      ['interview', 'thread'],
      ['product', 'project'],
      ['interview', 'purpose'],
      ['product', 'project'],
    ]);
    const next = parseV2(
      [event(4, '部署产品', 'private-thread'), event(5, '继续', 'study')],
      tasks,
      JSON.stringify([true, false].map((change, i) => ({ task: 1, i, change, kind: 'build' }))),
      first,
      memory,
      projects,
    );
    expect(next.map((h) => h.task)).toEqual(['product', 'interview']);
    const last = parseV2(
      [event(6, '继续', 'private-thread')],
      tasks,
      '[{"i":0,"task":0,"kind":"learn","change":false}]',
      [...first, ...next],
      memory,
      projects,
    );
    expect(last[0].task).toBe('product');
    expect(estimate(first, [[0, 4 * minute]], ['product', 'interview']).segments).toContainEqual(
      expect.objectContaining({ project: 'dir', mapping: 'thread' }),
    );
  });
  it.each([0, 3, 6])('跨批 %i 不把同目录的复习与开发混在一起', (n) => {
    const events = Array.from({ length: 9 }, (_, i) =>
      event(i, i ? '继续讲锁' : '准备面试，复习技术'),
    );
    const before = parse(events.slice(0, n));
    const all = [...before, ...parse([...events.slice(n), event(10, '修复线上', 'b')], before)];
    expect(all.map((h) => h.task)).toEqual([...Array(9).fill('interview'), 'product']);
    expect(JSON.stringify(all)).not.toContain('继续讲锁');
  });
  it('明确转场、切回、记忆和输入脱敏', () => {
    const memory = new Map([['a', 'interview']]);
    const events = [
      event(0),
      event(1, '修复线上'),
      event(2, '继续复习简历'),
      event(3, '技术讨论', 'b'),
    ];
    const hits = parse(events, [], memory);
    expect(hits.map((h) => h.task)).toEqual(['interview', 'product', 'interview', 'product']);
    const input = v2Input([{ ...event(4), threadTitle: 'test@example.com' }], tasks, hits, memory);
    expect(input).not.toContain('test@example.com');
    expect(JSON.parse(input).context[0]).toMatchObject({ primary: 0, current: 0, remembered: 0 });
    expect(() => parseV2(events, tasks, '[]', [], memory)).toThrow();
  });
  it('12 分钟持续学习中间只有 1 条短指令', () => {
    const [a, b, c] = parse([event(0, '准备面试'), event(6, '发布', 'b'), event(11.99)]);
    const r = estimate(
      [a, { ...b, kind: 'command' }, c],
      [[0, 12 * minute]],
      ['interview', 'product'],
    );
    expect(r.projects[0].weights.interview).toBeCloseTo(11.5 * minute);
    expect(r.projects[1].weights.product).toBeCloseTo(0.5 * minute);
    expect(r.direct + r.inferred).toBeCloseTo(r.total);
  });
  it('并发重叠只计一次，暂停完全排除', () => {
    const hits = parse([
      event(0, '复习简历'),
      event(10, '继续'),
      event(10, '开发', 'b'),
      event(19.999),
      event(20, '继续', 'b'),
      event(29.999, '继续', 'b'),
    ]);
    const full = estimate(hits, [[0, 30 * minute]], ['interview', 'product']);
    expect(full.total).toBe(30 * minute);
    expect(full.direct + full.inferred).toBeCloseTo(full.total);
    const paused = estimate(
      hits,
      [
        [0, 10 * minute],
        [20 * minute, 30 * minute],
      ],
      ['product'],
    );
    expect(paused.total).toBe(20 * minute);
    expect(paused.missing).toEqual(['interview']);
    expect(paused.auto).toBe(false);
  });
  it('孤立指令、未匹配、跨项目冲突均不自动覆盖', () => {
    const [a, b] = parse([event(1), event(3)]);
    const r = estimate(
      [
        { ...a, kind: 'command' },
        { ...b, task: null },
      ],
      [[0, 60 * minute]],
      ['product'],
    );
    expect(r.auto).toBe(false);
    expect(r.unmatched).toBeGreaterThan(0);
    expect(r.direct + r.inferred + r.unmatched + r.shared).toBeCloseTo(r.total);
    expect(estimate([a, { ...b, project: 'other' }], [[0, 6 * minute]], ['product']).auto).toBe(
      false,
    );
    expect(() => estimate([], [[0, 100]], [])).toThrow();
  });
});

it('没有任务关联依据时只预览，用户说明补足对应关系后可回填', () => {
  const calls = [event(1), event(3)];
  const output = JSON.stringify(
    calls.map((_, i) => ({ i, task: 1, kind: 'design', change: false })),
  );
  const classify = (note: string) =>
    estimate(
      parseV2(calls, [tasks[0], { ...tasks[1], note }], output, [], new Map()),
      [[0, 5 * minute]],
      ['product'],
    );
  expect(classify('').auto).toBe(false);
  expect(classify('同一个目录下的设计工作').auto).toBe(true);
});

describe('按用户行为估算注意力', () => {
  function classify(events: Event[], kinds: string[], labels: (number | null)[]) {
    let n = 0;
    const rows = events.flatMap((e, i) =>
      e.role === 'assistant' ? [] : [{ i, task: labels[n], kind: kinds[n++] }],
    );
    return parseV2(events, tasks, JSON.stringify(rows), [], new Map());
  }
  it('同会话可靠的后续归属补回早期空段，必须供人核对', () => {
    const hits = classify(
      [event(1), event(5), event(8), event(13)],
      ['design', 'discuss', 'build', 'design'],
      [null, null, 1, 1],
    );
    const r = estimate(hits, [[0, 15 * minute]], ['product']);
    expect(r.segments).toHaveLength(1);
    expect(r.segments[0]).toMatchObject({ task: 'product', recovered: 2, count: 4 });
    expect(r.unmatched).toBe(0);
    expect(r.auto).toBe(false);
    expect(hits[0].task).toBeNull();
    const stopped = estimate(
      hits,
      [
        [0, 6 * minute],
        [7 * minute, 15 * minute],
      ],
      ['product'],
    );
    expect(stopped.unmatched).toBeGreaterThan(0);
    hits[2].change = true;
    expect(estimate(hits, [[0, 15 * minute]], ['product']).unmatched).toBeGreaterThan(0);
  });
  it('同目录不同对话、目的不同或孤立猜测均不能补齐', () => {
    const hits = classify(
      [event(1), event(2), event(5), event(6, '继续', 'b')],
      ['learn', 'build', 'design', 'design'],
      [null, null, 1, 1],
    );
    expect(estimate(hits, [[0, 8 * minute]], ['product']).interactions).toBe(2);
    hits[3].thread = 'a';
    expect(estimate(hits, [[0, 8 * minute]], ['product']).interactions).toBe(3);
  });
  it('长回复后 21 分钟出现复述，补计有限的学习时间，排除生成等待和长空白', () => {
    const hits = classify(
      [
        event(1),
        { ...event(6, '长解释'.repeat(600)), role: 'assistant' },
        event(22, '我简单理解一下，这是这个意思吗'),
      ],
      ['learn', 'confirm'],
      [0, 0],
    );
    const r = estimate(hits, [[0, 24 * minute]], ['interview']);
    expect(hits[1].kind).toBe('learn');
    expect(r.segments[0].studyMs).toBe(12 * minute);
    expect(r.shared).toBeGreaterThanOrEqual(2 * minute);
    expect(r.inferred).toBe(12 * minute);
    expect(JSON.stringify(hits)).not.toContain('长解释');
    hits[1].at = 32 * minute;
    expect(estimate(hits, [[0, 36 * minute]], ['interview']).inferred).toBe(0);
  });
  it('提交指令不继承整段设计时间，后台执行不自动计入', () => {
    const hits = classify(
      [event(1), event(10, '帮我部署一下'), event(20)],
      ['design', 'build', 'discuss'],
      [1, 1, 1],
    );
    const r = estimate(hits, [[0, 23 * minute]], ['product']);
    expect(hits[1].kind).toBe('command');
    expect(r.inferred).toBe(0);
    expect(r.segments[0].instructions).toBe(1);
    expect(r.shared).toBeGreaterThan(13 * minute);
  });
});

it('同会话配对，压缩回复不会丢失长回答阅读权重', () => {
  const full: Event[] = [
    event(1, '复习简历'),
    { ...event(2, '答'.repeat(2000)), role: 'assistant' },
    event(10, '继续复习简历'),
  ];
  const compact: Event[] = [
    full[0],
    { ...full[1], text: '答'.repeat(100), replyChars: 2000 },
    full[2],
  ];
  const model = (list: Event[]) => JSON.parse(v2Input(list, tasks, [], new Map())).events;
  expect(model(compact)).toEqual(model(full));
  const rows = model([full[0], event(1.5, '开发产品', 'b'), full[1], full[2]]);
  expect(rows.map((e: { i: number }) => e.i)).toEqual([0, 1, 3]);
  expect(rows[0].reply).toEqual({ at: 2 * minute, text: '答'.repeat(100), chars: 2000 });
  expect(rows[1].reply).toBeUndefined();
  const output = JSON.stringify([0, 2].map((i) => ({ i, task: 0, kind: 'learn', change: false })));
  const read = (list: Event[]) => parseV2(list, tasks, output, [], new Map());
  expect(read(compact)[0].answerChars).toBe(2000);
  expect(read(compact)).toEqual(read(full));
  expect(estimate(read(compact), [[0, 12 * minute]], ['interview'])).toEqual(
    estimate(read(full), [[0, 12 * minute]], ['interview']),
  );
});
