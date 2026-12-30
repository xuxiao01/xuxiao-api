import { isAttributionEnabled } from './attribution-feature';
import type { Request, Response } from 'express';
import { prisma } from '../../lib/prisma';
import { success, fail } from '../../utils/response';
import { guestSecret } from './mianjing.auth';
import { mianjingConfig } from './mianjing.config';

export async function health(_req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  try {
    guestSecret();
    const commit = process.env.RELEASE_SHA || '';
    if (!/^[a-f0-9]{40}$/.test(commit) || !mianjingConfig.MIANJING_ADMIN_USER_ID)
      throw new Error('Configuration not ready');
    const admin = await prisma.user.findUnique({
      where: { id: mianjingConfig.MIANJING_ADMIN_USER_ID },
      select: { id: true },
    });
    if (!admin) throw new Error('Administrator not ready');
    await prisma.$queryRaw`SELECT (SELECT COUNT(*) FROM mianjing_questions) AS questions,
      (SELECT COUNT(*) FROM mianjing_companies) AS companies,
      (SELECT COUNT(*) FROM mianjing_occurrences) AS occurrences`;
    await prisma.$queryRaw`SELECT user_id, revision FROM mianjing_focus_history_versions LIMIT 0`;
    await prisma.$queryRaw`SELECT tasks.parent_id, records.allocations, records.parent_task
      FROM mianjing_notebooks, mianjing_notebook_types, mianjing_notebook_problems,
      mianjing_focus_tasks AS tasks, mianjing_focus_records AS records LIMIT 0`;
    await prisma.$queryRaw`SELECT p.leetcode_number, t.problem_id, t.type_id, t.position
      FROM mianjing_notebook_problems p, mianjing_notebook_problem_types t LIMIT 0`;
    await prisma.$queryRaw`SELECT sessions.round_id, sessions.selection_mode,
      sessions.selected_parent_ids, sessions.multi_excluded_subtask_ids, devices.secret_hash
      FROM mianjing_focus_sessions AS sessions, mianjing_focus_devices AS devices LIMIT 0`;
    await prisma.$queryRaw`SELECT id, user_id, content, position, created_at, updated_at, archived_at
      FROM mianjing_memos LIMIT 0`;
    await prisma.$queryRaw`SELECT c.secret, j.status, s.spans, d.ai_grant, r.corrected
      FROM mianjing_ai_configs c, mianjing_focus_attribution_jobs j,
        mianjing_focus_sessions s, mianjing_focus_devices d, mianjing_focus_records r LIMIT 0`;
    if (isAttributionEnabled()) {
      await prisma.$queryRaw`SELECT t.attribution_note, p.project_ref, l.user_id, l.thread, l.task_id
        FROM mianjing_focus_tasks t, mianjing_focus_project_links p, mianjing_thread_links l LIMIT 0`;
    }
    res.json(
      success({
        status: 'ready',
        apiVersion: 1,
        commit,
        capabilities: ['personal-data-v1', 'focus-allocations-v1', 'focus-subtasks-v1', 'focus-account-v1', 'focus-multi-parent-v1', 'memos-v1', 'notebook-tags-v1',
          ...(Buffer.from(mianjingConfig.MIANJING_AI_MASTER_KEY ?? '', 'base64').length === 32
            ? ['ai-configs-v1', ...(isAttributionEnabled() ? ['focus-ai-v1', 'focus-ai-v2'] : [])] : []),
        ],
      }),
    );
  } catch {
    res.status(503).json(fail('面经服务未就绪'));
  }
}
