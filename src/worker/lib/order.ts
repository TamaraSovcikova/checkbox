// What has to finish before what. Two things say so: a block ("B waits on A") and
// a subtask, which finishes before the task it is part of. If following those from
// a task leads back to it, nothing in the circle could ever be started, so a link
// that would close one is refused, however many tasks long the circle is.

import { taskCode } from "../../shared/taskCode";

// Does `from` have to finish before `to`? UNION drops repeats, so a circle already
// in the data ends the walk rather than looping.
async function comesBefore(db: D1Database, userId: string, from: string, to: string) {
  const row = await db
    .prepare(
      `WITH RECURSIVE later(id) AS (
         SELECT ?
         UNION
         SELECT n.next FROM later JOIN (
           SELECT depends_on_id AS id, task_id AS next FROM task_dependencies
           UNION ALL
           SELECT id, parent_task_id AS next FROM tasks
            WHERE parent_task_id IS NOT NULL AND user_id = ?
         ) n ON n.id = later.id
       )
       SELECT 1 FROM later WHERE id = ?`
    )
    .bind(from, userId, to)
    .first();
  return !!row;
}

// Can `taskId` wait on `blockerId`? Returns what is wrong, or null.
export async function blockProblem(
  db: D1Database,
  userId: string,
  taskId: string,
  blockerId: string
): Promise<string | null> {
  if (taskId === blockerId) return "A task cannot block itself.";
  const { results } = await db
    .prepare("SELECT id, seq, title, parent_task_id FROM tasks WHERE id IN (?, ?) AND user_id = ?")
    .bind(taskId, blockerId, userId)
    .all<{ id: string; seq: number | null; title: string; parent_task_id: string | null }>();
  const task = results.find((r) => r.id === taskId);
  const blocker = results.find((r) => r.id === blockerId);
  if (!task || !blocker) return "not found";
  if (task.parent_task_id === blockerId)
    return "A main task finishes last, so it cannot block its own subtask.";
  if (await comesBefore(db, userId, taskId, blockerId)) {
    const name = (t: typeof task) => taskCode(t.seq) ?? `"${t.title}"`;
    return `${name(task)} already has to happen before ${name(blocker)}, so they would wait for each other.`;
  }
  return null;
}

// Can `childId` become a subtask of `parentId`, as far as order goes?
export async function subtaskOrderProblem(
  db: D1Database,
  userId: string,
  childId: string,
  parentId: string
): Promise<string | null> {
  return (await comesBefore(db, userId, parentId, childId))
    ? "that task has to happen before this one, so this cannot be its subtask. Remove the block first"
    : null;
}
