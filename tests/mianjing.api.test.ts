import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../src/generated/client';

const databaseUrl = process.env.MIANJING_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const loadBuilt = createRequire(import.meta.url);
let db: PrismaClient;
let control: Client;
let server: Server;
let origin: string;
let adminToken: string;
let visitorToken: string;
let guestToken: string;
let createdTables = false;
const companyA = randomUUID();
const companyB = randomUUID();
const catalog = () => ({
  items: [
    { id: companyA, name: '腾讯', palette: 'blue', enabled: true },
    { id: companyB, name: '百度', palette: 'white', enabled: true },
  ],
});

async function request(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = adminToken,
) {
  const response = await fetch(
    origin + (path.startsWith('/api/') ? path : '/api/mianjing' + path),
    {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

async function addQuestion(input: Record<string, unknown> = {}) {
  const response = await request('POST', '/questions', {
    title: '并发请求调度器',
    category: '手撕',
    ...input,
  });
  expect(response.status).toBe(201);
  return response.body.data;
}

suite('面经 API：独立空 PostgreSQL 测试库', () => {
  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || !url.pathname.endsWith('_test')) {
      throw new Error('MIANJING_TEST_DATABASE_URL 必须是本机独立、名称以 _test 结尾的空数据库');
    }
    control = new Client({ connectionString: databaseUrl });
    await control.connect();
    const tables = await control.query("SELECT tablename FROM pg_tables WHERE schemaname='public'");
    if (tables.rowCount) throw new Error('测试库 public 必须为空，不会覆盖已有表或数据');
    await control.query(`CREATE TABLE "User" (
      id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, username TEXT NOT NULL,
      "passwordHash" TEXT NOT NULL, public_weekly_reports_enabled BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
    )`);
    createdTables = true;
    await control.query(
      readFileSync(resolve('prisma/migrations/20261102000000_add_mianjing/migration.sql'), 'utf8'),
    );
    await control.query(
      readFileSync(
        resolve('prisma/migrations/20261206000000_add_mianjing_personal_data/migration.sql'),
        'utf8',
      ),
    );
    await control.query(
      readFileSync(
        resolve('prisma/migrations/20261206010000_add_focus_allocations/migration.sql'),
        'utf8',
      ),
    );
    await control.query(
      readFileSync(
        resolve('prisma/migrations/20261207000000_add_focus_subtasks/migration.sql'),
        'utf8',
      ),
    );
    await control.query(readFileSync(
      resolve('prisma/migrations/20261207010000_add_account_focus/migration.sql'), 'utf8',
    ));
    await control.query(readFileSync(
      resolve('prisma/migrations/20261214000000_multi_parent_focus/migration.sql'), 'utf8',
    ));
    await control.query(readFileSync(
      resolve('prisma/migrations/20261215000000_add_mianjing_memos/migration.sql'), 'utf8',
    ));
    await control.query(readFileSync(
      resolve('prisma/migrations/20261226000000_focus_ai/migration.sql'), 'utf8',
    ));
    await control.query(readFileSync(
      resolve('prisma/migrations/20261226010000_focus_intent/migration.sql'), 'utf8',
    ));
    vi.stubEnv('MIANJING_AI_MASTER_KEY', randomBytes(32).toString('base64'));
    // Migrate realistic v1 rows before booting the current API.
    const bookId = randomUUID();
    const tagId = randomUUID();
    await control.query(`INSERT INTO "User" (id,email,username,"passwordHash","updatedAt")
          VALUES (9,'legacy@example.test','legacy','unused',now())`);
    await control.query('INSERT INTO mianjing_notebooks(id,user_id,name) VALUES ($1,9,$2)', [
      bookId,
      '旧题本',
    ]);
    await control.query('INSERT INTO mianjing_notebook_types VALUES ($1,9,$2,1)', [tagId, '链表']);
    const cases = [
      '215. 第K大',
      '补充题4（力扣 912）',
      '环形链表（力扣141；链表）',
      '21. 链表（力扣22）',
      '求和 123',
      '3.14',
      '力扣 999999999999',
    ];
    for (const [i, title] of cases.entries()) {
      await control.query(
        `INSERT INTO mianjing_notebook_problems
            (id,notebook_id,type_id,title,url,position,practice_count,mastery)
            VALUES ($1,$2,$3,$4,'https://leetcode.cn/problems/two-sum/',$5,4,'good')`,
        [randomUUID(), bookId, i === 2 ? tagId : null, title, i + 1],
      );
    }
    await control.query(
      readFileSync(
        resolve('prisma/migrations/20261217000000_notebook_problem_tags/migration.sql'),
        'utf8',
      ),
    );
    const legacy =
      await control.query(`SELECT p.title, p.leetcode_number, t.type_id, p.practice_count, p.mastery
          FROM mianjing_notebook_problems p LEFT JOIN mianjing_notebook_problem_types t ON p.id=t.problem_id
          ORDER BY p.position`);
    expect(legacy.rows).toEqual(
      cases.map((title, i) => ({
        title,
        leetcode_number: [215, 912, 141][i] ?? null,
        type_id: i === 2 ? tagId : null,
        practice_count: '4',
        mastery: 'good',
      })),
    );
    await control.query('DELETE FROM "User" WHERE id=9');

    await control.query(readFileSync(resolve(
      'prisma/migrations/20261227000000_focus_records_revision/migration.sql',
    ), 'utf8'));
    vi.stubEnv('DATABASE_URL', databaseUrl!);
    vi.stubEnv('JWT_SECRET', 'mianjing-isolated-test-secret-only');
    vi.stubEnv('MIANJING_ADMIN_USER_ID', '2');
    vi.stubEnv('APP_MODULES', 'mianjing');
    vi.stubEnv('RELEASE_SHA', 'a'.repeat(40));
    vi.stubEnv('MIANJING_GUEST_JWT_SECRET', 'isolated-mianjing-guest-key-at-least-32-chars');
    // Exercise the built service, including its existing CommonJS module loader.
    db = loadBuilt('../dist/lib/prisma').prisma;
    const { hash } = await import('bcrypt');
    const passwordHash = await hash('test-password', 4);
    const admin = await db.user.create({
      data: {
        id: 2,
        email: 'admin@example.test',
        username: '管理员',
        passwordHash,
      },
    });
    const visitor = await db.user.create({
      data: {
        id: 1,
        email: 'visitor@example.test',
        username: '访客',
        passwordHash,
      },
    });
    const { signToken } = loadBuilt('../dist/modules/weekly-lab/auth/jwt');
    adminToken = signToken({ userId: admin.id, email: admin.email });
    visitorToken = signToken({ userId: visitor.id, email: visitor.email });
    const app = loadBuilt('../dist/app').default;
    server = createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    guestToken = (await request('POST', '/auth/guest', {}, null)).body.data.token;
  }, 20000);

  afterAll(async () => {
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    if (db) await db.$disconnect();
    if (createdTables) {
      await control.query('ROLLBACK');
      await control.query('DROP FUNCTION IF EXISTS mianjing_bump_focus_history() CASCADE');
      await control.query(
        `DROP TABLE IF EXISTS mianjing_focus_history_versions, mianjing_thread_links, mianjing_ai_configs, mianjing_focus_attribution_jobs, mianjing_focus_project_links, mianjing_memos, mianjing_focus_devices, mianjing_focus_sessions, mianjing_focus_records, mianjing_focus_tasks, mianjing_notebook_problem_types, mianjing_notebook_problems, mianjing_notebook_types, mianjing_notebooks, mianjing_occurrences, mianjing_questions, mianjing_companies, "User" CASCADE`,
      );
      for (const name of [
        'MianjingCategory',
        'MianjingPriority',
        'MianjingMastery',
        'MianjingRecruitmentType',
        'MianjingRound',
        'MianjingPalette',
      ]) {
        await control.query(`DROP TYPE IF EXISTS "${name}" CASCADE`);
      }
    }
    if (control) await control.end();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await db.mianjingAiConfig.deleteMany();
    await db.mianjingMemo.deleteMany();
    await db.mianjingFocusDevice.deleteMany();
    await db.mianjingFocusSession.deleteMany();
    await db.mianjingFocusRecord.deleteMany();
    await db.mianjingFocusHistoryVersion.deleteMany();
    await db.mianjingFocusTask.deleteMany();
    await db.mianjingNotebook.deleteMany();
    await db.mianjingNotebookType.deleteMany();
    await db.mianjingOccurrence.deleteMany();
    await db.mianjingQuestion.deleteMany();
    await db.mianjingCompany.deleteMany();
  });

  describe('备忘录', () => {
    const content = {
      title: '今天',
      color: '#FFF1A8',
      mode: 'list',
      lines: [{ text: '喝水', done: false }],
    };
    const add = async (title: string) => {
      const response = await request('POST', '/memos', { content: { ...content, title } });
      expect(response.status).toBe(201);
      return response.body.data;
    };
    const read = async (path: string) => {
      const response = await request('GET', '/memos' + path);
      expect(response.status).toBe(200);
      return response.body.data;
    };
    const version = (memo: { updatedAt: string }) => ({ updatedAt: memo.updatedAt });
    const manual = async () => (await read('?sort=manual&pageSize=100')).items;
    const titles = (items: { content: { title: string } }[]) => items.map((m) => m.content.title);

    it('私有列表不允许缓存，非法参数和空内容拒绝写入', async () => {
      const response = await fetch(origin + '/api/mianjing/memos', {
        headers: { Authorization: 'Bearer ' + adminToken },
      });
      expect(response.headers.get('cache-control')).toBe('no-store');
      await response.json();
      expect((await request('GET', '/memos?archived=1')).status).toBe(400);
      expect((await request('GET', '/memos?pageSize=101')).status).toBe(400);
      expect((await request('POST', '/memos', { content: { ...content, lines: [] } })).status).toBe(400);
      expect((await read('')).total).toBe(0);
    });

    it('账号初始为空，身份和所有权校验覆盖所有路径', async () => {
      const foreign = await db.mianjingMemo.create({ data: { userId: 1, content, position: 0 } });
      expect(await read('')).toEqual({ items: [], total: 0, page: 1, pageSize: 12 });
      for (const token of [guestToken, visitorToken, null]) {
        for (const method of ['GET', 'POST']) {
          const res = await request(method, '/memos', method === 'POST' ? { content } : undefined, token);
          expect(res.status).toBe(token ? 403 : 401);
        }
      }
      expect((await request('POST', '/memos', { content, userId: 1 })).status).toBe(400);
      const stamp = { updatedAt: foreign.updatedAt.toISOString() };
      const paths: [string, string, unknown][] = [
        ['GET', '', undefined], ['PATCH', '', { content, ...stamp }],
        ['PATCH', '/position', { position: 0, ...stamp }], ['POST', '/archive', stamp],
        ['POST', '/restore', { placement: 'first', ...stamp }], ['DELETE', '', stamp],
      ];
      for (const [method, suffix, body] of paths) {
        expect((await request(method, '/memos/' + foreign.id + suffix, body)).status).toBe(404);
      }
      await add('仅自己可见');
      expect(await db.mianjingMemo.findUnique({ where: { id: foreign.id } })).toEqual(foreign);
    });

    it('编辑、改色、勾选保持位置和创建时间，过期写入及直接删除返回冲突', async () => {
      const note = await add('今天');
      const path = '/memos/' + note.id;
      expect(note).toMatchObject({ position: 0, content, archivedAt: null });
      expect(note).not.toHaveProperty('userId');
      expect(await read('/' + note.id)).toEqual(note);
      expect((await request('DELETE', path, version(note))).status).toBe(409);
      const changed = { ...content, title: '', color: '#CCF0D4', lines: [{ text: '喝水', done: true }] };
      const res = await request('PATCH', path, { content: changed, ...version(note) });
      expect(res.status).toBe(200);
      const saved = res.body.data;
      expect(saved).toMatchObject({ content: changed, position: 0, createdAt: note.createdAt });
      expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(note.updatedAt));
      expect((await request('PATCH', path, { content, ...version(note) })).status).toBe(409);
      expect((await request('POST', path + '/archive', version(note))).status).toBe(409);
      expect((await request('PATCH', path + '/position', { position: 1, ...version(saved) })).status).toBe(400);
      expect(await read('/' + note.id)).toEqual(saved);
    });

    it.each([0, 1, 6, 7, 12, 13, 25])('新旧排序稳定，%i 张在手机和桌面正确分页', async (count) => {
      const data = Array.from({ length: count }, (_, position) => ({
        content: { ...content, title: String(position) },
        userId: 2, position, createdAt: new Date(1700000000000 + position),
      }));
      if (count) await db.mianjingMemo.createMany({ data });
      const expected = data.map((note) => note.content.title);
      expect(titles(await manual())).toEqual(expected);
      for (const pageSize of [6, 12]) {
        const names: string[] = [];
        for (let page = 1; page <= Math.ceil(count / pageSize) + 1; page++) {
          const result = await read('?page=' + page + '&pageSize=' + pageSize);
          expect(result).toMatchObject({ page, pageSize, total: count });
          expect(result.items).toHaveLength(Math.max(0, Math.min(pageSize, count - (page - 1) * pageSize)));
          names.push(...titles(result.items));
        }
        expect(names).toEqual([...expected].reverse());
      }
    });

    it('只检索标题和实际内容，包含折叠清单，按字面匹配特殊字符并按状态隔离', async () => {
      await add('项目 Tea');
      const lines = ['一', '二', '三', '四', "TEA 100%_O'Brien"].map((text) => ({ text, done: true }));
      const hidden = await request('POST', '/memos', { content: { ...content, lines } });
      expect(hidden.status).toBe(201);
      await request('POST', '/memos', { content: {
        ...content, mode: 'text', lines: [{ text: '正文 tea', done: false }],
      } });
      const search = (keyword: string, params = '') => read('?keyword=' + encodeURIComponent(keyword) + params);
      expect((await search(' tea ', '&pageSize=2&page=2')).items).toHaveLength(1);
      expect((await search('项目')).total).toBe(1);
      expect((await search('正文')).total).toBe(1);
      for (const word of ['lines', 'true', 'FFF1A8', "' OR 1=1 --"]) {
        expect((await search(word)).total).toBe(0);
      }
      expect((await search("%_O'")).total).toBe(1);
      const note = await read('/' + hidden.body.data.id);
      await request('POST', '/memos/' + note.id + '/archive', version(note));
      expect((await search('tea')).total).toBe(2);
      expect((await search('tea', '&archived=true')).total).toBe(1);
    });

    it('跨页移动只影响目标区间，撕下后保留原位，支持原位撤销和首位贴回', async () => {
      await db.mianjingMemo.createMany({ data: Array.from({ length: 14 }, (_, position) => ({
        content: { ...content, title: String(position) }, userId: 2, position,
        createdAt: new Date(1700000000000 - position),
      })) });
      const before = await manual();
      const note = before[12];
      const path = '/memos/' + note.id;
      const moved = await request('PATCH', path + '/position', { position: 10, ...version(note) });
      expect(moved.status).toBe(200);
      const after = await manual();
      expect(titles(after.slice(9))).toEqual(['9', '12', '10', '11', '13']);
      expect(after[9]).toEqual(before[9]);
      expect(Date.parse(after[11].updatedAt)).toBeGreaterThan(Date.parse(before[10].updatedAt));
      expect((await request('POST', '/memos/' + before[10].id + '/archive', version(before[10]))).status).toBe(409);
      expect(after[13]).toEqual(before[13]);
      expect((await read('?page=2')).items[0].id).toBe(note.id);
      const archived = (await request('POST', path + '/archive', version(moved.body.data))).body.data;
      expect(archived.archivedAt).toBeTruthy();
      expect((await read('?archived=true')).items).toEqual([archived]);
      expect((await request('PATCH', path, { content, ...version(archived) })).status).toBe(409);
      expect((await request('POST', path + '/restore', { ...version(note), placement: 'first' })).status).toBe(409);
      const undo = await request('POST', path + '/restore', { ...version(archived), placement: 'original' });
      expect(undo.body.data).toMatchObject({ position: 10, archivedAt: null });
      expect(titles(await manual())).toEqual(titles(after));
      const end = await request('PATCH', path + '/position', { position: 13, ...version(undo.body.data) });
      expect(end.body.data.position).toBe(13);
      const torn = (await request('POST', path + '/archive', version(end.body.data))).body.data;
      const restored = await request('POST', path + '/restore', { ...version(torn), placement: 'first' });
      expect(restored.body.data.position).toBe(0);
      expect((await manual())[0].id).toBe(note.id);
      expect((await read('?archived=true')).total).toBe(0);
    });

    it('撕下按时间倒序，恢复位置越界时放到末尾，永久删除校验版本', async () => {
      await add('旧');
      await add('新');
      const [a, b] = await manual();
      const archive = async (note: typeof a) => (await request('POST', '/memos/' + note.id + '/archive', version(note))).body.data;
      const old = await archive(b);
      // Fix the earlier timestamp so the order test does not depend on clock resolution.
      await db.mianjingMemo.update({ where: { id: b.id }, data: { archivedAt: new Date(1) } });
      const recent = await archive(a);
      expect(titles((await read('?archived=true')).items)).toEqual(['新', '旧']);
      const res = await request('POST', '/memos/' + b.id + '/restore', { placement: 'original', ...version(old) });
      expect(res.body.data.position).toBe(0);
      expect((await request('DELETE', '/memos/' + a.id, version(a))).status).toBe(409);
      expect((await request('DELETE', '/memos/' + a.id, version(recent))).status).toBe(200);
      expect((await request('GET', '/memos/' + a.id)).status).toBe(404);
    });

    it('并发创建位置连续，并发改写与排序只有一份旧版本能保存', async () => {
      await Promise.all(['a', 'b', 'c', 'd'].map(add));
      const rows = await manual();
      expect(rows.map((r: { position: number }) => r.position)).toEqual([0, 1, 2, 3]);
      const path = '/memos/' + rows[0].id;
      const edits = await Promise.all(['甲', '乙'].map((title) => request('PATCH', path, {
        content: { ...content, title }, ...version(rows[0]),
      })));
      expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
      const current = await read('/' + rows[0].id);
      const moves = await Promise.all([1, 3].map((position) => request('PATCH', path + '/position', {
        position, ...version(current),
      })));
      expect(moves.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await manual()).map((r: { position: number }) => r.position)).toEqual([0, 1, 2, 3]);
    });

    it('缺少备忘录迁移时健康检查返回 503', async () => {
      await control.query('ALTER TABLE mianjing_memos RENAME TO mianjing_memos_hidden');
      try {
        expect((await request('GET', '/health', undefined, null)).status).toBe(503);
      } finally {
        await control.query('ALTER TABLE mianjing_memos_hidden RENAME TO mianjing_memos');
      }
      expect((await request('GET', '/health', undefined, null)).body.data.capabilities).toContain('memos-v1');
    });
  });

  it('个人数据默认空，管理员和游客身份隔离，跨账号引用返回 404', async () => {
    for (const path of ['/notebooks', '/notebook-types', '/focus-tasks', '/focus-records']) {
      expect(await request('GET', path)).toMatchObject({
        status: 200,
        body: { success: true, data: [] },
      });
      expect((await request('GET', path, undefined, null)).status).toBe(401);
      expect((await request('GET', path, undefined, guestToken)).status).toBe(403);
      expect((await request('GET', path, undefined, visitorToken)).status).toBe(403);
    }
    const foreign = await db.mianjingNotebook.create({ data: { userId: 1, name: '他人题本' } });
    const category = await db.mianjingNotebookType.create({
      data: { userId: 1, name: '他人分类', position: 1 },
    });
    const own = (await request('POST', '/notebooks', { name: '自己的题本' })).body.data;
    const link = { title: '两数之和', url: 'https://leetcode.cn/problems/two-sum/' };
    expect(
      (await request('GET', '/notebooks')).body.data.map((book: { id: string }) => book.id),
    ).toEqual([own.id]);
    expect((await request('GET', '/notebooks/' + foreign.id)).status).toBe(404);
    expect((await request('PATCH', '/notebooks/' + foreign.id, { name: '修改' })).status).toBe(404);
    expect(
      (
        await request('POST', '/notebooks/' + own.id + '/problems', {
          ...link,
          typeId: category.id,
        })
      ).status,
    ).toBe(404);
    expect((await request('POST', '/notebooks', { name: '越权', userId: 1 })).status).toBe(400);
    expect((await request('POST', '/focus-tasks', { title: '越权任务' }, guestToken)).status).toBe(
      403,
    );
  });

  it('题本卡片、类型维护、录入顺序和计数走真实数据库', async () => {
    const created = await request('POST', '/notebooks', { name: '  算法  ', cover: 'mars' });
    expect(created).toMatchObject({
      status: 201,
      body: { data: { name: '算法', cover: 'mars', problemCount: 0 } },
    });
    const path = '/notebooks/' + created.body.data.id;
    const renamed = await request('PATCH', path, { name: '算法二刷', cover: 'nebula' });
    expect(renamed.body.data).toMatchObject({
      id: created.body.data.id,
      createdAt: created.body.data.createdAt,
      cover: 'nebula',
    });
    const type = (await request('POST', '/notebook-types', { name: 'Array' })).body.data;
    expect((await request('POST', '/notebook-types', { name: ' array ' })).status).toBe(409);
    const punctuation = await request('POST', '/notebook-types', { name: 'A_B' });
    expect(punctuation.status).toBe(201);
    expect((await request('POST', '/notebook-types', { name: 'A1B' })).status).toBe(201);
    expect((await request('POST', '/notebook-types', { name: 'a_b' })).status).toBe(409);

    expect(
      (await request('PATCH', '/notebook-types/' + type.id, { name: '数组' })).body.data.name,
    ).toBe('数组');
    const invalid = {
      title: '非法链接',
      url: 'https://leetcode.cn.example.test/problems/two-sum/',
    };
    expect((await request('POST', path + '/problems', invalid)).status).toBe(400);
    const add = (title: string) =>
      request('POST', path + '/problems', {
        title,
        url: 'https://leetcode.cn/problems/two-sum/',
        typeId: type.id,
      });
    const first = (await add('第一道')).body.data;
    await add('第二道');
    expect(
      (await request('GET', path)).body.data.problems.map(
        (problem: { title: string }) => problem.title,
      ),
    ).toEqual(['第一道', '第二道']);
    expect((await request('GET', '/notebook-types')).body.data[0]).toEqual({
      id: type.id,
      name: '数组',
      problemCount: 2,
    });
    const progress = path + '/problems/' + first.id + '/progress';
    const increments = await Promise.all(
      Array.from({ length: 5 }, () => request('PATCH', progress, { kind: 'increment' })),
    );
    expect(
      increments.map((result) => result.body.data.practiceCount).sort((a, b) => a - b),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(
      (await request('PATCH', progress, { kind: 'mastery', mastery: 'good' })).body.data.mastery,
    ).toBe('good');
    expect(
      (await request('PATCH', progress, { kind: 'count', count: Number.MAX_SAFE_INTEGER })).body
        .data.practiceCount,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect((await request('PATCH', progress, { kind: 'increment' })).status).toBe(409);
    expect((await request('DELETE', '/notebook-types/' + type.id)).status).toBe(200);
    expect(
      (await request('GET', path)).body.data.problems.map(
        (problem: { typeId: string | null }) => problem.typeId,
      ),
    ).toEqual([null, null]);
    expect((await request('DELETE', path)).status).toBe(200);
    expect(await db.mianjingNotebookProblem.count()).toBe(0);
  });

  it('新旧题支持三个有序标签、独立修改题号和进度、删除后保留其余标签', async () => {
    const book = (await request('POST', '/notebooks', { name: '高频' })).body.data;
    const path = '/notebooks/' + book.id;
    const ids: string[] = [];
    for (const name of ['链表', '快慢指针', '哈希', '其他']) {
      ids.push((await request('POST', '/notebook-types', { name })).body.data.id);
    }
    const [a, b, c] = ids;
    const input = { title: '环形链表', url: 'https://leetcode.cn/problems/linked-list-cycle/' };
    const old = (await request('POST', path + '/problems', { ...input, typeId: null })).body.data;
    expect(old).toMatchObject({ typeIds: [], leetcodeNumber: null });
    const item = path + '/problems/' + old.id;
    const patch = (data: unknown) => request('PATCH', item, data);
    expect((await patch({ typeIds: [b, a, c] })).body.data).toMatchObject({
      typeIds: [b, a, c],
      typeId: b,
    });
    expect((await patch({ leetcodeNumber: 141 })).body.data).toMatchObject({
      typeIds: [b, a, c],
      leetcodeNumber: 141,
    });
    expect(
      (await request('PATCH', item + '/progress', { kind: 'increment' })).body.data.typeIds,
    ).toEqual([b, a, c]);
    for (const bad of [
      {},
      { typeIds: ids },
      { typeIds: [a, a] },
      { title: '改名' },
      ...[0, -1, 1.5, 2147483648, '12'].map((leetcodeNumber) => ({ leetcodeNumber })),
    ]) {
      expect((await patch(bad)).status).toBe(400);
    }
    const other = await db.mianjingNotebookType.create({
      data: { userId: 1, name: '私有', position: 1 },
    });
    expect((await patch({ typeIds: [a, other.id], leetcodeNumber: 1 })).status).toBe(404);
    expect((await request('PATCH', item, { typeIds: [] }, guestToken)).status).toBe(403);
    expect((await request('PATCH', item, { typeIds: [] }, visitorToken)).status).toBe(403);
    expect((await request('POST', path + '/problems', { ...input, typeIds: ids })).status).toBe(
      400,
    );
    const next = await request('POST', path + '/problems', {
      ...input,
      typeIds: [a, c],
      leetcodeNumber: 141,
    });
    expect(next.body.data).toMatchObject({ typeIds: [a, c], typeId: a, leetcodeNumber: 141 });
    expect(
      (await request('GET', '/notebook-types')).body.data.map(
        (t: { problemCount: number }) => t.problemCount,
      ),
    ).toEqual([2, 1, 2, 0]);
    await request('DELETE', '/notebook-types/' + b);
    expect((await request('GET', path)).body.data.problems[0]).toMatchObject({
      typeIds: [a, c],
      typeId: a,
      leetcodeNumber: 141,
      practiceCount: 1,
    });
    expect(
      (await db.mianjingNotebookProblem.findUniqueOrThrow({ where: { id: old.id } })).typeId,
    ).toBe(a);
    expect((await patch({ typeIds: [], leetcodeNumber: null })).body.data).toMatchObject({
      typeIds: [],
      typeId: null,
      leetcodeNumber: null,
      practiceCount: 1,
    });
  });

  it('任务完成可恢复，记录保留任务快照，删除后重试不能复活记录', async () => {
    const task = (await request('POST', '/focus-tasks', { title: '复习数组' })).body.data;
    const taskPath = '/focus-tasks/' + task.id;
    const completed = (await request('PATCH', taskPath, { completed: true })).body.data;
    expect(completed.completedAt).toEqual(expect.any(Number));
    expect((await request('PATCH', taskPath, { completed: true })).body.data.completedAt).toBe(
      completed.completedAt,
    );
    expect(
      (await request('PATCH', taskPath, { completed: false })).body.data.completedAt,
    ).toBeNull();

    const openedAt = Date.UTC(2026, 11, 6, 2);
    const input = {
      openedAt,
      endedAt: openedAt + 35 * 60_000,
      elapsedMs: 25 * 60_000 + 59_999,
      mode: 'count-up',
      status: 'completed',
      task: { id: task.id, title: '复习数组' },
    };
    const path = '/focus-records/' + randomUUID();
    await request('PATCH', taskPath, { title: '复习动态规划' });
    const version = async () => (await request('GET', '/focus-session')).body.data.recordsRevision;
    expect(await version()).toBe('0');
    const saves = await Promise.all([request('PUT', path, input), request('PUT', path, input)]);
    expect(saves.map((result) => result.status).sort()).toEqual([200, 201]);
    expect(await version()).toBe('1');
    expect((await request('GET', '/focus-records?versioned=1')).body.data)
      .toEqual({ records: [saves[0]?.body.data], recordsRevision: '1' });
    expect(saves[0]?.body.data).toEqual(saves[1]?.body.data);
    expect(saves[0]?.body.data).toMatchObject({
      elapsedMs: input.elapsedMs,
      reward: { grade: 'regular', count: 1 },
      task: input.task,
    });
    expect((await request('DELETE', taskPath)).status).toBe(200);
    expect((await request('GET', '/focus-records')).body.data[0].task).toEqual({
      id: null,
      title: '复习数组',
    });
    expect(await version()).toBe('2');
    const afterRemoval = await request('PUT', '/focus-records/' + randomUUID(), input);
    expect(afterRemoval).toMatchObject({
      status: 201,
      body: { data: { task: { id: null, title: '复习数组' } } },
    });

    expect((await request('DELETE', path)).status).toBe(200);
    expect(await version()).toBe('4');
    expect((await request('PUT', path, input)).status).toBe(410);
    expect((await request('GET', '/focus-records')).body.data).toHaveLength(1);
    expect(await db.mianjingFocusRecord.count({ where: { deletedAt: { not: null } } })).toBe(1);
  });

  it('多任务分配保存在同一条专注记录，校验比例并保留任务快照', async () => {
    const first = (await request('POST', '/focus-tasks', { title: '复习数组' })).body.data;
    const second = (await request('POST', '/focus-tasks', { title: '整理错题' })).body.data;
    const allocations = [
      { id: first.id, title: first.title, percent: 40 },
      { id: second.id, title: second.title, percent: 60 },
    ];
    const openedAt = Date.UTC(2026, 11, 6, 2);
    const path = '/focus-records/' + randomUUID();
    const input = {
      openedAt,
      endedAt: openedAt + 9317,
      elapsedMs: 9317,
      mode: 'count-up',
      status: 'completed',
      allocations,
    };
    expect(
      (
        await request('PUT', path, {
          ...input,
          allocations: [allocations[0], { ...allocations[1], percent: 50 }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request('PUT', path, {
          ...input,
          allocations: [allocations[0], { ...allocations[0], percent: 60 }],
        })
      ).status,
    ).toBe(400);
    const foreign = await db.mianjingFocusTask.create({
      data: { userId: 1, title: '其他用户任务' },
    });
    expect(
      (
        await request('PUT', path, {
          ...input,
          allocations: [allocations[0], { ...allocations[1], id: foreign.id }],
        })
      ).status,
    ).toBe(404);

    expect((await request('PUT', path, input)).status).toBe(201);
    expect((await request('PUT', path, input)).status).toBe(200);
    await request('DELETE', '/focus-tasks/' + first.id);
    expect((await request('GET', '/focus-records')).body.data).toEqual([
      expect.objectContaining({
        allocations,
        elapsedMs: 9317,
        reward: { grade: 'regular', count: 0.5 },
      }),
    ]);
  });

  it('番茄奖励由后端按实际时长结算，倒计时提前结束只计时长', async () => {
    const openedAt = Date.UTC(2026, 11, 6, 2);
    const data = (minutes: number, status = 'completed', mode = 'countdown') => ({
      openedAt,
      endedAt: openedAt + minutes * 60_000,
      elapsedMs: minutes * 60_000,
      mode,
      status,
    });
    for (const [minutes, grade, count] of [
      [24, 'regular', 0.5],
      [25, 'regular', 1],
      [26, 'silver', 1],
      [45, 'silver', 1],
      [46, 'gold', 1],
    ] as const) {
      expect(
        (await request('PUT', '/focus-records/' + randomUUID(), data(minutes))).body.data.reward,
      ).toEqual({ grade, count });
    }
    expect(
      (await request('PUT', '/focus-records/' + randomUUID(), data(25, 'ended-early'))).body.data,
    ).toMatchObject({ status: 'ended-early', elapsedMs: 25 * 60_000, reward: null });
    expect(
      (await request('PUT', '/focus-records/' + randomUUID(), data(25, 'ended-early', 'count-up')))
        .status,
    ).toBe(400);
  });

  it('子任务限同账号两层，父任务须手动完成并在删除前清空子任务', async () => {
    const root = (await request('POST', '/focus-tasks', { title: '项目' })).body.data;
    expect(root.parentId).toBeNull();
    const foreign = await db.mianjingFocusTask.create({
      data: { userId: 1, title: '其他用户项目' },
    });
    expect(
      (await request('POST', '/focus-tasks', { title: '跨账号', parentId: foreign.id })).status,
    ).toBe(404);
    const childResponse = await request('POST', '/focus-tasks', {
      title: '实现',
      parentId: root.id,
    });
    expect(childResponse.status).toBe(201);
    const child = childResponse.body.data;
    expect(child.parentId).toBe(root.id);
    expect((await request('GET', '/focus-tasks')).body.data).toContainEqual(child);
    expect(
      (await request('POST', '/focus-tasks', { title: '第三层', parentId: child.id })).status,
    ).toBe(409);
    const rootPath = '/focus-tasks/' + root.id;
    const childPath = '/focus-tasks/' + child.id;
    expect((await request('PATCH', rootPath, { completed: true })).status).toBe(409);
    expect((await request('DELETE', rootPath)).status).toBe(409);
    expect((await request('PATCH', childPath, { completed: true })).status).toBe(200);
    expect(
      (await db.mianjingFocusTask.findUnique({ where: { id: root.id } }))?.completedAt,
    ).toBeNull();
    expect((await request('PATCH', rootPath, { completed: true })).status).toBe(200);
    expect((await request('PATCH', childPath, { completed: false })).status).toBe(409);
    expect(
      (await request('POST', '/focus-tasks', { title: '后续', parentId: root.id })).status,
    ).toBe(409);
    expect((await request('PATCH', rootPath, { completed: false })).status).toBe(200);
    expect((await request('PATCH', childPath, { completed: false })).status).toBe(200);
    expect((await request('DELETE', childPath)).status).toBe(200);
    expect((await request('DELETE', rootPath)).status).toBe(200);
  });

  it('子任务记录保留父任务快照，拒绝无关归属，且同一轮只保存一次', async () => {
    const addTask = async (title: string, parentId?: string) =>
      (await request('POST', '/focus-tasks', { title, parentId })).body.data;
    const { id, title } = await addTask('项目');
    const other = await addTask('另一项目');
    const first = await addTask('实现', id);
    const second = await addTask('验证', id);
    const parentTask = { id, title };
    const task = { id: first.id, title: first.title };
    const allocations = [
      { ...task, percent: 40 },
      { id: second.id, title: second.title, percent: 60 },
    ];
    const openedAt = Date.UTC(2026, 11, 6, 2);
    const input = {
      openedAt,
      endedAt: openedAt + 60_000,
      elapsedMs: 60_000,
      mode: 'count-up',
      status: 'completed',
    };
    const singlePath = '/focus-records/' + randomUUID();
    const multiPath = '/focus-records/' + randomUUID();
    expect(
      (
        await request('PUT', singlePath, {
          ...input,
          task,
          parentTask: { id: other.id, title: other.title },
        })
      ).status,
    ).toBe(409);
    expect((await request('PUT', singlePath, { ...input, parentTask })).status).toBe(400);
    expect((await request('PUT', singlePath, { ...input, task, parentTask })).status).toBe(201);
    expect((await request('PUT', multiPath, { ...input, allocations, parentTask })).status).toBe(
      201,
    );
    expect((await request('DELETE', '/focus-tasks/' + first.id)).status).toBe(200);
    expect((await request('PATCH', '/focus-tasks/' + id, { title: '新项目名' })).status).toBe(200);
    expect((await request('PUT', multiPath, { ...input, allocations, parentTask })).status).toBe(
      200,
    );
    const records = (await request('GET', '/focus-records')).body.data;
    expect(records).toHaveLength(2);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          parentTask,
          task: { id: null, title: first.title },
          elapsedMs: 60_000,
        }),
        expect.objectContaining({ parentTask, allocations, elapsedMs: 60_000 }),
      ]),
    );
  });

  it('读取历史父任务部分用时，写接口拒绝指定历史归属用时', async () => {
    const parent = (await request('POST', '/focus-tasks', { title: '项目' })).body.data;
    const child = (
      await request('POST', '/focus-tasks', { title: '子任务', parentId: parent.id })
    ).body.data;
    const other = (await request('POST', '/focus-tasks', { title: '其他事项' })).body.data;
    const id = randomUUID();
    const path = '/focus-records/' + id;
    const openedAt = Date.UTC(2026, 11, 6, 2);
    const input = {
      openedAt,
      endedAt: openedAt + 60_000,
      elapsedMs: 60_000,
      mode: 'count-up',
      status: 'completed',
      allocations: [
        { id: child.id, title: child.title, percent: 40 },
        { id: other.id, title: other.title, percent: 60 },
      ],
    };
    const parentTask = { id: parent.id, title: parent.title, elapsedMs: 24_000 };
    expect((await request('PUT', path, { ...input, parentTask })).status).toBe(400);
    expect((await request('PUT', path, input)).status).toBe(201);
    await db.mianjingFocusRecord.update({ where: { id }, data: { parentTask } });
    expect((await request('GET', '/focus-records')).body.data).toEqual([
      expect.objectContaining({ id, elapsedMs: 60_000, allocations: input.allocations, parentTask }),
    ]);
  });

  it('账号只开始一轮，跨端同步暂停、确认及幂等保存', async () => {
    const read = () => request('GET', '/focus-session');
    const act = (body: object) => request('POST', '/focus-session/actions', body);
    const initial = (await read()).body.data;
    const starts = await Promise.all([
      act({ action: 'start', revision: initial.revision }),
      act({ action: 'start', revision: initial.revision }),
    ]);
    expect(starts.map(({ status }) => status).sort()).toEqual([200, 409]);
    const running = (await read()).body.data;
    expect(running.phase).toBe('running');
    const roundId = running.round.id;
    await db.mianjingFocusSession.update({
      where: { userId: 2 },
      data: { runningSince: new Date(running.serverNow - 5000) },
    });
    const pause = await act({ action: 'pause', revision: running.revision, roundId });
    expect(pause.body.data.session.phase).toBe('paused');
    const paused = (await read()).body.data;
    expect(paused.round.elapsedMs).toBeGreaterThanOrEqual(5000);
    const review = await act({ action: 'finish', revision: paused.revision, roundId });
    expect(review.body.data.session.pending.id).toBe(roundId);
    expect((await request('GET', '/focus-records')).body.data).toHaveLength(0);
    const input = { action: 'save', revision: review.body.data.session.revision, roundId, elapsedMs: 6000 };
    const results = await Promise.all([act(input), act(input)]);
    expect(results.map(({ status }) => status)).toEqual([200, 200]);
    const records = (await request('GET', '/focus-records')).body.data;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: roundId, elapsedMs: 6000 });
    expect(results.map(r => r.body.data.session.recordsRevision)).toEqual(['1', '1']);
    expect((await request('GET', '/focus-records?versioned=1')).body.data)
      .toEqual({ records, recordsRevision: '1' });
  });

  it('跨组专注校验归属、锁定父任务、按 ID 补选并只保存一条记录', async () => {
    const add = (title: string, parentId?: string, userId = 2) =>
      db.mianjingFocusTask.create({ data: { userId, title, parentId } });
    const a = await add('项目');
    const b = await add('简历');
    const direct = await add('阅读');
    const x = await add('修改', a.id);
    const y = await add('修改', b.id);
    const extra = await add('补选', a.id);
    const other = await add('其他', (await add('另一组')).id);
    const foreign = await add('其他人', undefined, 1);
    const act = (input: object) => request('POST', '/focus-session/actions', input);
    const config = { action: 'configure', revision: 0, selectionMode: 'multi',
      selectedParentIds: [a.id, b.id, direct.id], multiExcludedSubtaskIds: [extra.id] };
    for (const invalid of [a.id, foreign.id, y.id]) {
      expect((await act({ ...config, selectedParentIds: [a.id, invalid] })).status).toBe(409);
    }
    const empty = (await act({ ...config, multiExcludedSubtaskIds: [extra.id, x.id] })).body.data.session;
    expect(empty.canStart).toBe(false);
    expect((await act({ action: 'start', revision: empty.revision })).status).toBe(409);
    const ready = (await act({ ...config, revision: empty.revision })).body.data.session;
    expect(ready.canStart).toBe(true);
    const start = (await act({ action: 'start', revision: ready.revision })).body.data.session;
    expect(start.round.tasks).toMatchObject([
      { id: x.id, parentTask: { id: a.id } },
      { id: y.id, parentTask: { id: b.id } },
      { id: direct.id, parentTask: { id: direct.id } },
    ]);
    expect((await request('PATCH', '/focus-tasks/' + b.id, { title: '改名' })).status).toBe(409);
    const roundId = start.round.id;
    await db.mianjingFocusSession.update({
      where: { userId: 2 }, data: { runningSince: new Date(start.serverNow - 5000) },
    });
    const review = (await act({ action: 'finish', revision: start.revision, roundId })).body.data.session;
    const taskShares = [y.id, extra.id, direct.id, x.id].map((id, i) => ({ id, percent: (i + 1) * 10 }));
    const input = { action: 'save', roundId, revision: review.revision, elapsedMs: 3600000,
      additionalTaskIds: [extra.id], taskShares };
    expect((await act({ ...input, additionalTaskIds: [other.id] })).status).toBe(409);
    expect((await act({ ...input, taskShares: taskShares.slice(1) })).status).toBe(400);
    expect((await act({ ...input, taskShares: taskShares.map(t => ({ ...t, id: y.id })) })).status).toBe(400);
    const saved = (await act(input)).body.data;
    expect(saved.record.allocations).toMatchObject([
      { id: x.id, percent: 40 }, { id: y.id, percent: 10 }, { id: direct.id, percent: 30 },
      { id: extra.id, percent: 20, parentTask: { id: a.id } },
    ]);
    expect(saved.session.multiExcludedSubtaskIds).toEqual([extra.id]);
    expect((await act(input)).status).toBe(200);
    expect((await request('GET', '/focus-records')).body.data).toHaveLength(1);
  });

  it.each([1, 2])('原有 %i 项时可按补选顺序保存，校验归属且不改变下轮选择', async (count) => {
    const act = (body: object) => request('POST', '/focus-session/actions', body);
    const add = async (title: string, parentId?: string, userId = 2) =>
      db.mianjingFocusTask.create({ data: { userId, title, parentId } });
    const parent = await add('项目');
    const a = await add('甲', parent.id);
    const b = await add('乙', parent.id);
    const c = await add('丙', parent.id);
    const d = await add('丁', parent.id);
    const foreign = await add('另一个账号', undefined, 1);
    const other = await add('另一组', (await add('其他')).id);
    const excludedSubtaskIds = [c.id, d.id, ...(count === 1 ? [b.id] : [])];
    const config = await act({ action: 'configure', revision: 0, selectedTaskId: parent.id, excludedSubtaskIds });
    const start = (await act({ action: 'start', revision: config.body.data.session.revision })).body.data.session;
    const roundId = start.round.id;
    await db.mianjingFocusSession.update({
      where: { userId: 2 }, data: { runningSince: new Date(start.serverNow - 5000) },
    });
    const review = (await act({ action: 'finish', revision: start.revision, roundId })).body.data.session;
    const original = review.pending.allocations ?? [review.pending.task];
    expect(original).toHaveLength(count);
    const shares = count === 1 ? [70, 10, 20] : [30, 40, 10, 20];
    const input = {
      action: 'save', roundId, revision: review.revision, elapsedMs: 60_000,
      additionalTaskIds: [d.id, c.id], shares,
    };
    for (const id of [foreign.id, other.id, randomUUID(), parent.id]) {
      expect((await act({ ...input, additionalTaskIds: [id, c.id] })).status).toBe(409);
    }
    for (const id of [a.id, c.id]) {
      expect((await act({ ...input, additionalTaskIds: [id, c.id] })).status).toBe(400);
    }
    expect((await act({ ...input, shares: [50, 50] })).status).toBe(400);
    expect((await act({ ...input, shares: shares.map(() => 0) })).status).toBe(400);
    await db.mianjingFocusTask.update({ where: { id: c.id }, data: { completedAt: new Date() } });
    expect((await act(input)).status).toBe(409);
    expect((await request('GET', '/focus-session')).body.data.phase).toBe('review');
    expect(await db.mianjingFocusRecord.count()).toBe(0);
    await db.mianjingFocusTask.update({ where: { id: c.id }, data: { completedAt: null, title: '新丙' } });
    const result = await act(input);
    expect(result.status).toBe(200);
    const { session, record } = result.body.data;
    expect(session.excludedSubtaskIds).toEqual(config.body.data.session.excludedSubtaskIds);
    expect(record.task).toBeUndefined();
    expect(record.parentTask.id).toBe(parent.id);
    expect(record.allocations).toEqual(
      [...original, d, { ...c, title: '新丙' }].map(({ id, title }, index) => ({ id, title, percent: shares[index] })),
    );
    expect((await act(input)).body.data.record).toEqual(record);
    expect(await db.mianjingFocusRecord.count()).toBe(1);
  });

  it('获取模型与保存前测试仅限本人，临时密钥不落库，已保存密钥绑定原地址', async () => {
    const provider = loadBuilt('../dist/modules/mianjing/ai-provider');
    const list = vi.spyOn(provider, 'listModels').mockResolvedValue(['demo-a', 'demo-b']);
    const chat = vi.spyOn(provider, 'complete').mockResolvedValue('OK');
    const baseUrl = 'https://example.invalid/v1';
    const key = 'fixture-draft-only';
    const model = 'demo-b';
    try {
      const draft = { baseUrl, key };
      expect((await request('POST', '/ai/models', draft, guestToken)).status).toBe(403);
      expect((await request('POST', '/ai/test', { ...draft, model }, null)).status).toBe(401);
      expect((await request('POST', '/ai/models', { ...draft, baseUrl: 'https://127.0.0.1' })).status).toBe(400);
      expect(list).not.toHaveBeenCalled();
      const result = await request('POST', '/ai/models', draft);
      expect(result.body.data).toEqual({ models: ['demo-a', 'demo-b'] });
      expect((await request('POST', '/ai/test', { ...draft, model })).body.data.ms).toBeGreaterThanOrEqual(0);
      expect(chat).toHaveBeenCalledWith({ ...draft, model }, 'Reply OK', 'ping', expect.any(AbortSignal));
      expect(await db.mianjingAiConfig.count()).toBe(0);

      const { id } = (await request('POST', '/ai/configs', {
        ...draft, model, name: 'example', approved: true, enabled: true,
      })).body.data;
      expect((await request('POST', '/ai/models', { id, baseUrl: baseUrl + '/other' })).status).toBe(400);
      expect(list).toHaveBeenCalledTimes(1);
      expect((await request('POST', '/ai/models', { id, baseUrl })).status).toBe(200);
      expect((await request('POST', '/ai/test', { id, baseUrl, model: 'demo-a' })).status).toBe(200);
      expect(chat.mock.calls[1][0]).toMatchObject({ id, baseUrl, model: 'demo-a' });
      expect((await db.mianjingAiConfig.findFirst())?.model).toBe(model);
      list.mockRejectedValueOnce(new Error(key));
      const failed = await request('POST', '/ai/models', draft);
      expect(failed.status).toBe(502);
      expect(JSON.stringify(failed.body)).not.toContain(key);
    } finally {
      list.mockRestore();
      chat.mockRestore();
    }
  });

  it('归因授权、密文存储、主备切换、一次性领取及校正时间保存', async ({ onTestFinished }) => {
    const gate = loadBuilt('../dist/modules/mianjing/attribution-feature');
    const enabled = vi.spyOn(gate, 'isAttributionEnabled').mockReturnValue(true);
    onTestFinished(() => enabled.mockRestore());
    const base = '/focus-attributions';
    const provider = loadBuilt('../dist/modules/mianjing/ai-provider');
    const mock = vi.spyOn(provider, 'complete').mockRejectedValueOnce(new Error('quota'))
      .mockResolvedValue('[{"i":0,"task":0,"reading":false}]');
    try {
      const input = {name:'first', key:'example-only-abcdef', enabled:true, approved:true,
        model:'demo1',baseUrl:'https://example.invalid/v1'};
      expect((await request('POST','/ai/configs',input,guestToken)).status).toBe(403);
      const first = (await request('POST','/ai/configs',input)).body.data;
      expect(first.last4).toBe('cdef');
      expect(JSON.stringify(first)).not.toContain(input.key);
      expect((await db.mianjingAiConfig.findFirst())?.secret).not.toContain(input.key);
      await request('POST','/ai/configs',{...input,name:'second',model:'demo2'});
      const verifier=randomBytes(32).toString('base64url');
      await request('POST','/focus-devices/authorize',{challenge:createHash('sha256').update(verifier).digest('base64url')});
      const token=(await request('POST','/focus-devices/exchange',{verifier},null)).body.data.token;
      const deviceId=(await request('GET','/focus-devices')).body.data[0].id;
      const roundId=randomUUID(),toMs=Date.now(),fromMs=toMs-7200000;
      const items=['a','b'].map(title=>({id:randomUUID(),title}));
      await db.mianjingFocusSession.create({data:{userId:2,roundId,openedAt:new Date(fromMs+60000),endedAt:new Date(toMs),
        elapsedMs:7140000n,taskSnapshot:{items},spans:[[fromMs+60000,toMs]]}});
      const query={deviceId,requestId:randomUUID(),roundId,revision:0,draftVersion:'draft',fromMs,toMs,
        elapsedMs:7200000,shares:items.map(({id})=>({id,percent:50,locked:false}))};
      expect((await request('POST',base,query)).status).toBe(403);
      expect((await request('POST',base+'/device/grant')).status).toBe(403);
      const {grant}=(await request('POST',base+'/device/grant',{},token)).body.data;
      const report = { grant, state: 'ready', threads: 3, messages: 12, roots: 1, projects: 3,
        bytes: 2048, since: fromMs, updated: toMs };
      const reportPath = base + '/device/workspace';
      const commandPath = '/focus-devices/' + deviceId + '/workspace';
      expect((await request('POST', reportPath, report)).status).toBe(403);
      expect((await request('POST', reportPath, { ...report, path: 'private' }, token)).status).toBe(400);
      expect((await request('POST', reportPath, report, token)).status).toBe(200);
      const list = (await request('GET', '/focus-devices')).body.data;
      expect(list[0].workspace).toMatchObject({ state: 'ready', messages: 12 });
      expect(JSON.stringify(list)).not.toContain(grant);
      expect((await request('POST', commandPath, { action:'pause' }, guestToken)).status).toBe(403);
      expect((await request('POST', commandPath, { action:'pause' })).status).toBe(200);
      const poll = async () => (await request('GET', '/focus-session', undefined, token)).body.data;
      const command = (await poll()).workspaceCommand;
      expect(command.action).toBe('pause');
      expect((await request('POST', reportPath, { ...report, ack: command.id }, token)).status).toBe(200);
      expect((await poll()).workspaceCommand).toBeUndefined();
      const { createJob } = loadBuilt('../dist/modules/mianjing/attribution-jobs');
      const previous = await createJob(2, { ...query, requestId: randomUUID() });
      const lateClaim = await request('POST', base+'/device/claim', { grant, jobId: randomUUID() }, token);
      expect(lateClaim.body.data).toBeNull();
      const indexed = (await request('POST', base+'/device/claim', { grant, indexed: true, jobId: previous },token)).body.data;
      expect((await poll()).aiJobId).toBe(previous);
      expect((await request('GET', base+'/'+previous)).body.data.status).toBe('preparing');
      await request('DELETE',base+'/'+previous);
      expect((await poll()).aiJobId).toBeNull();
      expect((await request('POST', base+'/device/'+previous+'/evidence',
        { grant, ticket:indexed.ticket, last:true, events:[] },token)).status).toBe(409);
      const {jobId}=(await request('POST',base,query)).body.data;
      expect((await request('POST',base,query)).body.data.jobId).toBe(jobId);
      const claim=async()=> (await request('POST',base+'/device/claim',{grant},token)).body.data;
      const job=await claim();
      expect(job.spans).toEqual([[fromMs,toMs]]);
      expect(await claim()).toBeNull();
      const evidence={ticket:job.ticket,grant,last:true,events:[{at:fromMs+600000,thread:'a'.repeat(64),
        label:'demo',project:'b'.repeat(64),role:'user',text:'synthetic private message'}]};
      const send=()=>request('POST',base+'/device/'+jobId+'/evidence',evidence,token);
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(409);
      expect(mock).toHaveBeenCalledTimes(2);
      const done=(await request('GET',base+'/'+jobId)).body.data;
      expect(done.result).toMatchObject({fallback:true,used:['demo2'],direct:300000});
      expect(JSON.stringify(done)).not.toContain('synthetic private');
      expect(await db.mianjingFocusRecord.count()).toBe(0);
      // First batch succeeds. Both providers time out on the second batch.
      const retryId = await createJob(2, { ...query, requestId: randomUUID() });
      const retryJob = await claim();
      expect(retryJob.id).toBe(retryId);
      const path = base + '/device/' + retryId + '/evidence';
      const firstBatch = await request('POST', path, { ...evidence, ticket: retryJob.ticket, last: false }, token);
      expect(firstBatch.body.data.ticket).toEqual(expect.any(String));
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
        ms === 40_000 ? AbortSignal.abort() : timeout(ms),
      );
      try {
        mock.mockImplementationOnce(async (_row, _prompt, _input, signal) => signal.throwIfAborted())
          .mockImplementationOnce(async (_row, _prompt, _input, signal) => signal.throwIfAborted());
        const secondBatch = await request('POST', path, { ...evidence, ticket: firstBatch.body.data.ticket }, token);
        expect(secondBatch.status).toBe(200);
        expect(clock.mock.calls.filter(([ms]) => ms === 40_000)).toHaveLength(2);
        const failed = await request('GET', base + '/' + retryJob.id);
        expect(failed.body.data).toEqual({ status: 'model_timeout', result: null });
        expect(await db.mianjingFocusRecord.count()).toBe(0);
      } finally {
        clock.mockRestore();
      }
      await request('DELETE','/focus-devices/'+deviceId+'/attribution');
      expect((await request('POST', reportPath, report, token)).status).toBe(403);
      expect((await request('GET',base+'/'+retryId)).status).toBe(410);
      expect((await request('GET','/focus-session',undefined,token)).status).toBe(200);
      const saved=(await request('POST','/focus-session/actions',{action:'save',roundId,revision:0,
        shares:[60,40],elapsedMs:7200000,fromMs,toMs})).body.data.record;
      expect(saved).toMatchObject({openedAt:fromMs,endedAt:toMs,corrected:true});
    } finally { mock.mockRestore(); }
  });

  it('后台归因按片段补算，重放回执和重复点击不重复计费', async ({ onTestFinished }) => {
    const gate = loadBuilt('../dist/modules/mianjing/attribution-feature');
    const enabled = vi.spyOn(gate, 'isAttributionEnabled').mockReturnValue(true);
    onTestFinished(() => enabled.mockRestore());
    const provider=loadBuilt('../dist/modules/mianjing/ai-provider');
    const {turnKey}=loadBuilt('../dist/modules/mianjing/attribution-batches');
    const timings = vi.spyOn(console, 'info').mockImplementation(() => {});
    const seen:number[]=[];
    let fail=true;
    const mock=vi.spyOn(provider,'complete').mockImplementation(async(_row,_prompt,input)=>{
      const {events}=JSON.parse(String(input));
      seen.push(events[0].at);
      if(fail && events[0].text==='sample 0') throw Object.assign(new Error(),{code:'ETIMEDOUT'});
      return JSON.stringify(events.map(({i}: {i:number})=>({i,task:0,kind:'build',change:false})));
    });
    try {
      const first = (await request('POST','/focus-tasks',{title:'产品'})).body.data;
      const parent = (await request('POST','/focus-tasks',{title:'求职'})).body.data;
      const target = (await request('POST','/focus-tasks',{title:'简历',parentId:parent.id})).body.data;
      expect((await request('PATCH','/focus-tasks/'+target.id,{attributionNote:'复习技术细节'})).body.data.attributionNote).toBe('复习技术细节');
      const other = await db.mianjingFocusTask.create({data:{userId:1,title:'不可见'}});
      await request('POST','/ai/configs',{name:'test',key:'example-only-abcdef',enabled:true,approved:true,model:'test',baseUrl:'https://example.invalid/v1'});
      const verifier=randomBytes(32).toString('base64url');
      await request('POST','/focus-devices/authorize',{challenge:createHash('sha256').update(verifier).digest('base64url')});
      const token=(await request('POST','/focus-devices/exchange',{verifier},null)).body.data.token;
      const deviceId=(await request('GET','/focus-devices')).body.data[0].id;
      const base='/focus-attributions';
      const {grant}=(await request('POST',base+'/device/grant',{},token)).body.data;
      const roundId=randomUUID(),toMs=Date.now(),fromMs=toMs-10740000;
      await db.mianjingFocusSession.create({data:{userId:2,roundId,openedAt:new Date(fromMs),endedAt:new Date(toMs),elapsedMs:10740000n,taskSnapshot:{items:[{id:first.id,title:first.title}]},spans:[[fromMs,toMs]]}});
      const query={background:true,version:2,deviceId,requestId:randomUUID(),roundId,revision:0,draftVersion:'test',fromMs,toMs,elapsedMs:10740000,shares:[{id:first.id,percent:100,locked:false}]};
      const {createJob,submitSchema}=loadBuilt('../dist/modules/mianjing/attribution-jobs');
      const jobId=await createJob(2,submitSchema.parse(query));

      const url=base+'/'+jobId;
      const claim=async()=> (await request('POST',base+'/device/claim',{grant,selective:true},token)).body.data;
      const send=async(data:object)=>(await request('POST',base+'/device/'+jobId+'/evidence',{grant,...data},token));
      const poll=async(status:string)=>{
        let data;
        for(let i=0;i<150;i++){
          data=(await request('GET',url)).body.data;
          if(data?.status===status)return data;
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        throw Error('unexpected state '+data?.status);
      };
      const events=Array.from({length:45},(_,i)=>({thread:'a'.repeat(64),project:'b'.repeat(64),label:'same',role:'user',text:'sample '+i,at:fromMs+i*230000}));
      const manifest=events.map(e=>turnKey([e]));
      let {ticket}=await claim();
      for(const [l,r] of [[0,29],[29,43],[43,45]]){
        const body={ticket,...l===0&&{manifest},last:r===45,events:events.slice(l,r)};
        const response=await send(body);
        expect(response.status).toBe(200);
        expect((await send(body)).body.data).toEqual(response.body.data);
        ticket=response.body.data.ticket;
      }
      const partial=await poll('partial');
      expect(partial.progress).toMatchObject({completed:4,total:5,calls:8});
      expect(partial.result.auto).toBe(false);
      expect((await request('GET','/focus-session')).body.data.attribution.status).toBe('partial');
      expect(JSON.stringify(await db.mianjingAttributionJob.findFirst())).not.toContain('sample ');
      fail=false;
      const again=()=>request('POST',url+'/retry',{requestId:randomUUID(),run:1});
      expect((await Promise.all([again(),again()])).map(r=>r.status)).toEqual([202,202]);
      const next=await claim();
      expect(next.retryKeys).toEqual(manifest.slice(0,10));
      expect((await send({ticket:next.ticket,events:[events[11]],last:true})).status).toBe(409);
      expect((await send({ticket:next.ticket,events:events.slice(0,10),last:true})).status).toBe(200);
      const full=await poll('done');
      expect(full.progress).toMatchObject({completed:5,calls:1,run:2});
      expect(full.result.total).toBe(10740000);
      expect(full.result.interactions).toBe(45);
      expect(full.expiresAt).toEqual(partial.expiresAt);
      expect(seen.slice(8)).toEqual([fromMs]);
      expect(await db.mianjingFocusRecord.count()).toBe(0);
      expect((await request('DELETE',url)).status).toBe(200);
      expect((await request('GET',url)).status).toBe(410);
      // Compact Mac: original answer lengths survive, 45 questions fit a single model call.
      const compactId=await createJob(2,submitSchema.parse({...query,requestId:randomUUID()}));
      const compactClaim=(await request('POST',base+'/device/claim',{grant,selective:true,compact:true},token)).body.data;
      expect(compactClaim.compact).toBe(true);
      const pairs=events.map(e=>[e,{...e,role:'assistant',text:'答'.repeat(100),at:e.at+1000,replyChars:2000}]);
      const compactUpload=(events:unknown[])=>request('POST',base+'/device/'+compactId+'/evidence',{
        ticket:compactClaim.ticket,grant,last:true,events,manifest:pairs.map(t=>turnKey(t)),
      },token);
      expect((await compactUpload([events[0],{...pairs[0][1],text:'答'.repeat(101)}])).status).toBe(409);
      const priorCalls=seen.length;
      expect((await compactUpload(pairs.flat())).status).toBe(200);
      await vi.waitFor(async()=>{
        const check=(await request('GET',base+'/'+compactId)).body.data;
        expect(check.status).toBe('done');
        expect(check.progress).toMatchObject({completed:1,total:1,calls:1});
        expect(check.result.interactions).toBe(45);
      },{timeout:3000});
      expect(seen.length-priorCalls).toBe(1);
      const rows=JSON.parse(String(mock.mock.calls.at(-1)![2])).events;
      expect(rows).toHaveLength(45);
      expect(rows[0].reply).toEqual({text:'答'.repeat(100),at:fromMs+1000,chars:2000});
      expect(JSON.stringify(await db.mianjingAttributionJob.findFirst())).not.toContain('答'.repeat(10));
      expect((await request('DELETE',base+'/'+compactId)).status).toBe(200);

      // Legacy clients have no manifest. A dropped transfer must not look complete.
      const legacy=await createJob(2,submitSchema.parse({...query,requestId:randomUUID()}));
      const oldClaim=(await request('POST',base+'/device/claim',{grant},token)).body.data;
      expect(oldClaim.selective).toBeUndefined();
      const legacyUrl=base+'/'+legacy;
      const uploadOld=(ticket:string,events:unknown[],last:boolean)=>request('POST',base+'/device/'+legacy+'/evidence',
        {ticket,grant,last,events},token);
      expect((await uploadOld(oldClaim.ticket,events.slice(0,15),false)).status).toBe(200);
      const worker=loadBuilt('../dist/modules/mianjing/attribution-worker');
      worker.interrupt(legacy);
      await worker.recover();
      const interrupted=(await request('GET',legacyUrl)).body.data;
      expect(interrupted.status).toBe('failed');
      expect(interrupted.progress.incompleteUpload).toBe(true);
      expect(interrupted.canRetry).toBe(true);
      expect((await request('POST',legacyUrl+'/retry',{run:1,requestId:randomUUID()})).status).toBe(202);
      const oldRetry=(await request('POST',base+'/device/claim',{grant},token)).body.data;
      let oldTicket=oldRetry.ticket;
      for(let i=0;i<45;i+=15){
        const res=await uploadOld(oldTicket,events.slice(i,i+15),i===30);
        expect(res.status).toBe(200);
        oldTicket=res.body.data.ticket;
      }
      await vi.waitFor(async()=>{
        const check=(await request('GET',legacyUrl)).body.data;
        expect(check.status).toBe('done');
        expect(check.result.projects).toEqual(full.result.projects);
      },{timeout:3000});
      await db.mianjingAttributionJob.update({where:{id:legacy},data:{expiresAt:new Date(Date.now()-1)}});
      expect((await request('GET',legacyUrl)).status).toBe(410);
      expect((await request('POST',legacyUrl+'/retry',{run:2,requestId:randomUUID()})).status).toBe(409);
      await worker.recover();
      expect(await db.mianjingAttributionJob.count()).toBe(0);

      const metrics = timings.mock.calls.filter(([name]) => name === 'focus-analysis').map(([, data]) => data);
      expect(metrics).toEqual(expect.arrayContaining([
        expect.objectContaining({ reason: 'model_timeout', modelMs: expect.any(Number) }),
        expect.objectContaining({ reason: 'ok', prepareMs: expect.any(Number) }),
      ]));
      expect(JSON.stringify(metrics)).not.toContain('sample 0');
    } finally {timings.mockRestore(); mock.mockRestore()}
  },20000);

  it('V2 单任务识别跨组遗漏，保存前不记忆，按账号校验纠正与新增任务', async ({ onTestFinished }) => {
    const gate = loadBuilt('../dist/modules/mianjing/attribution-feature');
    const enabled = vi.spyOn(gate, 'isAttributionEnabled').mockReturnValue(true);
    onTestFinished(() => enabled.mockRestore());
    const provider = loadBuilt('../dist/modules/mianjing/ai-provider');
    const mock = vi.spyOn(provider,'complete')
      .mockResolvedValue('[{"i":0,"task":1,"kind":"learn","change":false}]');
    try {
      const first = (await request('POST','/focus-tasks',{title:'产品'})).body.data;
      const parent = (await request('POST','/focus-tasks',{title:'求职'})).body.data;
      const target = (await request('POST','/focus-tasks',{title:'简历',parentId:parent.id})).body.data;
      expect((await request('PATCH','/focus-tasks/'+target.id,{attributionNote:'复习技术细节'})).body.data.attributionNote).toBe('复习技术细节');
      const other = await db.mianjingFocusTask.create({data:{userId:1,title:'不可见'}});
      await request('POST','/ai/configs',{name:'test',key:'example-only-abcdef',enabled:true,approved:true,model:'test',baseUrl:'https://example.invalid/v1'});
      const verifier=randomBytes(32).toString('base64url');
      await request('POST','/focus-devices/authorize',{challenge:createHash('sha256').update(verifier).digest('base64url')});
      const token=(await request('POST','/focus-devices/exchange',{verifier},null)).body.data.token;
      const deviceId=(await request('GET','/focus-devices')).body.data[0].id;
      const base='/focus-attributions';
      const {grant}=(await request('POST',base+'/device/grant',{},token)).body.data;
      const roundId=randomUUID(),toMs=Date.now(),fromMs=toMs-600000;
      await db.mianjingFocusSession.create({data:{userId:2,roundId,openedAt:new Date(fromMs),endedAt:new Date(toMs),elapsedMs:600000n,taskSnapshot:{items:[{id:first.id,title:first.title}]},spans:[[fromMs,toMs]]}});
      const query={version:2,deviceId,requestId:randomUUID(),roundId,revision:0,draftVersion:'test',fromMs,toMs,elapsedMs:600000,shares:[{id:first.id,percent:100,locked:false}]};
      const {createJob,submitSchema}=loadBuilt('../dist/modules/mianjing/attribution-jobs');
      const jobId=await createJob(2,submitSchema.parse(query));
      const {ticket,version}=(await request('POST',base+'/device/claim',{grant},token)).body.data;
      expect(version).toBe(2);
      const thread='a'.repeat(64);
      await request('POST',base+'/device/'+jobId+'/evidence',{ticket,grant,last:true,events:[{
        thread,project:'b'.repeat(64),label:'same',role:'user',text:'复习',threadTitle:'面试学习',at:fromMs+90000,
      }]},token);
      const {result}=(await request('GET',base+'/'+jobId)).body.data;
      expect(result.auto).toBe(false);
      expect(result.candidates[0].id).toBe(target.id);
      expect(mock.mock.calls[0][2]).toContain('复习技术细节');
      expect(mock.mock.calls[0][2]).not.toContain('不可见');
      expect(JSON.stringify(result)).not.toContain('面试学习');
      expect(await db.mianjingThreadLink.count()).toBe(0);
      const receipt=result.segments[0].receipt;
      const save=(id:string,proof=receipt)=>request('POST','/focus-session/actions',{action:'save',revision:0,roundId,elapsedMs:600000,crossGroup:true,additionalTaskIds:[id],taskShares:[{id:first.id,percent:20},{id,percent:80}],corrections:[{taskId:id,thread,receipt:proof}]});
      expect((await save(other.id)).status).toBe(400);
      expect((await save(target.id,'0'.repeat(64))).status).toBe(400);
      expect(await db.mianjingFocusRecord.count()).toBe(0);
      expect((await save(target.id)).body.data.record.allocations[1]).toMatchObject({id:target.id,parentTask:{id:parent.id},percent:80});
      expect(await db.mianjingThreadLink.findFirst()).toMatchObject({userId:2,thread,taskId:target.id});
      const links = '/focus-project-links';
      const projectRef = 'b'.repeat(64);
      const path = links + '/' + projectRef;
      const exception = links + '/threads/' + thread;
      expect(result.segments[0].project).toBe(projectRef);
      expect((await request('PUT',path,{taskId:other.id})).status).toBe(404);
      expect((await request('PUT',path,{taskId:parent.id})).status).toBe(404);
      expect((await request('PUT',path,{taskId:first.id})).status).toBe(200);
      expect((await request('GET',links)).body.data).toEqual({
        projects:[{projectRef,taskId:first.id}], threads:[{thread,taskId:target.id}],
      });
      expect((await request('PUT',exception,{taskId:other.id})).status).toBe(404);
      expect((await request('PUT',exception,{taskId:first.id})).status).toBe(200);
      expect((await request('DELETE',exception)).status).toBe(200);
      expect((await request('PUT',exception,{taskId:first.id,roundId,receipt:'0'.repeat(64)})).status).toBe(400);
      expect((await request('PUT',exception,{taskId:target.id,roundId,receipt})).status).toBe(200);
      await request('DELETE',exception);
      await request('DELETE',path);
      expect((await request('GET',links)).body.data).toEqual({projects:[],threads:[]});
    } finally {mock.mockRestore()}
  });

  it('暂停归因时旧设备只同步计时，旧页面无法上传或覆盖原来的归因说明', async () => {
    const verifier = randomBytes(32).toString('base64url');
    await request('POST', '/focus-devices/authorize', {
      challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const token = (await request('POST', '/focus-devices/exchange', { verifier }, null)).body.data.token;
    const id = (await request('GET', '/focus-devices')).body.data[0].id;
    const aiGrant = randomUUID();
    await db.mianjingFocusDevice.update({ where: { id }, data: { aiGrant } });
    const snapshot = (await request('GET', '/focus-session', undefined, token)).body.data;
    expect(snapshot.aiGrant).toBe(aiGrant);
    for (const key of ['aiWaiting', 'aiJobId', 'workspaceVersion', 'workspaceCommand'])
      expect(snapshot).not.toHaveProperty(key);
    expect((await request('GET', '/focus-devices')).body.data[0]).not.toHaveProperty('workspace');
    expect((await request('GET', '/focus-session')).body.data).not.toHaveProperty('attribution');
    const base = '/focus-attributions';
    for (const path of ['/grant', '/workspace', '/claim', '/' + randomUUID() + '/evidence'])
      expect((await request('POST', base + '/device' + path, {}, token)).status).toBe(410);
    for (const path of [base, base + '/' + randomUUID() + '/retry', '/focus-devices/' + id + '/workspace'])
      expect((await request('POST', path, {})).status).toBe(410);
    expect((await request('DELETE', '/focus-devices/' + id + '/attribution')).status).toBe(410);
    expect((await request('GET', '/focus-project-links')).status).toBe(410);
    expect((await request('GET', '/ai/configs')).status).toBe(200);
    expect(await db.mianjingAttributionJob.count()).toBe(0);
    const task = (await request('POST', '/focus-tasks', { title: '旧任务' })).body.data;
    await db.mianjingFocusTask.update({ where: { id: task.id }, data: { attributionNote: '旧说明' } });
    const projectRef = '1'.repeat(64);
    const link = await db.mianjingProjectLink.create({ data: { userId: 2, projectRef, taskId: task.id } });
    expect((await request('DELETE', '/focus-project-links/' + projectRef)).status).toBe(410);
    const renamed = await request('PATCH', '/focus-tasks/' + task.id, { title: '改名', attributionNote: '' });
    expect(await db.mianjingProjectLink.findFirst({ where: { projectRef } })).toEqual(link);
    expect(renamed.body.data.title).toBe('改名');
    expect(renamed.body.data).not.toHaveProperty('attributionNote');
    expect((await db.mianjingFocusTask.findUniqueOrThrow({ where: { id: task.id } })).attributionNote).toBe('旧说明');
    expect((await db.mianjingFocusDevice.findUniqueOrThrow({ where: { id } })).aiGrant).toBe(aiGrant);
  });

  it('停用后仍能校正手动分配，旧草稿的会话纠正不会写入映射', async () => {
    const roundId = randomUUID(), toMs = Date.now(), fromMs = toMs - 7200000;
    const items = ['a', 'b'].map(title => ({ id: randomUUID(), title }));
    await db.mianjingFocusSession.create({ data: {
      userId: 2, roundId, openedAt: new Date(fromMs + 60000), endedAt: new Date(toMs),
      elapsedMs: 7140000n, taskSnapshot: { items }, spans: [[fromMs + 60000, toMs]],
    } });
    const saved = await request('POST', '/focus-session/actions', {
      action: 'save', roundId, revision: 0, shares: [60, 40], elapsedMs: 7200000, fromMs, toMs,
      corrections: [{ thread: 'a'.repeat(64), receipt: 'b'.repeat(64), taskId: items[0].id }],
    });
    expect(saved.body.data.record).toMatchObject({ openedAt: fromMs, endedAt: toMs, corrected: true,
      allocations: [{ percent: 60 }, { percent: 40 }] });
    expect(await db.mianjingThreadLink.count()).toBe(0);
  });

  it('Mac 授权只兑换一次，仅可控制计时，撤销后立即失效', async () => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect((await request('POST', '/focus-devices/authorize', { challenge }, guestToken)).status).toBe(403);
    expect((await request('POST', '/focus-devices/exchange', { verifier }, null)).status).toBe(404);
    expect((await request('POST', '/focus-devices/authorize', { challenge })).status).toBe(200);
    const bad = await request('POST', '/focus-devices/exchange', {
      verifier: randomBytes(32).toString('base64url'),
    }, null);
    expect(bad.status).toBe(404);
    const [exchanged, replay] = await Promise.all([
      request('POST', '/focus-devices/exchange', { verifier }, null),
      request('POST', '/focus-devices/exchange', { verifier }, null),
    ]);
    expect([exchanged.status, replay.status].sort()).toEqual([200, 404]);
    const token = (exchanged.status === 200 ? exchanged : replay).body.data.token;
    const state = (await request('GET', '/focus-session', undefined, token)).body.data;
    expect((await request('GET', '/focus-records', undefined, token)).status).toBe(401);
    expect((await request('POST', '/focus-session/actions', {
      action: 'configure', revision: state.revision, minutes: 25,
    }, token)).status).toBe(403);
    const start = await request('POST', '/focus-session/actions', { action: 'start', revision: state.revision }, token);
    expect(start.body.data.session.phase).toBe('running');
    expect((await request('GET', '/focus-session')).body.data.round.id).toBe(start.body.data.session.round.id);
    expect((await request('DELETE', '/focus-devices/current', undefined, token)).status).toBe(200);
    expect((await request('GET', '/focus-session', undefined, token)).status).toBe(401);
  });

  it('倒计时关闭客户端后按原计划到点结算，复查不重复记账', async () => {
    const act = (body: object) => request('POST', '/focus-session/actions', body);
    const state = (await request('GET', '/focus-session')).body.data;
    const config = await act({ action: 'configure', revision: state.revision, mode: 'countdown', minutes: 1 });
    const start = await act({ action: 'start', revision: config.body.data.session.revision });
    expect(start.status).toBe(200);
    const openedAt = new Date(Date.now() - 70_000);
    await db.mianjingFocusSession.update({ where: { userId: 2 }, data: { openedAt, runningSince: openedAt } });
    const responses = await Promise.all([request('GET', '/focus-records'), request('GET', '/focus-records')]);
    for (const response of responses) {
      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0]).toMatchObject({ elapsedMs: 60_000, endedAt: +openedAt + 60_000 });
    }
    expect((await request('GET', '/focus-session')).body.data)
      .toMatchObject({ phase: 'idle', recordsRevision: '1' });
  });

  it('公开就绪检查包含版本，配置缺失时 503 且不泄漏信息', async () => {
    expect((await request('GET', '/health', undefined, null)).body.data).toEqual({
      status: 'ready',
      apiVersion: 1,
      commit: 'a'.repeat(40),
      capabilities: ['personal-data-v1', 'focus-allocations-v1', 'focus-subtasks-v1', 'focus-account-v1', 'focus-multi-parent-v1', 'memos-v1', 'notebook-tags-v1', 'ai-configs-v1'],
    });
    const config = loadBuilt('../dist/modules/mianjing/mianjing.config').mianjingConfig;
    const previous = config.MIANJING_GUEST_JWT_SECRET;
    try {
      config.MIANJING_GUEST_JWT_SECRET = '';
      const result = await request('GET', '/health', undefined, null);
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ success: false, message: '面经服务未就绪' });
    } finally {
      config.MIANJING_GUEST_JWT_SECRET = previous;
    }
  });

  it('暂停归因时模型管理不依赖会话映射表', async () => {
    await control.query('ALTER TABLE mianjing_thread_links RENAME TO unavailable_links');
    try {
      expect((await request('GET', '/health', undefined, null)).status).toBe(200);
    } finally {
      await control.query('ALTER TABLE unavailable_links RENAME TO mianjing_thread_links');
    }
    expect((await request('GET', '/health', undefined, null)).body.data.capabilities).not.toContain('focus-ai-v2');
  });

  it('缺少题目类型关联表时健康检查阻止新版前端发布', async () => {
    await control.query('ALTER TABLE mianjing_notebook_problem_types RENAME TO unavailable_types');
    try {
      expect((await request('GET', '/health', undefined, null)).status).toBe(503);
    } finally {
      await control.query('ALTER TABLE unavailable_types RENAME TO mianjing_notebook_problem_types');
    }
    const restored = await request('GET', '/health', undefined, null);
    expect(restored.body.data.capabilities).toContain('notebook-tags-v1');
  });

  it('缺少分配字段时后端返回 503，恢复字段后才声明多任务支持', async () => {
    await control.query(
      'ALTER TABLE mianjing_focus_records RENAME COLUMN allocations TO allocations_test',
    );
    try {
      const result = await request('GET', '/health', undefined, null);
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ success: false, message: '面经服务未就绪' });
    } finally {
      await control.query(
        'ALTER TABLE mianjing_focus_records RENAME COLUMN allocations_test TO allocations',
      );
    }
    const restored = await request('GET', '/health', undefined, null);
    expect(restored.status).toBe(200);
    expect(restored.body.data.capabilities).toEqual([
      'personal-data-v1',
      'focus-allocations-v1',
      'focus-subtasks-v1',
      'focus-account-v1',
      'focus-multi-parent-v1',
      'memos-v1',
      'notebook-tags-v1',
      'ai-configs-v1',
    ]);
  });

  it('缺少子任务迁移字段时后端返回通用 503', async () => {
    await control.query(
      'ALTER TABLE mianjing_focus_tasks RENAME COLUMN parent_id TO parent_id_test',
    );
    try {
      const result = await request('GET', '/health', undefined, null);
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ success: false, message: '面经服务未就绪' });
    } finally {
      await control.query(
        'ALTER TABLE mianjing_focus_tasks RENAME COLUMN parent_id_test TO parent_id',
      );
    }
  });

  it('游客独立密钥、用途、时效及入口配置；拒绝跨产品调用', async () => {
    const jwt = loadBuilt('jsonwebtoken');
    const config = loadBuilt('../dist/modules/mianjing/mianjing.config').mianjingConfig;
    const key = config.MIANJING_GUEST_JWT_SECRET;
    const decoded = jwt.decode(guestToken);
    expect(decoded.exp - decoded.iat).toBe(3600);
    expect(decoded.aud).toBe('mianjing');
    expect((await request('GET', '/api/auth/me', undefined, guestToken)).status).toBe(401);
    for (const options of [
      { expiresIn: -1, audience: 'mianjing', issuer: 'mianjing' },
      { expiresIn: 3600, audience: 'weekly', issuer: 'mianjing' },
      { expiresIn: 3600, audience: 'mianjing', issuer: 'other' },
    ]) {
      const invalid = jwt.sign({ role: 'guest', purpose: 'mianjing' }, key, options);
      expect((await request('GET', '/me', undefined, invalid)).status).toBe(401);
    }
    try {
      for (const invalidKey of ['', 'short', 'mianjing-isolated-test-secret-only']) {
        config.MIANJING_GUEST_JWT_SECRET = invalidKey;
        expect((await request('POST', '/auth/guest', {}, null)).status).toBe(503);
      }
    } finally {
      config.MIANJING_GUEST_JWT_SECRET = key;
    }
    const wrong = await request(
      'POST',
      '/api/auth/login',
      { email: 'admin@example.test', password: 'incorrect' },
      null,
    );
    expect(wrong.status).toBe(401);
  });

  it('面经业务表隔离，原题库继续复用账号登录和访客只读', async () => {
    const rows = await control.query(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'mianjing_%' ORDER BY tablename",
    );
    expect(rows.rows.map((row) => row.tablename)).toEqual([
      'mianjing_ai_configs',
      'mianjing_companies',
      'mianjing_focus_attribution_jobs',
      'mianjing_focus_devices',
      'mianjing_focus_history_versions',
      'mianjing_focus_project_links',
      'mianjing_focus_records',
      'mianjing_focus_sessions',
      'mianjing_focus_tasks',
      'mianjing_memos',
      'mianjing_notebook_problem_types',
      'mianjing_notebook_problems',
      'mianjing_notebook_types',
      'mianjing_notebooks',
      'mianjing_occurrences',
      'mianjing_questions',
      'mianjing_thread_links',
    ]);
    expect((await request('GET', '/questions', undefined, null)).status).toBe(401);
    expect((await request('GET', '/questions', undefined, 'invalid')).status).toBe(401);
    expect((await request('GET', '/me')).body.data).toMatchObject({
      isAdmin: true,
      canEdit: true,
      user: { id: 2 },
    });
    expect((await request('GET', '/me', undefined, visitorToken)).status).toBe(403);
    expect((await request('GET', '/me', undefined, guestToken)).body.data).toEqual({
      role: 'guest',
      user: null,
      isAdmin: false,
      canEdit: false,
    });
    expect(
      (await request('GET', '/company-catalog', undefined, guestToken)).body.data.items,
    ).toEqual([]);
    const id = randomUUID();
    for (const [method, path] of [
      ['POST', '/questions'],
      ['PATCH', `/questions/${id}`],
      ['PATCH', `/questions/${id}/meta`],
      ['POST', `/questions/${id}/occurrences`],
      ['PATCH', `/occurrences/${id}`],
      ['PUT', '/company-catalog'],
      ['DELETE', `/questions/${id}`],
      ['DELETE', `/occurrences/${id}`],
    ]) {
      expect((await request(method, path, {}, visitorToken)).status).toBe(403);
      expect((await request(method, path, {}, guestToken)).status).toBe(403);
    }
    const login = await request(
      'POST',
      '/api/auth/login',
      { email: 'admin@example.test', password: 'test-password' },
      null,
    );
    expect(login.status).toBe(200);
    expect(typeof login.body.data.token).toBe('string');
    expect(
      (await request('GET', '/api/auth/me', undefined, login.body.data.token)).body.data.email,
    ).toBe('admin@example.test');
    expect((await request('GET', '/questions', undefined, guestToken)).body.data).toMatchObject({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
    });
    expect((await request('GET', '/snapshot')).status).toBe(404);
    expect((await request('GET', '/trash')).status).toBe(404);
  });

  it('无来源只创建题目，完整来源才创建首条空内容记录', async () => {
    await request('PUT', '/company-catalog', catalog());
    const plain = await addQuestion({
      title: '  Promise.all  ',
      tags: ['Promise', ' Promise '],
    });
    expect(plain).toMatchObject({
      title: 'Promise.all',
      tags: ['Promise'],
      companyIds: [],
      totalCount: 0,
      baseCount: 0,
      recordCount: 0,
    });
    const sourced = await addQuestion({
      source: { companyId: companyA, recruitmentType: '暑期', round: '二面' },
    });
    expect(sourced).toMatchObject({
      companyIds: [companyA],
      recordCount: 1,
      totalCount: 1,
    });
    const detail = (await request('GET', `/questions/${sourced.id}`)).body.data;
    expect(detail.occurrences).toHaveLength(1);
    expect(detail.occurrences[0]).toMatchObject({
      companyId: companyA,
      content: '',
      recruitmentType: '暑期',
      round: '二面',
      company: { name: '腾讯', palette: 'blue' },
    });
    expect(sourced).not.toHaveProperty('notes');
    expect(sourced).not.toHaveProperty('version');
    for (const source of [
      { companyId: companyA },
      { companyId: randomUUID(), recruitmentType: '日常', round: '一面' },
    ]) {
      expect(
        (
          await request('POST', '/questions', {
            title: '失败',
            category: '八股',
            source,
          })
        ).status,
      ).toBe(400);
    }
    expect(await db.mianjingQuestion.count()).toBe(2);
  });

  it('标签数组、重复公司计次、编辑和直接删除各自独立', async () => {
    await request('PUT', '/company-catalog', catalog());
    const q = await addQuestion();
    const first = await request('POST', `/questions/${q.id}/occurrences`, {
      companyId: companyA,
      content: '  实际问法\n保留换行  ',
    });
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      content: '实际问法\n保留换行',
      recruitmentType: null,
      round: null,
    });
    await request('POST', `/questions/${q.id}/occurrences`, {
      companyId: companyA,
      content: '同公司第二次',
    });
    expect(
      (await request('PATCH', `/questions/${q.id}/meta`, { totalCount: 8 })).body.data,
    ).toMatchObject({
      baseCount: 6,
      totalCount: 8,
      recordCount: 2,
      companyIds: [companyA],
    });
    const edited = await request('PATCH', `/occurrences/${first.body.data.id}`, {
      content: '更新后的变形题',
    });
    expect(edited.body.data.createdAt).toBe(first.body.data.createdAt);
    await request('POST', `/questions/${q.id}/occurrences`, {
      companyId: companyB,
      content: '另一家公司的问法',
    });
    const changed = await request('PATCH', `/questions/${q.id}/meta`, {
      companyIds: [companyB, companyB.toUpperCase()],
    });
    expect(changed.body.data).toMatchObject({
      companyIds: [companyB],
      totalCount: 9,
    });
    expect((await request('GET', '/questions?company=' + companyA)).body.data.total).toBe(0);
    const added = await request('POST', `/questions/${q.id}/occurrences`, {
      companyId: companyA,
      content: '再次补入标签',
    });
    expect((await request('DELETE', `/occurrences/${added.body.data.id}`)).body.data.id).toBe(
      added.body.data.id,
    );
    const detail = (await request('GET', `/questions/${q.id}`)).body.data;
    expect(detail.question).toMatchObject({
      companyIds: [companyB, companyA],
      totalCount: 9,
      baseCount: 6,
      recordCount: 3,
    });
    expect(
      detail.occurrences.some((o: { content: string }) => o.content === '更新后的变形题'),
    ).toBe(true);
    expect((await request('DELETE', `/questions/${q.id}`)).status).toBe(200);
    expect(await db.mianjingOccurrence.count()).toBe(0);
    expect(await db.mianjingCompany.count()).toBe(2);
    expect((await request('GET', `/questions/${q.id}`)).status).toBe(404);
    expect((await request('DELETE', `/questions/${q.id}`)).status).toBe(404);
  });

  it('并发追加不丢公司标签，次数按最新明细校验，可清空标签', async () => {
    await request('PUT', '/company-catalog', catalog());
    const q = await addQuestion();
    const responses = await Promise.all(
      [companyA, companyB, companyA].map((companyId) =>
        request('POST', `/questions/${q.id}/occurrences`, {
          companyId,
          content: '并发录入',
        }),
      ),
    );
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201]);
    const detail = (await request('GET', `/questions/${q.id}`)).body.data;
    expect(detail.question.totalCount).toBe(3);
    expect(new Set(detail.question.companyIds)).toEqual(new Set([companyA, companyB]));
    expect((await request('PATCH', `/questions/${q.id}/meta`, { totalCount: 2 })).status).toBe(400);
    expect(
      (
        await request('PATCH', `/questions/${q.id}/meta`, {
          companyIds: [],
          mastery: '熟练',
          organized: true,
        })
      ).body.data,
    ).toMatchObject({
      companyIds: [],
      totalCount: 3,
      mastery: '熟练',
      organized: true,
    });
    expect(await db.mianjingOccurrence.count()).toBe(3);
  });

  it('公司改名换色排序同步，停用可保留不可重新添加，禁止配置删除', async () => {
    await request('PUT', '/company-catalog', catalog());
    const q = await addQuestion({
      source: { companyId: companyA, recruitmentType: '日常', round: '一面' },
    });
    const swapped = {
      items: [
        { id: companyB, name: '腾讯', palette: 'black', enabled: true },
        { id: companyA, name: '百度', palette: 'white', enabled: false },
      ],
    };
    expect((await request('PUT', '/company-catalog', swapped)).status).toBe(200);
    const detail = (await request('GET', `/questions/${q.id}`)).body.data;
    expect(detail.question.companies[0]).toMatchObject({
      id: companyA,
      name: '百度',
      enabled: false,
      sortOrder: 1,
    });
    expect(detail.occurrences[0].company).toMatchObject({
      id: companyA,
      name: '百度',
      palette: 'white',
    });
    expect(detail.question.totalCount).toBe(1);
    expect(
      (
        await request('PATCH', `/questions/${q.id}/meta`, {
          companyIds: [companyA],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request('POST', `/questions/${q.id}/occurrences`, {
          companyId: companyA,
          content: '不能新增停用公司',
        })
      ).status,
    ).toBe(400);
    await request('PATCH', `/questions/${q.id}/meta`, { companyIds: [] });
    expect(
      (
        await request('PATCH', `/questions/${q.id}/meta`, {
          companyIds: [companyA],
        })
      ).status,
    ).toBe(400);
    expect((await request('PUT', '/company-catalog', { items: [swapped.items[0]] })).status).toBe(
      400,
    );
    swapped.items[1].enabled = true;
    expect((await request('PUT', '/company-catalog', swapped)).status).toBe(200);
    expect(
      (
        await request('POST', `/questions/${q.id}/occurrences`, {
          companyId: companyA,
          content: '重新启用',
        })
      ).status,
    ).toBe(201);
  });

  it('服务端搜索支持多字段AND、大小写和字面特殊字符，标题命中优先', async () => {
    await request('PUT', '/company-catalog', catalog());
    const titleHit = await addQuestion({
      title: '实现并发请求',
      tags: ['Promise'],
      organized: true,
    });
    await request('POST', `/questions/${titleHit.id}/occurrences`, {
      companyId: companyA,
      content: '保持顺序',
    });
    const contentHit = await addQuestion({
      title: '请求调度',
      category: '八股',
    });
    await request('POST', `/questions/${contentHit.id}/occurrences`, {
      companyId: companyB,
      content: '并发变形',
    });
    await request('PATCH', `/questions/${contentHit.id}/meta`, {
      totalCount: 100,
    });
    const combined = (
      await request(
        'GET',
        '/questions?' +
          new URLSearchParams({
            search: '并发 PROMISE 腾讯 保持',
            category: '手撕',
            company: companyA,
            mastery: '模糊',
            organized: 'true',
            sort: 'count',
          }),
      )
    ).body.data;
    expect(combined.items.map((q: { id: string }) => q.id)).toEqual([titleHit.id]);
    expect(new Set(combined.usedCompanyIds)).toEqual(new Set([companyA, companyB]));
    const ranked = (
      await request('GET', '/questions?' + new URLSearchParams({ search: '并发', sort: 'count' }))
    ).body.data;
    expect(ranked.items.map((q: { id: string }) => q.id)).toEqual([titleHit.id, contentHit.id]);
    expect(ranked.items[1]).not.toHaveProperty('content');
    const special = await addQuestion({
      title: 'Promise.all a+b [x] 100% _ \\',
    });
    for (const search of ['Promise.all', 'a+b', '[x]', '100%', '_', '\\']) {
      const list = (await request('GET', '/questions?' + new URLSearchParams({ search }))).body
        .data;
      expect(list.items.map((q: { id: string }) => q.id)).toEqual([special.id]);
    }
    expect(
      (await request('GET', '/questions?' + new URLSearchParams({ search: "%' OR 1=1 --" }))).body
        .data.total,
    ).toBe(0);
    expect((await request('GET', '/questions?search=not-found&page=99')).body.data).toMatchObject({
      items: [],
      page: 1,
      total: 0,
    });
  });

  it('分页校正、每页数量、排序和独立状态修改', async () => {
    const ids: string[] = [];
    for (let n = 0; n < 21; n++) ids.push((await addQuestion({ title: `分页题目 ${n}` })).id);
    const finalPage = (
      await request(
        'GET',
        '/questions?search=' + encodeURIComponent('分页') + '&pageSize=10&page=99',
      )
    ).body.data;
    expect(finalPage).toMatchObject({ total: 21, page: 3, pageSize: 10 });
    expect(finalPage.items).toHaveLength(1);
    expect((await request('GET', '/questions?pageSize=50')).body.data.items).toHaveLength(21);
    await request('PATCH', `/questions/${ids[0]}`, {
      title: '分页已编辑',
      tags: ['新知识点'],
      priority: '高',
    });
    await request('PATCH', `/questions/${ids[0]}/meta`, {
      mastery: '熟练',
      organized: true,
    });
    expect((await request('GET', '/questions?sort=updated')).body.data.items[0].id).toBe(ids[0]);
    expect((await request('GET', `/questions/${ids[0]}`)).body.data.question).toMatchObject({
      title: '分页已编辑',
      tags: ['新知识点'],
      priority: '高',
      mastery: '熟练',
      organized: true,
      totalCount: 0,
    });
    for (const query of ['page=-1', 'pageSize=100', 'company=invalid', 'organized=yes']) {
      expect((await request('GET', '/questions?' + query)).status).toBe(400);
    }
  }, 20000);

  it('无效ID、非法计数、超大请求拒绝；模块支持超过默认100KB的有效内容', async () => {
    await request('PUT', '/company-catalog', catalog());
    const q = await addQuestion();
    expect((await request('GET', '/questions/not-uuid')).status).toBe(400);
    expect((await request('GET', '/questions/' + randomUUID())).status).toBe(404);
    expect(
      (
        await request('POST', `/questions/${randomUUID()}/occurrences`, {
          companyId: companyA,
          content: '内容',
        })
      ).status,
    ).toBe(404);
    for (const totalCount of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await request('PATCH', `/questions/${q.id}/meta`, { totalCount })).status).toBe(400);
    }
    expect(
      (
        await request('POST', `/questions/${q.id}/occurrences`, {
          companyId: companyA,
          content: ' ',
        })
      ).status,
    ).toBe(400);
    const large = await request('POST', `/questions/${q.id}/occurrences`, {
      companyId: companyA,
      content: '中'.repeat(200000),
    });
    expect(large.status).toBe(201);
    expect(large.body.data.content).toHaveLength(200000);
    expect(
      (
        await request('POST', `/questions/${q.id}/occurrences`, {
          companyId: companyA,
          content: 'x'.repeat(2 * 1024 * 1024),
        })
      ).status,
    ).toBe(413);
    const malformed = await fetch(origin + '/api/mianjing/questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    expect(malformed.status).toBe(400);
    expect(await db.mianjingOccurrence.count()).toBe(1);
  });

  it('次数上限拒绝新增，避免总次数溢出或留下部分数据', async () => {
    await request('PUT', '/company-catalog', catalog());
    const q = await addQuestion();
    expect(
      (
        await request('PATCH', `/questions/${q.id}/meta`, {
          totalCount: Number.MAX_SAFE_INTEGER,
        })
      ).body.data.totalCount,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(
      (
        await request('POST', `/questions/${q.id}/occurrences`, {
          companyId: companyA,
          content: '溢出',
        })
      ).status,
    ).toBe(409);
    expect(await db.mianjingOccurrence.count()).toBe(0);
    expect((await request('GET', `/questions/${q.id}`)).body.data.question.companyIds).toEqual([]);
  });

  it('真实数据库写入失败回滚题目、明细和标签', async () => {
    await request('PUT', '/company-catalog', catalog());
    const q = await addQuestion();
    const before = await db.mianjingQuestion.findUniqueOrThrow({
      where: { id: q.id },
    });
    await control.query(`CREATE FUNCTION mianjing_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated write failure'; END; $$;
      CREATE TRIGGER mianjing_test_fail BEFORE INSERT ON mianjing_occurrences FOR EACH ROW EXECUTE FUNCTION mianjing_test_fail();`);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(
        (
          await request('POST', '/questions', {
            title: '应整体回滚',
            category: '八股',
            source: {
              companyId: companyA,
              recruitmentType: '秋招',
              round: '三面',
            },
          })
        ).status,
      ).toBe(500);
      expect(
        (
          await request('POST', `/questions/${q.id}/occurrences`, {
            companyId: companyA,
            content: '应整体回滚',
          })
        ).status,
      ).toBe(500);
      expect(await db.mianjingQuestion.count()).toBe(1);
      expect(await db.mianjingOccurrence.count()).toBe(0);
      expect(await db.mianjingQuestion.findUnique({ where: { id: q.id } })).toEqual(before);
    } finally {
      errorLog.mockRestore();
      await control.query(
        'DROP TRIGGER mianjing_test_fail ON mianjing_occurrences; DROP FUNCTION mianjing_test_fail()',
      );
    }
  });

  it('公司配置中途失败不留下临时名称或部分排序配色', async () => {
    await request('PUT', '/company-catalog', catalog());
    const before = (await request('GET', '/company-catalog')).body.data;
    await control.query(`CREATE FUNCTION mianjing_test_catalog_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.name = '模拟失败' THEN RAISE EXCEPTION 'simulated catalog failure'; END IF; RETURN NEW; END; $$;
      CREATE TRIGGER mianjing_test_catalog_fail BEFORE UPDATE ON mianjing_companies FOR EACH ROW EXECUTE FUNCTION mianjing_test_catalog_fail();`);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const changed = catalog();
      changed.items[0] = {
        ...changed.items[0],
        name: '先更新的公司',
        palette: 'black',
      };
      changed.items[1] = { ...changed.items[1], name: '模拟失败' };
      expect((await request('PUT', '/company-catalog', changed)).status).toBe(500);
      expect((await request('GET', '/company-catalog')).body.data).toEqual(before);
    } finally {
      errorLog.mockRestore();
      await control.query(
        'DROP TRIGGER mianjing_test_catalog_fail ON mianjing_companies; DROP FUNCTION mianjing_test_catalog_fail()',
      );
    }
  });

  it('管理员未配置时禁止账号访问，已删除账号的 JWT 无法访问', async () => {
    const config = loadBuilt('../dist/modules/mianjing/mianjing.config').mianjingConfig;
    const previous = config.MIANJING_ADMIN_USER_ID;
    try {
      config.MIANJING_ADMIN_USER_ID = undefined;
      expect((await request('GET', '/me')).status).toBe(403);
      expect(
        (
          await request('POST', '/questions', {
            title: '不能写',
            category: '八股',
          })
        ).status,
      ).toBe(403);
    } finally {
      config.MIANJING_ADMIN_USER_ID = previous;
    }
    const { signToken } = loadBuilt('../dist/modules/weekly-lab/auth/jwt');
    const missingToken = signToken({
      userId: 999999,
      email: 'deleted@example.test',
    });
    expect((await request('GET', '/questions', undefined, missingToken)).status).toBe(401);
    expect(await db.mianjingQuestion.count()).toBe(0);
  });
});
