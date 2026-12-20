import { subtaskOrderProblem } from "./order";

// Can this task sit under that one? Returns what is wrong, or null.
//
// Walks up from the new parent: if the walk meets the task itself, the two would
// each be inside the other.
export async function parentProblem(
  db: D1Database,
  userId: string,
  taskId: string | null,
  parentId: unknown
): Promise<string | null> {
  if (parentId == null) return null;
  if (String(parentId) === taskId) return "a task cannot sit under itself";
  // One level only: a task holds subtasks, a subtask holds none. Deeper trees
  // are where Jira-style hierarchies get confusing, and nothing here needs one.
  const up = await db
    .prepare("SELECT parent_task_id FROM tasks WHERE id = ? AND user_id = ?")
    .bind(String(parentId), userId)
    .first<{ parent_task_id: string | null }>();
  if (up?.parent_task_id && up.parent_task_id !== taskId)
    return "a subtask cannot have subtasks of its own";
  if (taskId && String(parentId) !== taskId) {
    const kid = await db
      .prepare("SELECT 1 FROM tasks WHERE parent_task_id = ? AND user_id = ? LIMIT 1")
      .bind(taskId, userId)
      .first();
    if (kid) return "a task with subtasks cannot become a subtask";
  }
  let cur: string | null = String(parentId);
  for (let hops = 0; cur && hops < 20; hops++) {
    if (cur === taskId) return "a task cannot sit under itself";
    const row: { parent_task_id: string | null } | null = await db
      .prepare("SELECT parent_task_id FROM tasks WHERE id = ? AND user_id = ?")
      .bind(cur, userId)
      .first<{ parent_task_id: string | null }>();
    if (!row) return hops === 0 ? "parent_task_id not found" : null;
    cur = row.parent_task_id;
  }
  return taskId ? subtaskOrderProblem(db, userId, taskId, String(parentId)) : null;
}

// Deleting a task leaves the cards under it alone. The foreign key cascades, so
// without this one delete would take every child with it, undo included.
export const detachChildren = (db: D1Database, userId: string, id: string) =>
  db
    .prepare("UPDATE tasks SET parent_task_id = NULL WHERE parent_task_id = ? AND user_id = ?")
    .bind(id, userId);
