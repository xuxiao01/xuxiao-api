import { prisma } from '../../lib/prisma';
import { parseV2, v2Input } from './attribution-v2';
import { parseHits, type Plan, type Event, type Hit } from './focus-attribution';

export async function prepareInput(
  d: { userId: number },
  plan: Plan,
  events: Event[],
  state: { hits: Hit[] },
) {
  const memory = new Map<string, string>();
  if (plan.version === 2) {
    const rows = await prisma.mianjingThreadLink.findMany({
      where: {
        userId: d.userId,
        thread: { in: events.map((e) => e.thread) },
        taskId: { in: plan.tasks.map((t) => t.id) },
      },
    });
    for (const row of rows) memory.set(row.thread, row.taskId);
  }
  const links = await prisma.mianjingProjectLink.findMany({
    where: {
      userId: d.userId,
      projectRef: { in: events.map((e) => e.project) },
      taskId: { in: plan.tasks.map((t) => t.id) },
    },
  });
  const projectDefaults = new Map(links.map((l) => [l.projectRef, l.taskId]));
  const hints = new Map(
    links.map((l) => [l.projectRef, plan.tasks.findIndex((t) => t.id === l.taskId)]),
  );
  const tasks = plan.tasks.map(({ title, parentTask }) =>
    [parentTask?.title, title].filter(Boolean).join(' / '),
  );
  const input =
    plan.version === 2
      ? v2Input(events, plan.tasks, state.hits, memory, projectDefaults)
      : JSON.stringify({
          tasks,
          events: events.map(({ at, thread, project, label, role, text }, i) => ({
            i,
            at,
            thread: thread.slice(0, 12),
            label,
            role,
            text,
            hint: hints.get(project),
          })),
        });
  return {
    input,
    parse: (output: string) =>
      plan.version === 2
        ? parseV2(events, plan.tasks, output, state.hits, memory, projectDefaults)
        : parseHits(events, plan.tasks, output),
  };
}
