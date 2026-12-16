// A task with no date of any kind. Filed ones appear only on their area's page,
// so nothing brings them up on its own: the weekly review lists them, and a
// filter can ask for them (FilterQuery.dated).
//
// "No date" means no due date, no planned day, no time block and no checkpoint.
// Whenever tasks are excluded: having no date is the point of them.
export const UNDATED = `t.due_date IS NULL AND t.planned_date IS NULL
  AND t.scheduled_start IS NULL AND t.checkpoint_next IS NULL`;

// Open, filed, not parked, not whenever, not snoozed, and undated. Unfiled ones
// are left out because the Backlog already shows them. Binds: user id, today.
export const NO_DATE_SQL = `SELECT t.id, t.seq, t.title, t.created_at,
       COALESCE(p.name, a.name) AS place
  FROM tasks t
  LEFT JOIN projects p ON p.id = t.project_id
  LEFT JOIN areas a ON a.id = t.area_id
 WHERE t.user_id = ? AND t.status != 'done' AND t.parked_at IS NULL AND t.whenever = 0
   AND (t.area_id IS NOT NULL OR t.project_id IS NOT NULL)
   AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)
   AND ${UNDATED}
 ORDER BY t.created_at`;
