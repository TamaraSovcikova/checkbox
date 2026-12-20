// Every task view's query, in ONE place, used by the app (routes/views) AND the
// Claude connector (routes/mcp list_tasks).
//
// They used to be two copies, and they drifted: the connector's Today missed
// plans carried over from earlier days, due checkpoints and parents of steps due
// today; its Upcoming missed plan-only tasks and showed snoozed ones; its Overdue
// missed parents of overdue steps; its Backlog showed tasks planned for today.
// Claude was reading a different Today from the one on screen. A rule about what
// a view shows now has exactly one place to change.

import { addDaysIso } from "../../shared/tz";

export const TASK_VIEWS = [
  "today",
  "tomorrow",
  "upcoming",
  "overdue",
  "backlog",
  "whenever",
  "parked",
  "snoozed",
  "logbook",
  "completed-today",
  "focus",
] as const;
export type TaskView = (typeof TASK_VIEWS)[number];

export const isTaskView = (v: unknown): v is TaskView =>
  typeof v === "string" && (TASK_VIEWS as readonly string[]).includes(v);

// A snoozed task (snoozed_until in the future) is hidden from the active views
// until its day arrives. Appended to each active view's WHERE clause.
const NOT_SNOOZED = "AND (snoozed_until IS NULL OR snoozed_until <= ?)";

const OPEN = "user_id = ? AND status != 'done'";

