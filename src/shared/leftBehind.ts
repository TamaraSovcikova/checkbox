import type { Task } from "./types";

// A card can sit under another card (parent_task_id). Finishing the parent does
// not finish what is under it, so those cards used to be forgotten. They are
// asked about when the parent is finished, and raised here if they still remain.

// Open cards whose parent is finished. Parked ones have a look-again day of
// their own. Binds: user id.
export const LEFT_BEHIND_SQL = `SELECT t.id, t.seq, t.title, t.status, t.due_date, p.title AS parent_title
  FROM tasks t JOIN tasks p ON p.id = t.parent_task_id AND p.user_id = t.user_id
 WHERE t.user_id = ? AND t.status != 'done' AND t.parked_at IS NULL AND p.status = 'done'
 ORDER BY t.due_date IS NULL, t.due_date, t.created_at`;

export const openChildren = (t: Pick<Task, "children">) =>
  (t.children ?? []).filter((c) => c.status !== "done");

// Everything unfinished under a task: its steps, then the cards under it.
export const unfinishedUnder = (t: Pick<Task, "children" | "subtasks">) => [
  ...(t.subtasks ?? []).filter((s) => !s.done).map((s) => ({ id: s.id, title: s.title })),
  ...openChildren(t).map((c) => ({ id: c.id, title: c.title })),
];
