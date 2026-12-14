// When the last blocker is ticked off, say what it was holding up.
//
// This used to plan the freed task for today by itself. That filled Today with
// tasks nobody had chosen for it, so it now only reports: the app's toast offers
// "Plan for today", and the connector names the tasks and changes nothing.
//
// It derives from the completion rather than from the blocker's DUE date on
// purpose. A due date is a forecast; a completion already happened.
//
// Only tasks that are genuinely workable now are named:
//   - no plan of its own already,
//   - no OTHER open blocker (one down is not unblocked),
//   - not snoozed or date-blocked (both are explicit "not yet" answers),
//   - not a `whenever` task (those never take a date),
//   - not parked,
//   - not done.
export async function findNewlyUnblocked(
  db: D1Database,
  userId: string,
  completedTaskId: string,
  today: string
): Promise<{ id: string; title: string; seq: number | null }[]> {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.title, t.seq
         FROM tasks t
         JOIN task_dependencies d ON d.task_id = t.id
        WHERE d.depends_on_id = ?
          AND t.user_id = ?
          AND t.status != 'done'
          AND t.planned_date IS NULL
          AND t.whenever = 0
          AND t.parked_at IS NULL
          AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)
          AND (t.blocked_until IS NULL OR t.blocked_until <= ?)
          AND NOT EXISTS (
                SELECT 1 FROM task_dependencies d2
                  JOIN tasks b ON b.id = d2.depends_on_id
                 WHERE d2.task_id = t.id AND b.status != 'done'
              )`
    )
    .bind(completedTaskId, userId, today, today)
    .all<{ id: string; title: string; seq: number | null }>();
  return results ?? [];
}