export function viewQuery(
  view: TaskView,
  userId: string,
  today: string
): { sql: string; binds: unknown[] } {
  switch (view) {
    // Today: due today OR overdue OR scheduled today OR planned for today OR ANY
    // EARLIER day still not done ("Add to Today" that you did not finish) OR a
    // CHECKPOINT is due (checkpoint_next <= today) OR carrying an open SUBTASK due
    // today/overdue. Not done, not snoozed.
    //
    // The checkpoint clause is the pulse: a long-horizon task surfaces here on its
    // checkpoint date to be marked on track, then rolls to the next (see
    // shared/checkpoint). It leaves once acknowledged past the due date.
    //
    // `planned_date <= today`, not `= today`, so a task you planned and did not
    // finish stays put when the day rolls over instead of silently vanishing at
    // midnight. It mirrors the overdue rule for due dates (`due_date < today`): you
    // said you would do this, you have not, so it is still on your plate. It leaves
    // only when completed or explicitly removed (leaveTodayBody clears planned_date).
    //
    // The subtask clause is here because the work you owe today is not always a whole
    // task: a project task due next month can have one step due today, and before this
    // that step was reachable only by opening the task. The PARENT is what surfaces,
    // never a bare subtask row: the parent carries the context ("Tax return" then "post
    // the form"), it is what the client can already render and tick inline, and Today
    // stays a list of tasks rather than two kinds of thing. The row says why it is
    // there (hasSubtaskDueToday on the client), because a task appearing in Today for
    // a reason you cannot see is precisely how a filter becomes a bug report.
    //
    // STRICTLY `= ?`, unlike the parent's overdue rule: a subtask carries its parent
    // into Today ON ITS DUE DAY ONLY. It used to be `<=`, and a task with a step due
    // last Friday resurrected in Today every morning forever, surviving every
    // "Remove from Today" (each removal only snoozes to tomorrow, and tomorrow the
    // overdue step still matched). Her rule: once removed it stays out; a PAST step
    // is the OVERDUE view's job, and that view carries the parent below.
    // Subtasks carry no user_id; the EXISTS is scoped through the outer task, which
    // does, so this can never reach another user's rows.
    //
    // Keep in sync with the client mirror in lib/today.ts.
    case "today":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NULL
                AND (due_date = ? OR due_date < ? OR substr(scheduled_start,1,10) = ? OR planned_date <= ?
                     OR (checkpoint_next IS NOT NULL AND checkpoint_next <= ?)
                     OR EXISTS (SELECT 1 FROM subtasks s
                                 WHERE s.task_id = tasks.id AND s.done = 0
                                   AND s.due_date IS NOT NULL AND s.due_date = ?))
                ${NOT_SNOOZED}
              ORDER BY due_time IS NULL, due_time, priority`,
        binds: [userId, today, today, today, today, today, today, today],
      };

    // Tomorrow: what the day itself brings, which is every Today reason falling on
    // exactly that day. What is merely still open from today is NOT here: the page
    // shows that separately, or this would repeat the whole Today list.
    // A task set aside until tomorrow counts too when a date already passed would
    // put it straight back in Today.
    case "tomorrow": {
      const day = addDaysIso(today, 1);
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NULL
                AND (due_date = ? OR planned_date = ? OR substr(scheduled_start,1,10) = ?
                     OR checkpoint_next = ?
                     OR (snoozed_until = ? AND (due_date < ? OR planned_date < ? OR checkpoint_next < ?))
                     OR EXISTS (SELECT 1 FROM subtasks s
                                 WHERE s.task_id = tasks.id AND s.done = 0 AND s.due_date = ?))
                ${NOT_SNOOZED}
              ORDER BY due_time IS NULL, due_time, priority`,
        binds: [userId, day, day, day, day, day, day, day, day, day, day],
      };
    }

    // Upcoming: everything dated ahead of today. That means due dates, and ALSO a
    // task planned for a future day that carries no deadline at all.
    //
    // The planned clause is here because planned_date became a date you can SET
    // (it used to be writable only as "today", by the Add to Today button). A task
    // you deliberately planned for next Thursday and gave no deadline would
    // otherwise appear on no forward-looking list: not here, not in Today until the
    // day arrives, and not in the Backlog once it has an area. Planning it would
    // have made it less visible than leaving it alone, which is the opposite of
    // what a second date is for.
    //
    // Strictly `due_date IS NULL` on that side, so a task with both dates is listed
    // once, on its DEADLINE, which is the date that orders a forward list. Ordering
    // coalesces for the same reason: a plan-only task sorts by the only date it has.
    case "upcoming":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NULL
                AND (due_date > ? OR (due_date IS NULL AND planned_date > ?))
                ${NOT_SNOOZED}
              ORDER BY COALESCE(due_date, planned_date), due_time IS NULL, due_time, priority`,
        binds: [userId, today, today, today],
      };

    // Overdue carries a parent with an open PAST-DUE subtask too: when a step's day
    // passes unfinished, the parent moves here from Today (whose subtask clause is
    // strictly same-day). The task row's "N subtasks overdue" chip says why.
    case "overdue":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NULL
                AND (due_date < ?
                     OR EXISTS (SELECT 1 FROM subtasks s
                                 WHERE s.task_id = tasks.id AND s.done = 0
                                   AND s.due_date IS NOT NULL AND s.due_date < ?))
                ${NOT_SNOOZED}
              ORDER BY due_date IS NULL, due_date, priority`,
        binds: [userId, today, today, today],
      };

    // Backlog: unfiled and not done. A task you have planned for today is actively
    // being worked, so it does not sit in the Backlog as well (capturing from Today
    // should land in Today, not the Backlog). It reappears here once the day passes,
    // if it is still unfiled.
    //
    // A "whenever" task is not waiting to be filed, it is already where it
    // belongs (see whenever). Leaving it here too would make the Backlog the
    // thing the flag exists to stop it being: a pile you avoid opening.
    case "backlog":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NULL
                AND area_id IS NULL AND project_id IS NULL
                AND (planned_date IS NULL OR planned_date <> ?)
                AND whenever = 0
                ${NOT_SNOOZED}
              ORDER BY created_at DESC`,
        binds: [userId, today, today],
      };

    // Whenever: things with no date and no intention of having one. Hobby goals,
    // articles to read, curiosities. The pool you open when you have an hour and no
    // obligation, which is the whole reason the flag exists: a marker with nowhere
    // to go would just be a boolean you have to remember to filter by.
    //
    // Newest first, deliberately. There is no urgency to sort by, and the thing you
    // wrote down last week is the thing you are still curious about.
    case "whenever":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND whenever = 1 AND parked_at IS NULL
                ${NOT_SNOOZED}
              ORDER BY created_at DESC`,
        binds: [userId, today],
      };

    // Parked: deliberately set aside with no date, until something changes.
    //
    // This view is not a convenience on top of the flag, it IS the feature. A parked
    // task leaves every other list and nothing brings it back on its own, so without
    // somewhere to go and look, parking would be deletion with extra admin.
    //
    // Most recently parked first: the freshest decision is the one you are most
    // likely to be revisiting, and the oldest are the ones the weekly review nags
    // about by count rather than by making you scroll to them.
    case "parked":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NOT NULL
              ORDER BY parked_at DESC`,
        binds: [userId],
      };

    // Snoozed: everything currently deferred to a future day, soonest first. Lets
    // the user see and un-snooze what they hid.
    case "snoozed":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND snoozed_until IS NOT NULL AND snoozed_until > ?
              ORDER BY snoozed_until, priority`,
        binds: [userId, today],
      };

    case "logbook":
      return {
        sql: `SELECT * FROM tasks WHERE user_id = ? AND status = 'done'
              ORDER BY completed_at DESC LIMIT 200`,
        binds: [userId],
      };

    // Completed today: done tasks whose completion date is today (in user tz). Powers
    // the "Completed" strip under Today: a same-day history you can un-check to
    // restore. Naturally empties at midnight since it keys off today's date.
    case "completed-today":
      return {
        sql: `SELECT * FROM tasks WHERE user_id = ? AND status = 'done'
                AND completed_at >= ? AND completed_at < ?
              ORDER BY completed_at DESC`,
        // A range rather than substr(completed_at, 1, 10) = today: same rows,
        // but it can use idx_tasks_done instead of reading every task.
        binds: [userId, today, addDaysIso(today, 1)],
      };

    // Today's Focus (#3), in the order the user set: the first one is Now.
    case "focus":
      return {
        sql: `SELECT * FROM tasks WHERE ${OPEN}
                AND parked_at IS NULL AND focus_date = ?
              ORDER BY focus_rank`,
        binds: [userId, today],
      };
  }
}
