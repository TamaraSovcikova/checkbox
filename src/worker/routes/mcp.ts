// Checkbox MCP server: JSON-RPC 2.0 over HTTP (MCP streamable-HTTP transport).
// Mount at /mcp. Auth via Authorization: Bearer <token> (per-user or legacy).
//
// Two ways to authenticate, since different clients pass auth differently:
//   • Header: Authorization: Bearer <token>. Used by the local mcp-remote bridge
//     (Claude Desktop / Claude Code claude_desktop_config.json).
//   • Query:  ?token=<token>. Used by cloud-brokered connectors (Cowork /
//     claude.ai "Add custom connector"), whose UI only takes a URL + OAuth and
//     has no header field. The token rides in the registered URL instead.

import { blockProblem } from "../lib/order";
import { Hono } from "hono";
import type { Bindings } from "../db";
import { resolveBearerUser, uuid, now } from "../db";
import { hydrateTasks } from "./_hydrate";
import { generateDayPlan } from "../lib/planner";
import { extractNoteTasks } from "../../shared/notes";
import { insertCandidates, type CandidateInput } from "./notes";
import { upsertMailCandidate, type MailCandidateInput } from "./mail";
import { startCheckpointBody } from "../../shared/checkpoint";
import {
  checkDateFields,
  flagOn,
  WHENEVER_CLEARS,
} from "../../shared/dates";
import { CONNECTOR_TOOLS, makeAppCall, problem, type AppCall } from "../lib/connector-tools";
import { PARKED_DUE_SQL } from "../../shared/park";
import { LEFT_BEHIND_SQL } from "../../shared/leftBehind";
import { NO_DATE_SQL } from "../../shared/noDate";
import { runFilterQuery } from "./filters";
import {
  taskCode,
  parseTaskCode,
  looksLikeTaskCode,
  looksLikeIdPrefix,
} from "../../shared/taskCode";
import { parseVaultLine, renderVaultLine, pullDecision } from "../../shared/vault";
import { pushTaskToGcal } from "../lib/sync";
import { todayFor, userTz } from "../lib/tz";
import { daysBetweenIso, localDayOf, todayIn } from "../../shared/tz";
import { setFocus } from "../lib/focus";
import { viewQuery, isTaskView } from "../lib/viewSql";

export const mcp = new Hono<{ Bindings: Bindings }>();

// ── Auth ───────────────────────────────────────────────────────────────────────

// Effective Authorization header for a request: the real header if present, else
// a synthetic one built from a ?token= query param (cloud connectors can't set
// headers). Header wins so an explicit bearer is never overridden.
function authHeaderFor(header: string | undefined, queryToken: string | undefined): string | undefined {
  if (header) return header;
  if (queryToken) return `Bearer ${queryToken}`;
  return undefined;
}

// Resolve the MCP caller to a user_id via their bearer token (per-user tokens in
// mcp_tokens, or the legacy MCP_AUTH_TOKEN -> owner). Returns null when the token
// is missing/unknown. Dev-open fallback: LOCAL DEVELOPMENT ONLY (DEV_AUTH_BYPASS),
// and only when nothing is configured at all (no MCP_AUTH_TOKEN and no per-user
// tokens). It used to apply in production too, so revoking the last token while
// the legacy secret was unset would have opened the connector to anyone.
export async function mcpUser(
  env: Bindings,
  header: string | undefined
): Promise<string | null> {
  const uid = await resolveBearerUser(env, header);
  if (uid) return uid;
  if (env.DEV_AUTH_BYPASS === "1" && !env.MCP_AUTH_TOKEN) {
    const anyToken = await env.DB.prepare(
      "SELECT 1 FROM mcp_tokens LIMIT 1"
    ).first();
    if (!anyToken) {
      const owner = await env.DB.prepare(
        "SELECT id FROM users ORDER BY created_at LIMIT 1"
      ).first<{ id: string }>();
      return owner?.id ?? null;
    }
  }
  return null;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function ok(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function err(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}


function text(s: string) {
  return { content: [{ type: "text", text: s }] };
}
function json(v: unknown) {
  return text(JSON.stringify(v, null, 2));
}

// Does this task belong to the caller? Gate every subtask/dependency write on it
// so the single-user isolation pattern holds even over MCP.
async function ownsTask(
  db: D1Database,
  userId: string,
  id: string
): Promise<boolean> {
  const r = await db
    .prepare("SELECT 1 FROM tasks WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first();
  return !!r;
}

// ── Tool definitions ───────────────────────────────────────────────────────────

// Every field a task takes, for create_task, create_tasks and update_task alike.
// They were hand-kept lists, and update_task's had lost `whenever` and
// `optional`: the handler accepted both, but an agent only passes what a schema
// shows it. A clearable field must list null in its type (see shared/dates).
export const TASK_FIELDS = {
  title: { type: "string" },
  notes: { type: ["string", "null"] },
  priority: { type: "number", enum: [1, 2, 3, 4], description: "1=urgent 2=this week 3=flexible 4=backlog" },
  status: { type: "string", enum: ["todo", "doing", "done"] },
  due_date: { type: ["string", "null"], description: "YYYY-MM-DD: the deadline." },
  due_time: { type: ["string", "null"], description: "HH:MM" },
  planned_date: {
    type: ["string", "null"],
    description:
      "YYYY-MM-DD: the day the user means to work on it. Today's date puts the task in Today (this is 'add to Today'); it does NOT change the deadline.",
  },
  scheduled_start: { type: ["string", "null"], description: "ISO datetime: start of a calendar time-block." },
  scheduled_end: { type: ["string", "null"] },
  time_estimate_min: { type: ["number", "null"] },
  whenever: {
    type: "number",
    enum: [0, 1],
    description:
      "1 = 'whenever I have the chance': it will never carry a date (a hobby goal, an article to read). It leaves the dated views and lives in the Whenever list. Setting it clears the task's dates; setting a date later clears it.",
  },
  optional: {
    type: "number",
    enum: [0, 1],
    description: "1 = a nice-to-have rather than a commitment.",
  },
  snoozed_until: {
    type: ["string", "null"],
    description: "YYYY-MM-DD, or null to un-snooze. Hidden from every active view until that day, then back untouched. A day past a deadline still ahead is shortened to the deadline.",
  },
  blocked_until: {
    type: ["string", "null"],
    description: "YYYY-MM-DD. Cannot be started before this day. Unlike snooze the task stays visible, marked blocked.",
  },
  waiting_on: {
    type: ["string", "null"],
    description:
      "Free text: an EXTERNAL thing this waits on ('the card arrives'). To wait on another task use set_task_dependency.",
  },
  waiting_expected: {
    type: ["string", "null"],
    description: "YYYY-MM-DD: when the waiting_on thing is expected. After it the task shows a nudge to chase.",
  },
  parked_at: {
    type: ["string", "null"],
    description:
      "ISO timestamp (now) to park, or null to un-park. Parking sets work aside pending some change: it leaves every list until its look-again day. Not for a short deferral (snoozed_until) or a wish (whenever).",
  },
  park_reason: {
    type: ["string", "null"],
    description: "One line: what would restart this. Always set it alongside parked_at.",
  },
  park_review_on: {
    type: ["string", "null"],
    description: "YYYY-MM-DD: the day to look at a parked task again. 30 days from parking if not given.",
  },
  area_id: { type: ["string", "null"] },
  project_id: { type: ["string", "null"], description: "A task in a project takes that project's area." },
  parent_task_id: {
    type: ["string", "null"],
    description: "The task this one sits under. It stays a full task and shows in every list on its own.",
  },
  section_id: { type: ["string", "null"], description: "Section within a project" },
  board_column: {
    type: ["string", "null"],
    description: "Kanban column name (must match one of the project's board_columns)",
  },
  recurrence: {
    type: ["string", "null"],
    description:
      "daily | weekdays | weekly | monthly | yearly | weekly:<mon,tue,...> | every:<N>:day|week|month|year. Null stops it repeating.",
  },
  recurrence_mode: {
    type: "string",
    enum: ["fixed", "after_completion"],
    description: "fixed = advance from the due date; after_completion = from the completion day. Default fixed.",
  },
  recurrence_until: {
    type: ["string", "null"],
    description: "YYYY-MM-DD: the last day an occurrence may land on. Not together with recurrence_count.",
  },
  recurrence_count: {
    type: ["number", "null"],
    description: "Occurrences REMAINING. Not together with recurrence_until.",
  },
  label_names: {
    type: "array",
    items: { type: "string" },
    description: "Label names (created if missing). This is the task's whole set.",
  },
  gmail_thread_id: { type: ["string", "null"], description: "If it came from an email: the Gmail thread id." },
  gmail_message_id: { type: ["string", "null"] },
  gmail_permalink: { type: ["string", "null"], description: "Link to the Gmail thread." },
};

export const TOOLS = [
  {
    name: "list_tasks",
    description:
      "List tasks. Use `view` for smart views (today/tomorrow/upcoming/overdue/backlog/logbook), or filter by project_id/area_id/status.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: [
            "today",
            "tomorrow",
            "upcoming",
            "overdue",
            "backlog",
            "logbook",
            "whenever",
            "parked",
            "snoozed",
            "focus",
            "completed-today",
          ],
          description:
            "Smart view filter. `tomorrow` is what falls on that day (due, planned, or a step due), not what is still open from today. `whenever` is the no-deadline-ever pool (hobby goals, things to read): browse it when there is spare time, never schedule from it.",
        },
        project_id: { type: "string" },
        area_id: { type: "string" },
        status: { type: "string", enum: ["todo", "doing", "done"] },
        search: {
          type: "string",
          description: "Partial title match (case-insensitive)",
        },
      },
    },
  },
  {
    name: "create_task",
    description:
      "Create a new task. title is required. For a repeating task set `recurrence`; completing it crosses it out for the day and the next occurrence returns the following morning. " +
      "parent_task_id files it under another task as a full task of its own (create_subtask makes a light checklist step instead).",
    inputSchema: { type: "object", properties: TASK_FIELDS, required: ["title"] },
  },
  {
    name: "update_task",
    description:
      "Update one or more fields of an existing task. Only the fields you pass change; pass null to clear one. " +
      "`notes` replaces the whole note. label_names REPLACES the task's labels with exactly that set (pass [] to clear).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, ...TASK_FIELDS },
      required: ["id"],
    },
  },
  {
    name: "complete_task",
    description:
      "Mark a task done (or un-done with done=false). Names any task this unblocks and changes nothing on it: offer it for today, and set planned_date only if the user says yes. " +
      "Also names any checklist steps still unticked and any cards still open under it: ask the user what to do with them before ending your turn, never leave them unmentioned.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        done: { type: "boolean", default: true },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_task",
    description:
      "Permanently delete a task. Cards under it stay. Returns a snapshot that restore_task can undo it with.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "reschedule_task",
    description: "Change the due date (and optionally time) of a task.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        due_date: {
          // ["string", "null"], not "string". The old schema said string and the
          // description said "or null to clear", so callers sent the STRING
          // "null" and the column took it. A field that can be cleared has to
          // say so in its type.
          type: ["string", "null"],
          description: "YYYY-MM-DD, or null to clear",
        },
        due_time: { type: ["string", "null"], description: "HH:MM, or null to clear" },
      },
      required: ["id", "due_date"],
    },
  },
  {
    name: "set_task_checkpoint",
    description:
      "Set (or clear) a checkpoint on a task: make it surface in Today every N days to check progress, without changing its due date. Use for a long-horizon task that needs steady work ('write the thesis'). days = 0 (or omitted) turns checkpoints off. Checkpoints stop on their own once the next pulse would reach the due date.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        days: {
          type: "number",
          description: "Interval in days between check-ins. 0 or omit to turn off.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "schedule_block",
    description:
      "Time-block a task on the calendar by setting scheduled_start and scheduled_end. This also pushes an event to Google Calendar if connected.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        scheduled_start: {
          type: "string",
          description: "ISO datetime, e.g. 2026-07-01T14:00:00",
        },
        scheduled_end: { type: "string" },
      },
      required: ["id", "scheduled_start", "scheduled_end"],
    },
  },
  {
    name: "list_areas",
    description: "List all areas. Archived ones only with include_archived.",
    inputSchema: { type: "object", properties: { include_archived: { type: "boolean" } } },
  },
  {
    name: "list_projects",
    description: "List projects. Optionally filter by area_id or status.",
    inputSchema: {
      type: "object",
      properties: {
        area_id: { type: "string" },
        status: {
          type: "string",
          enum: ["active", "completed", "archived"],
        },
      },
    },
  },
  {
    name: "list_labels",
    description: "List all labels.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "triage_backlog",
    description:
      "Return all backlog tasks (no area/project assigned) together with available areas and projects. Use this to analyse the backlog and decide where each task belongs, then call apply_triage with your assignments.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "apply_triage",
    description:
      "Assign backlog tasks to areas or projects. Pass the list of assignments from your triage analysis.",
    inputSchema: {
      type: "object",
      properties: {
        assignments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              task_id: { type: "string" },
              area_id: { type: "string" },
              project_id: { type: "string" },
            },
            required: ["task_id"],
          },
        },
      },
      required: ["assignments"],
    },
  },
  {
    name: "plan_my_day",
    description:
      "Return today's tasks, overdue tasks, and calendar events so you can suggest a focused day plan.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "YYYY-MM-DD (defaults to today in the user's time zone)",
        },
      },
    },
  },
  {
    name: "propose_day_plan",
    description:
      "Draft and persist a proposed time-blocked schedule for today (the ambient planner). Blocks today's open tasks around calendar meetings; the user accepts it with one tap in the app. Returns the proposed blocks.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "add_mail_candidates",
    description:
      "Gmail coverage: record a VERDICT for every email thread you reviewed, so the user can audit at a glance that nothing slipped. Call this once per planning run with one entry PER MESSAGE you looked at in the fetch window, including ones you deliberately skipped (pass verdict='skipped' with a one-line reason). This is what makes coverage provable: a thread with no row reads as 'never considered'. Set verdict='filed' and task_id when you created a task from it (also pass the same gmail_thread_id/message_id/permalink on create_task). Dedupe is on message_id and safe to re-run; a row a human has dismissed or filed is frozen and will not be overwritten.",
    inputSchema: {
      type: "object",
      properties: {
        candidates: {
          type: "array",
          description: "One entry per message reviewed.",
          items: {
            type: "object",
            properties: {
              thread_id: { type: "string" },
              message_id: { type: "string", description: "The specific message id (the dedupe key)." },
              from_addr: { type: "string" },
              subject: { type: "string" },
              snippet: { type: "string", description: "Gmail's snippet. Do NOT send bodies." },
              received_at: { type: "string", description: "ISO datetime." },
              permalink: { type: "string", description: "https://mail.google.com/... link to the thread." },
              verdict: {
                type: "string",
                enum: ["pending", "filed", "skipped"],
                description: "filed = you made a task; skipped = not task-worthy (give a reason); pending = unsure.",
              },
              reason: { type: "string", description: "One line: why filed or skipped." },
              task_id: { type: "string", description: "The task you created, when verdict='filed'." },
            },
            required: ["thread_id", "message_id"],
          },
        },
      },
      required: ["candidates"],
    },
  },
  {
    name: "scan_notes_for_tasks",
    description:
      "Bridge Obsidian notes into Checkbox. Pass the raw text of one or more vault notes; the server extracts unchecked `- [ ]` checkboxes and TODO/FIXME markers (with source path + line) and files them as pending candidates the user accepts into Backlog. Also pass any looser commitments you spotted (e.g. 'I should email Sam') via `commitments`. Deduplicated, safe to re-run. Returns how many new candidates were added.",
    inputSchema: {
      type: "object",
      properties: {
        notes: {
          type: "array",
          description: "The notes to scan.",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Vault-relative path, e.g. 'Daily/2026-07-07.md'" },
              text: { type: "string", description: "The full raw markdown of the note" },
            },
            required: ["text"],
          },
        },
        commitments: {
          type: "array",
          description: "Looser action items you inferred (not literal checkboxes).",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              path: { type: "string" },
              line: { type: "number" },
              context: { type: "string" },
            },
            required: ["title"],
          },
        },
      },
    },
  },
  {
    name: "sync_vault_tasks",
    description:
      "Two-way vault sync, PULL direction. Pass the CURRENT state of every task checkbox line found in vault notes that have linked tasks (tasks store source_path). For each linked task the server reconciles v1 fields only (done-state, due date via the Obsidian Tasks date field, #now -> planned today): a line the vault edited since last sync applies to the task; a line unchanged while Checkbox changed waits for writeback; both changed = CONFLICT, resolved vault-wins-on-done / Checkbox-wins-on-date, and REPORTED back so the user hears about it. Titles never sync in either direction. Lines with no linked task are returned as unmatched (offer scan_notes_for_tasks for those). Safe to re-run.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Every checkbox task line from the synced notes, verbatim.",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Vault-relative note path" },
              line: { type: "number", description: "1-indexed line number now" },
              text: { type: "string", description: "The full line, verbatim" },
            },
            required: ["path", "line", "text"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "list_vault_writebacks",
    description:
      "Two-way vault sync, PUSH direction, step 1. Returns every linked task whose done-state or due date changed in Checkbox since the vault last agreed, with the exact old line (source_text) and the exact new line to write (new_text, computed server-side: only the checkbox char and the date token differ). APPLY PROTOCOL, follow strictly: (1) in each file, replace the old line with new_text ONLY on an exact match of the old line; (2) never delete, reorder, or otherwise edit lines; (3) never touch a file not named here; (4) if the old line is not found, skip that item and say so; (5) on the user's FIRST sync pass, show the planned edits and ask before writing (dry run); (6) report every edit made; (7) finish by calling confirm_vault_writebacks with what was actually applied.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "confirm_vault_writebacks",
    description:
      "Two-way vault sync, PUSH direction, step 2. After applying edits from list_vault_writebacks, confirm what was written so the server clears the dirty flags and stores the new line text/number. Only confirm lines you actually wrote.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Task id" },
              new_text: { type: "string", description: "The line as now written in the file" },
              new_line: { type: "number", description: "1-indexed line number now (optional)" },
            },
            required: ["id", "new_text"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "daily_brief",
    description:
      "Return a concise summary of today: task stats, what's due, what's overdue, and today's calendar events.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "YYYY-MM-DD (defaults to today)",
        },
      },
    },
  },
  {
    name: "weekly_review",
    description:
      "Return stats for the past week (completed, slipped) and upcoming tasks for the next 7 days.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_calendar",
    description: "Return cached Google Calendar events for a given date.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "YYYY-MM-DD (defaults to today)",
        },
      },
    },
  },

  // ── Structure: areas, projects, subtasks, dependencies (write tools) ────────
  {
    name: "get_task",
    description:
      "Return one task with its labels and checklist (`subtasks`), and every task it is linked to: `depends_on` (what blocks it), `blocks` (what it blocks), `related`, `children` (its subtasks, full tasks of their own) and `parent` (the main task it is part of).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "create_tasks",
    description:
      "Batch-create multiple tasks in one call. Each item takes the same fields as create_task. Returns the created ids.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: { type: "object", properties: TASK_FIELDS, required: ["title"] },
          description: "Array of task objects (same shape as create_task input).",
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "create_area",
    description: "Create an area (a permanent life bucket, e.g. Work, Health).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        color: { type: "string", description: "Palette key, e.g. sky/emerald/rose" },
        icon: { type: "string", description: "Icon key, e.g. briefcase/heart" },
      },
      required: ["name"],
    },
  },
  {
    name: "update_area",
    description: "Update an area's name, color, icon, palette or banner, or bring an archived one back.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        color: { type: ["string", "null"] },
        icon: { type: ["string", "null"] },
        palette: { type: ["string", "null"], description: "Colour theme key for the area's page." },
        banner: { type: ["string", "null"], description: "https image URL, or null to remove it." },
        archived: { type: "boolean", description: "false restores an archived area." },
      },
      required: ["id"],
    },
  },
  {
    name: "archive_area",
    description: "Archive an area (soft: it stops showing in lists but is not deleted).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "create_project",
    description:
      "Create a project (a board/sprint under an area). Kanban columns default to To do/Doing/Done.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        area_id: { type: "string" },
        description: { type: "string" },
        goal: { type: "string" },
        due_date: { type: ["string", "null"], description: "YYYY-MM-DD, or null" },
        board_columns: {
          type: "array",
          items: { type: "string" },
          description: "Kanban column names, in order.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_project",
    description: "Update a project's fields. status completed or archived closes it, active reopens it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        area_id: { type: ["string", "null"] },
        description: { type: ["string", "null"] },
        goal: { type: ["string", "null"] },
        status: { type: "string", enum: ["active", "completed", "archived"] },
        start_date: { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear" },
        due_date: { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear" },
        starred: { type: "number", enum: [0, 1] },
        board_columns: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
    },
  },
  {
    name: "archive_project",
    description: "Archive a project (sets status=archived; reversible via update_project).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "create_subtask",
    description:
      "Add a checklist subtask (a step) to a task. A step can carry its OWN due date and priority: a step due today pulls its parent into the Today view and the parent then renders AS that step, so this is how you say 'the bit of this that is owed now'.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        title: { type: "string" },
        due_date: {
          type: ["string", "null"],
          description:
            "YYYY-MM-DD, or null. The STEP's own deadline, independent of the task's.",
        },
        priority: {
          type: ["number", "null"],
          enum: [1, 2, 3, 4, null],
          description: "The step's own priority, or null to inherit the task's.",
        },
      },
      required: ["task_id", "title"],
    },
  },
  {
    name: "update_subtask",
    description: "Update a checklist step: title, done, its own due date or priority.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        done: { type: "boolean" },
        due_date: {
          type: ["string", "null"],
          description: "YYYY-MM-DD, or null to clear. The step's own deadline.",
        },
        priority: {
          type: ["number", "null"],
          enum: [1, 2, 3, 4, null],
          description: "The step's own priority, or null to inherit the task's.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_subtask",
    description: "Delete a checklist subtask.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "set_task_dependency",
    description:
      "Make one task depend on (be blocked by) another: task_id waits on depends_on_id. To say A blocks B, pass task_id B and depends_on_id A. A subtask may block its main task, only when the user says it has to come first; a main task cannot block its own subtask. Rejects any link that would leave tasks waiting on each other in a circle.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        depends_on_id: { type: "string" },
      },
      required: ["task_id", "depends_on_id"],
    },
  },
  {
    name: "remove_task_dependency",
    description: "Remove a block, from either side: task_id is the task that waits, depends_on_id the one blocking it.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        depends_on_id: { type: "string" },
      },
      required: ["task_id", "depends_on_id"],
    },
  },

  {
    name: "link_tasks",
    description:
      "Link two tasks as related. Symmetric and non-blocking: neither task waits on the other and the Flow runway is unaffected. Use for tasks that belong together (same trip, same errand run); use set_task_dependency instead when one genuinely has to happen first.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        linked_id: { type: "string" },
      },
      required: ["task_id", "linked_id"],
    },
  },
  {
    name: "unlink_tasks",
    description: "Remove a related link between two tasks. Removes both directions.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        linked_id: { type: "string" },
      },
      required: ["task_id", "linked_id"],
    },
  },

  // ── Cadence trackers ────────────────────────────────────────────────────────
  // Things measured by "how long since", not "due when". Answering "when did I
  // last call mum?" and logging it afterwards are the two things worth doing
  // from a chat, which is why these three exist and nothing more.
  // ── Saved filters ─────────────────────────────────────────────────────────
  // The filter query language is the richest thing in the app and the connector
  // could not see it at all: not to run one, not to build one. An agent asked
  // "what is in my Week filter" had no way to answer.
  {
    name: "list_filters",
    description:
      "List her saved filters with their queries. Use run_filter to see what one currently matches.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_filter",
    description:
      "Return the tasks a saved filter currently matches. Identify it by id OR by name (case-insensitive).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string", description: "Alternative to id." },
      },
    },
  },
  {
    name: "save_filter",
    description:
      "Create a saved filter, or update one by passing its id. The query is ANDed across fields, EXCEPT the two dates, which combine according to `dates`. Everything is optional; an empty query matches every open task.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Omit to create, pass to update." },
        name: { type: "string" },
        query: {
          type: "object",
          description: "The filter itself. All fields optional and ANDed together.",
          properties: {
            text: { type: "string", description: "Substring of the title or notes." },
            priority_max: {
              type: "number",
              enum: [1, 2, 3, 4],
              description: "Tasks at or above this priority (priority <= N).",
            },
            label: { type: "string", description: "Label NAME." },
            area_id: { type: "string" },
            project_id: { type: "string" },
            status: { type: "string", enum: ["open", "done", "any"] },
            due: {
              type: "string",
              enum: ["any", "overdue", "today", "week", "month", "range", "none"],
              description:
                "week/month are ROLLING windows from today (next 7 / next 30 days), not calendar weeks or months. `range` reads due_from/due_to.",
            },
            dated: {
              type: "string",
              enum: ["any", "yes", "no"],
              description: "`no`: no date of any kind (due, planned, time block or checkpoint). `yes`: at least one.",
            },
            due_from: { type: "string", description: "YYYY-MM-DD, inclusive. Range mode only." },
            due_to: { type: "string", description: "YYYY-MM-DD, inclusive. Range mode only." },
            planned: {
              type: "string",
              enum: ["any", "overdue", "today", "week", "month", "range", "none"],
              description:
                "Same vocabulary over planned_date (the day she means to work on it). `overdue` here means a plan she did not get to, not a missed deadline.",
            },
            planned_from: { type: "string" },
            planned_to: { type: "string" },
            dates: {
              type: "string",
              enum: ["all", "any"],
              description:
                "How the two DATE conditions combine with each other; everything else stays ANDed. 'any' is what expresses 'due next week OR planned next week'. Default 'all'.",
            },
            whenever: { type: "string", enum: ["any", "yes", "no"] },
            optional: { type: "string", enum: ["any", "yes", "no"] },
            recurring: { type: "string", enum: ["any", "yes", "no"] },
            blocked: {
              type: "string",
              enum: ["any", "yes", "no"],
              description:
                "Blocked = an OPEN task blocker, or a blocked_until date still ahead.",
            },
            parked: {
              type: "string",
              enum: ["any", "yes", "no"],
              description:
                "Defaults to 'no' when omitted, unlike every other field here: a filter is a working list and parked work stays out of one unless asked for.",
            },
          },
        },
      },
      required: ["name"],
    },
  },
  {
    name: "delete_filter",
    description: "Delete a saved filter. The tasks it matched are untouched.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "set_focus",
    description:
      "Set today's Focus: an ordered shortlist of what to work on now, separate from priority. Pass task ids or codes in the order to do them; the first is 'Now'. Replaces today's focus entirely; an empty list clears it. Focused tasks are put in Today if they are not already. Focus expires at the end of the user's day. Read it back with list_tasks view 'focus'. Keep it short (about 5).",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Task ids or codes (CB-142), in order. First = Now.",
        },
      },
      required: ["ids"],
    },
  },
  {
    name: "list_trackers",
    description:
      "List cadence trackers with how long it has been since each was last done. Use for questions like 'who have I not spoken to in a while' or 'when did I last call X'. `days_since` is null when it has never been logged; `target_days` is null when the tracker is only counting and has no cadence to be late against.",
    inputSchema: {
      type: "object",
      properties: {
        area_id: { type: "string", description: "Only trackers filed under this area." },
        due_only: {
          type: "boolean",
          description: "Only those at or past their target cadence, or never logged.",
        },
      },
    },
  },
  {
    name: "update_tracker",
    description:
      "Update a cadence tracker: rename it, change or clear its target cadence, move it to a section, or turn its auto-task on and off. Only the fields you pass change.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        target_days: {
          type: ["number", "null"],
          description: "Desired interval in days, or null to just count with no target.",
        },
        area_id: { type: ["string", "null"] },
        section: { type: ["string", "null"], description: "Section heading on the Cadences page." },
        auto_task: {
          type: "boolean",
          description:
            "true = put a task on her Today page when this goes past its cadence. Needs a target_days to mean anything.",
        },
        task_title: {
          type: ["string", "null"],
          description: "Template for the emitted task. {name} interpolates the tracker's name.",
        },
        archived: { type: "boolean", description: "true retires it without deleting its history." },
      },
      required: ["id"],
    },
  },
  {
    name: "log_tracker",
    description:
      "Record that a tracker happened, which resets its counter. Use when told something like 'I just called Ivka'. Defaults to now; pass occurred_at to backdate.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Tracker id (from list_trackers)." },
        occurred_at: {
          type: "string",
          description: "ISO datetime, or YYYY-MM-DD. Defaults to now.",
        },
        note: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "create_tracker",
    description:
      "Start tracking something by how long since it last happened (a person to keep in touch with, a plant, a backup). Omit target_days to count without a cadence.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        target_days: {
          type: "number",
          description: "Desired interval in days. Omit for no target.",
        },
        area_id: { type: "string" },
        kind: {
          type: "string",
          description: "contact | habit | maintenance | health. Label only.",
        },
        last_at: {
          type: "string",
          description: "ISO datetime of the last occurrence, if it already happened.",
        },
        auto_task: {
          type: "boolean",
          description:
            "Create a real task when it goes past target_days. Needs a target to mean anything.",
        },
        task_title: {
          type: "string",
          description:
            "What that task is called. `{name}` becomes the tracker's name, e.g. 'Call {name}', and keeps up if the tracker is renamed. Omit to use the name alone.",
        },
      },
      required: ["name"],
    },
  },
] as const;

// ── Tool handlers ──────────────────────────────────────────────────────────────

// Today in the user's zone. Same shape as the copies in views/filters/stats.

// Whole calendar days between two YYYY-MM-DD days. UTC construction so a DST
// boundary cannot make a day 23 or 25 hours long and round the wrong way.
// Mirrors client/lib/cadence.ts daysBetween; keep the two in step.
// Fields whose change means the Google Calendar event must be reconciled.
// Best-effort GCal reconcile after a task write. Awaited (MCP has no waitUntil)
// but wrapped so a Google hiccup never fails the tool call. pushTaskToGcal now
// also removes the event when a task is unscheduled.
async function gcalSync(env: Bindings, userId: string, id: string): Promise<void> {
  await pushTaskToGcal(env, id, userId).catch((e) => console.error("mcp gcal sync:", e));
}

// Why a block might not have reached Google: no account at all, or an account
// whose refresh token expired/was revoked. Either way the write silently no-ops,
// so say so in the tool response rather than letting it look successful.
async function calendarWarning(
  env: Bindings,
  userId: string
): Promise<string> {
  const row = await env.DB.prepare(
    "SELECT last_error FROM calendar_accounts WHERE user_id = ? LIMIT 1"
  )
    .bind(userId)
    .first<{ last_error: string | null }>();
  if (!row) {
    return " NOTE: no Google Calendar is connected, so this block was NOT pushed to Google. Connect one in Checkbox under Settings > Google Calendar.";
  }
  if (row.last_error) {
    return " NOTE: Google Calendar sync is broken (the saved token expired or was revoked), so this block was NOT pushed. Reconnect in Checkbox under Settings > Google Calendar.";
  }
  return "";
}

// Every task the connector hands back carries the two things a client needs to
// NAME it: the short code, and a link that opens it.
//
// Applied centrally rather than at each return, because there are a dozen places
// that return tasks and the whole complaint was that one of them handed over a
// uuid. A decoration that has to be remembered is one that will be forgotten.
function withRefs<T extends Record<string, unknown>>(
  task: T,
  base: string
): T & { code: string | null; url: string | null } {
  const code = taskCode(task.seq as number | null);
  // The tasks it is linked to are named the same way, or a session asked "what
  // does this block?" has only a uuid to answer with.
  const linked: Record<string, unknown> = {};
  for (const key of ["depends_on", "blocks", "related", "children", "parent"]) {
    const v = task[key];
    if (Array.isArray(v)) linked[key] = v.map((t) => withRefs(t, base));
    else if (v) linked[key] = withRefs(v as Record<string, unknown>, base);
  }
  return {
    ...task,
    ...linked,
    code,
    // By CODE, not by uuid: the link and the thing she reads out are then the
    // same string, and a link she can retype is worth more than a shorter one.
    url: code ? `${base}/task/${code}` : null,
  };
}

const decorate = (tasks: Record<string, unknown>[], base: string) =>
  tasks.map((t) => withRefs(t, base));

// Tasks by title and code, for a reply that will be read out to the user.
async function nameTasks(db: D1Database, userId: string, ids: string[]): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT id, seq, title FROM tasks WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(userId, ...ids)
    .all<{ id: string; seq: number | null; title: string }>();
  return ids.map((id) => {
    const t = results.find((x) => x.id === id);
    return t ? `"${t.title}"${t.seq ? ` (${taskCode(t.seq)})` : ""}` : "that task";
  });
}

// Resolve whatever the client passed as a task id into a real one.
//
// The point of a short code is that she can SAY it: "close CB-142". If the tools
// only took uuids, an agent hearing that would have to search by title first,
// and the code would be decoration. A uuid passes straight through, so nothing
// that worked before changes.
async function resolveTaskId(
  db: D1Database,
  userId: string,
  ref: unknown
): Promise<string | null> {
  const raw = typeof ref === "string" ? ref.trim() : "";
  if (!raw) return null;
  const seq = parseTaskCode(raw);
  if (seq != null) {
    const row = await db
      .prepare("SELECT id FROM tasks WHERE user_id = ? AND seq = ?")
      .bind(userId, seq)
      .first<{ id: string }>();
    return row?.id ?? null;
  }
  // A uuid fragment, which is what an older agent quotes and what she may paste
  // back at one. Ambiguous prefixes resolve to nothing rather than to a guess:
  // acting on the wrong task is worse than saying the reference was unclear.
  if (raw.length < 36 && looksLikeIdPrefix(raw)) {
    const { results } = await db
      .prepare("SELECT id FROM tasks WHERE user_id = ? AND id LIKE ? LIMIT 2")
      .bind(userId, `${raw.toLowerCase()}%`)
      .all<{ id: string }>();
    return results?.length === 1 ? results[0].id : null;
  }
  return raw; // a full uuid, or something that will simply not match
}

// A saved filter's stored query is JSON text written by the app. Parsed
// defensively: a filter whose query somehow will not parse should read as an
// empty filter rather than take the whole call down.
function safeQuery(raw: unknown): Record<string, unknown> {
  try {
    return JSON.parse(String(raw ?? "{}"));
  } catch {
    return {};
  }
}

// Filters are addressable by id OR by name, because in a chat she says "run my
// Week filter", not a uuid. Name match is case-insensitive and exact: a
// substring match would silently run the wrong filter.
async function findFilter(
  db: D1Database,
  userId: string,
  args: Record<string, unknown>
): Promise<{ id: string; name: string; query: string } | null> {
  if (args.id)
    return db
      .prepare("SELECT id, name, query FROM saved_filters WHERE id = ? AND user_id = ?")
      .bind(args.id, userId)
      .first();
  if (args.name)
    return db
      .prepare(
        "SELECT id, name, query FROM saved_filters WHERE user_id = ? AND lower(name) = lower(?)"
      )
      .bind(userId, args.name)
      .first();
  return null;
}

// What a client is told, once, at connect time.
//
// Kept short and concrete. An instruction block that explains the whole app gets
// skimmed; three rules about how to name a task do not.
const HOW_TO_TALK_ABOUT_TASKS = [
  "Every task carries a short code (CB-142) and a url. When you mention a task to the user, write its TITLE as a markdown link to that url, and put the code after it: [Buy the tickets](https://.../task/CB-142) (CB-142).",
  "NEVER quote a task's uuid to the user. It cannot be read aloud, searched for, or typed, and the user has said it makes a conversation about their own tasks impossible to follow up on. The uuid is for tool calls only.",
  "Tools that take a task id also accept a code, so you can act on what the user says: 'close CB-142' works without a lookup.",
].join("\n");

// The connector says label_names, the app's routes say labelNames.
const forApp = ({ label_names, ...rest }: Record<string, unknown>) =>
  Array.isArray(label_names) ? { ...rest, labelNames: label_names.map(String) } : rest;

// Tasks a completion just freed. Named, never planned (lib/unblock).
const freedNote = (freed?: { title: string; seq: number | null }[]) =>
  freed?.length
    ? ` Now unblocked, not planned: ${freed
        .map((t) => `${t.title}${t.seq ? ` (${taskCode(t.seq)})` : ""}`)
        .join(", ")}. Ask whether to plan ${freed.length === 1 ? "it" : "them"} for today.`
    : "";

// Finishing a card does not finish the cards under it, so they are said out loud.
// Finishing a task never touches what is left under it. Both kinds are named so
// the session asks the user, which is the question the app's own Complete asks.
const underNote = (
  open?: { title: string; seq: number | null }[],
  steps?: { title: string }[]
) =>
  (open?.length
    ? ` Still open under it: ${open
        .map((t) => `${t.title}${t.seq ? ` (${taskCode(t.seq)})` : ""}`)
        .join(", ")}. Ask whether to finish, keep or delete ${open.length === 1 ? "it" : "them"}.`
    : "") +
  (steps?.length
    ? ` Checklist steps still unticked: ${steps.map((s) => s.title).join("; ")}. Ask the user whether to tick ${steps.length === 1 ? "it" : "them all"} (complete_all_subtasks) or leave ${steps.length === 1 ? "it" : "them"} open; do not decide for them.`
    : "");

async function handleTool(
  name: string,
  args: Record<string, unknown>,
  env: Bindings,
  userId: string,
  call: AppCall
): Promise<unknown> {
  const db = env.DB;
  // Where her app lives, for the task links below. Trailing slash trimmed so
  // `${base}/task/...` cannot come out doubled.
  const base = (env.WORKER_URL ?? "").replace(/\/$/, "");

  // ── Every date-shaped argument, checked and normalised before any handler
  // sees it. THIS is where the "null" dates came from: reschedule_task typed
  // due_date as a plain string while its description said "or null to clear",
  // so a caller wanting to clear a date sent the four characters n-u-l-l, the
  // column took them, and the client's formatter threw on a value that is not a
  // date. About 50 tasks were affected and the app rendered blank.
  //
  // Done here rather than per-handler because the failure was a gap between two
  // places that were each individually reasonable. One gate, before the switch,
  // has no gaps. The field names mean the same thing in every tool, and a tool
  // that does not carry them is simply untouched.
  const dated = checkDateFields(args);
  if (!dated.ok) return text(`Rejected: ${dated.error}`);
  args = dated.value;

  // ── A short code works anywhere a task id does ───────────────────────────
  //
  // Resolved once, above the switch, for the same reason the dates are: the
  // alternative is remembering it in each of the twenty handlers that take a
  // task, and the one that gets forgotten is the one she uses.
  //
  // `id` is only treated as a task reference for tools whose `id` IS a task;
  // update_area and delete_filter also take an `id` and it means something else.
  const TASK_ID_TOOLS = new Set([
    "get_task", "update_task", "complete_task", "delete_task", "reschedule_task",
    "set_task_checkpoint", "schedule_block",
  ]);
  const refLike = (v: unknown) =>
    typeof v === "string" &&
    (looksLikeTaskCode(v) || (v.length < 36 && looksLikeIdPrefix(v)));
  for (const field of ["task_id", "linked_id", "depends_on_id", "parent_task_id"])
    if (refLike(args[field])) {
      const resolved = await resolveTaskId(db, userId, args[field]);
      if (!resolved) return text(`No task ${args[field]}.`);
      args = { ...args, [field]: resolved };
    }
  if (TASK_ID_TOOLS.has(name) && refLike(args.id)) {
    const resolved = await resolveTaskId(db, userId, args.id);
    if (!resolved) return text(`No task ${args.id}.`);
    args = { ...args, id: resolved };
  }

  const finish = (id: string, done: boolean) =>
    call("POST", `/tasks/${id}/complete?done=${done ? 1 : 0}`);

  switch (name) {
    // ── list_tasks ──────────────────────────────────────────────────────────
    case "list_tasks": {
      const today = (await todayFor(db, userId));
      let sql: string;
      const binds: unknown[] = [userId];

      // Named views run the SAME query as the app (lib/viewSql). The connector
      // used to keep its own copies, and they drifted from what was on screen.
      const named = isTaskView(args.view) ? args.view : null;
      if (named) {
        const q = viewQuery(named, userId, today);
        sql = q.sql;
        binds.splice(0, binds.length, ...q.binds);
      } else {
        // Parked tasks are out of every list here as well. Asking for a
        // specific task by id still finds one (get_task), and view "parked" is
        // how you reach the pile on purpose.
        sql = "SELECT * FROM tasks WHERE user_id = ? AND parked_at IS NULL";
        if (args.project_id) {
          sql += " AND project_id = ?";
          binds.push(args.project_id);
        }
        if (args.area_id) {
          sql += " AND area_id = ? AND project_id IS NULL";
          binds.push(args.area_id);
        }
        if (args.status) {
          sql += " AND status = ?";
          binds.push(args.status);
        } else {
          sql += " AND status != 'done'";
        }
        if (args.search) {
          sql += " AND title LIKE ?";
          binds.push(`%${args.search}%`);
        }
        sql += " ORDER BY priority, position";
      }

      const { results } = await db.prepare(sql).bind(...binds).all();
      const tasks = decorate(
        await hydrateTasks(db, results as Record<string, unknown>[]),
        base
      );
      return json({ tasks, count: tasks.length });
    }

    // ── create_task ─────────────────────────────────────────────────────────
    case "create_task": {
      const r = await call("POST", "/tasks", forApp(args));
      if (!r.ok) return text(problem(r));
      const t = withRefs(r.data as Record<string, unknown>, base);
      return text(
        `Created task "${t.title}" (${[t.code, `id: ${t.id}`, `priority: P${t.priority}`].filter(Boolean).join(", ")})` +
          (t.url ? ` ${t.url}` : "")
      );
    }

    // ── create_tasks (batch) ──────────────────────────────────────────────────
    case "create_tasks": {
      const items = Array.isArray(args.tasks) ? (args.tasks as Record<string, unknown>[]) : [];
      if (!items.length) return text("No tasks provided.");
      const ready: Record<string, unknown>[] = [];
      for (const it of items) {
        if (!it || typeof it.title !== "string" || !it.title.trim()) continue;
        // Checked for the WHOLE batch before anything is written: one bad date
        // fails the call rather than filing half of it.
        const d = checkDateFields(it);
        if (!d.ok) return text(`Rejected "${it.title}": ${d.error}`);
        const parent = d.value.parent_task_id;
        if (parent != null) {
          d.value.parent_task_id = await resolveTaskId(db, userId, parent);
          if (!d.value.parent_task_id) return text(`No task ${parent}.`);
        }
        ready.push(d.value);
      }
      const ids: string[] = [];
      const failed: string[] = [];
      for (const it of ready) {
        const r = await call("POST", "/tasks", forApp(it));
        if (r.ok) ids.push(r.data.id);
        else failed.push(`"${it.title}": ${problem(r)}`);
      }
      return json({ created: ids.length, ids, ...(failed.length ? { failed } : {}) });
    }

    // ── get_task ──────────────────────────────────────────────────────────────
    case "get_task": {
      const row = await db.prepare(
        "SELECT * FROM tasks WHERE id = ? AND user_id = ?"
      ).bind(args.id, userId).first();
      if (!row) return text(`Task ${args.id} not found.`);
      const [task] = await hydrateTasks(db, [row as Record<string, unknown>]);
      return json({ task: withRefs(task as Record<string, unknown>, base) });
    }

    // ── update_task ─────────────────────────────────────────────────────────
    case "update_task": {
      const id = args.id as string;
      const before = await db
        .prepare(
          "SELECT status, due_date, due_time, planned_date, whenever FROM tasks WHERE id = ? AND user_id = ?"
        )
        .bind(id, userId)
        .first<Record<string, unknown>>();
      if (!before) return text(`Task ${id} not found.`);
      const { id: _id, ...body } = args;
      if (body.recurrence === "") body.recurrence = null;
      const r = await call("PATCH", `/tasks/${id}`, forApp(body));
      if (!r.ok) return text(problem(r));
      let note = "";
      // Finishing (or reopening) a task does more than change a word, so it also
      // goes the way the app's own circle does.
      // The app's PATCH now does the finishing itself (lib: setDone in routes/tasks),
      // so the note only has to read what it reports.
      if (body.status != null && (body.status === "done") !== (before.status === "done")) {
        note += freedNote(r.data?.unblocked) + underNote(r.data?.open_children, r.data?.open_steps);
      }
      if (args.snoozed_until && r.data.snoozed_until !== args.snoozed_until)
        note += ` Snoozed only until ${r.data.snoozed_until}, its deadline.`;
      // Said out loud, because losing a deadline is not something a tool should
      // do quietly just because a flag implied it.
      if (flagOn(args.whenever)) {
        const lost = WHENEVER_CLEARS.filter((f) => (f in args ? args[f] : before[f]) != null);
        if (lost.length) note += ` Cleared ${lost.join(", ")}: a "whenever" task carries no dates.`;
      } else if (!("whenever" in args) && flagOn(before.whenever) && !flagOn(r.data.whenever)) {
        note += ' Removed the "whenever" flag: giving it a date says it has one.';
      }
      return text(`Updated task ${id}.${note}`);
    }

    // ── complete_task ────────────────────────────────────────────────────────
    case "complete_task": {
      const id = args.id as string;
      const done = args.done !== false;
      const t = await db
        .prepare("SELECT recurrence FROM tasks WHERE id = ? AND user_id = ?")
        .bind(id, userId)
        .first<{ recurrence: string | null }>();
      if (!t) return text(`Task ${id} not found.`);
      const r = await finish(id, done);
      if (!r.ok) return text(problem(r));
      return text(
        `Task ${id} marked ${done ? "done" : "todo"}.` +
          (done && t.recurrence ? " It repeats: the next occurrence returns tomorrow morning." : "") +
          freedNote(r.data?.unblocked) +
          underNote(r.data?.open_children, r.data?.open_steps)
      );
    }

    // ── delete_task ──────────────────────────────────────────────────────────
    case "delete_task": {
      const id = args.id as string;
      const cur = await call("GET", `/tasks/${id}`);
      if (!cur.ok) return text(`Task ${id} not found.`);
      const r = await call("DELETE", `/tasks/${id}`);
      if (!r.ok) return text(problem(r));
      return json({
        deleted: cur.data.title,
        undo: "Pass `snapshot` to restore_task to bring it back.",
        snapshot: cur.data,
      });
    }

    // ── reschedule_task ──────────────────────────────────────────────────────
    case "reschedule_task": {
      const due = (args.due_date as string | null) ?? null;
      const r = await call("PATCH", `/tasks/${args.id}`, {
        due_date: due,
        due_time: due ? ((args.due_time as string | null) ?? null) : null,
      });
      if (!r.ok) return text(problem(r));
      return text(`Rescheduled task ${args.id} to ${due ?? "no date"}.`);
    }

    // ── set_task_checkpoint ──────────────────────────────────────────────────
    case "set_task_checkpoint": {
      const id = args.id as string;
      // The due date decides where checkpoints stop, so read it (and confirm
      // ownership) before computing.
      const t = await db
        .prepare("SELECT due_date FROM tasks WHERE id = ? AND user_id = ?")
        .bind(id, userId)
        .first<{ due_date: string | null }>();
      if (!t) return text(`Task ${id} not found.`);

      const days = typeof args.days === "number" ? args.days : 0;
      const body = startCheckpointBody((await todayFor(db, userId)), days, t.due_date);
      await db
        .prepare(
          "UPDATE tasks SET checkpoint_days = ?, checkpoint_next = ?, updated_at = ? WHERE id = ? AND user_id = ?"
        )
        .bind(body.checkpoint_days, body.checkpoint_next, now(), id, userId)
        .run();
      return text(
        body.checkpoint_days
          ? `Checkpoint set: every ${body.checkpoint_days} days, next ${body.checkpoint_next}.`
          : days > 0
          ? `No checkpoint set: the first pulse would fall on or after the due date (${t.due_date}), so there is nothing to pace.`
          : `Checkpoints turned off for task ${id}.`
      );
    }

    // ── schedule_block ───────────────────────────────────────────────────────
    case "schedule_block": {
      await db.prepare(
        "UPDATE tasks SET scheduled_start = ?, scheduled_end = ?, updated_at = ? WHERE id = ? AND user_id = ?"
      ).bind(args.scheduled_start, args.scheduled_end, now(), args.id, userId).run();
      await gcalSync(env, userId, args.id as string);
      return text(
        `Blocked task ${args.id} from ${args.scheduled_start} to ${args.scheduled_end}.` +
          (await calendarWarning(env, userId))
      );
    }

    // ── list_areas ───────────────────────────────────────────────────────────
    case "list_areas": {
      const { results } = await db.prepare(
        `SELECT * FROM areas WHERE user_id = ?
          ${args.include_archived ? "" : "AND archived_at IS NULL"} ORDER BY position`
      ).bind(userId).all();
      return json({ areas: results });
    }

    // ── list_projects ────────────────────────────────────────────────────────
    case "list_projects": {
      let sql = "SELECT * FROM projects WHERE user_id = ?";
      const binds: unknown[] = [userId];
      if (args.area_id) { sql += " AND area_id = ?"; binds.push(args.area_id); }
      if (args.status) { sql += " AND status = ?"; binds.push(args.status); }
      else { sql += " AND status = 'active'"; }
      sql += " ORDER BY position";
      const { results } = await db.prepare(sql).bind(...binds).all();
      return json({ projects: results });
    }

    // ── list_labels ──────────────────────────────────────────────────────────
    case "list_labels": {
      const { results } = await db.prepare(
        "SELECT * FROM labels WHERE user_id = ? ORDER BY name"
      ).bind(userId).all();
      return json({ labels: results });
    }

    // ── triage_backlog ───────────────────────────────────────────────────────
    case "triage_backlog": {
      const [backlogRes, areasRes, projectsRes] = await Promise.all([
        db.prepare(
          `SELECT * FROM tasks WHERE user_id = ? AND area_id IS NULL AND project_id IS NULL
           AND status != 'done' AND parked_at IS NULL AND whenever = 0 ORDER BY priority, created_at`
        ).bind(userId).all(),
        db.prepare(
          "SELECT id, name, color FROM areas WHERE user_id = ? AND archived_at IS NULL ORDER BY position"
        ).bind(userId).all(),
        db.prepare(
          "SELECT id, name, area_id FROM projects WHERE user_id = ? AND status = 'active' ORDER BY position"
        ).bind(userId).all(),
      ]);

      const tasks = await hydrateTasks(
        db,
        backlogRes.results as Record<string, unknown>[]
      );

      return json({
        backlog_count: tasks.length,
        backlog_tasks: tasks.map((t) => {
          const r = t as Record<string, unknown>;
          return {
            id: r.id,
            title: r.title,
            notes: r.notes,
            priority: r.priority,
            due_date: r.due_date,
            labels: (r.labels as { name: string }[] | undefined)?.map(
              (l) => l.name
            ),
          };
        }),
        available_areas: areasRes.results,
        available_projects: projectsRes.results,
        instructions:
          "Analyse each backlog task. For each one, decide the best area_id and/or project_id from the available lists, then call apply_triage with your assignments.",
      });
    }

    // ── apply_triage ─────────────────────────────────────────────────────────
    case "apply_triage": {
      const assignments = args.assignments as {
        task_id: string;
        area_id?: string;
        project_id?: string;
      }[];
      if (!assignments?.length) return text("No assignments provided.");

      const stmts = assignments.map((a) =>
        db.prepare(
          "UPDATE tasks SET area_id = ?, project_id = ?, updated_at = ? WHERE id = ? AND user_id = ?"
        ).bind(a.area_id ?? null, a.project_id ?? null, now(), a.task_id, userId)
      );
      await db.batch(stmts);
      return text(`Applied ${assignments.length} triage assignment(s).`);
    }

    // ── plan_my_day ──────────────────────────────────────────────────────────
    case "plan_my_day": {
      const date = (args.date as string | undefined) ?? (await todayFor(db, userId));
      const nextDay = new Date(date + "T00:00:00Z");
      nextDay.setDate(nextDay.getDate() + 1);
      const nextDayStr = nextDay.toISOString().slice(0, 10);

      const [todayRes, overdueRes, eventsRes] = await Promise.all([
        db.prepare(
          `SELECT * FROM tasks WHERE user_id = ? AND status != 'done' AND parked_at IS NULL
           AND (due_date = ? OR DATE(scheduled_start) = ?) ORDER BY priority, position`
        ).bind(userId, date, date).all(),
        db.prepare(
          `SELECT id, title, priority, due_date FROM tasks
           WHERE user_id = ? AND due_date < ? AND status != 'done' AND parked_at IS NULL ORDER BY due_date LIMIT 20`
        ).bind(userId, date).all(),
        db.prepare(
          `SELECT title, start, end, all_day, is_checkbox_owned FROM calendar_events_cache
           WHERE user_id = ? AND NOT all_day AND start >= ? AND start < ? ORDER BY start`
        ).bind(userId, date + "T00:00:00.000Z", nextDayStr + "T00:00:00.000Z").all(),
      ]);

      const tasks = await hydrateTasks(
        db,
        todayRes.results as Record<string, unknown>[]
      );

      return json({
        date,
        due_or_scheduled_today: tasks,
        overdue_tasks: overdueRes.results,
        calendar_events: eventsRes.results.map((e) => ({
          ...e,
          all_day: e.all_day === 1,
          is_checkbox_owned: e.is_checkbox_owned === 1,
        })),
        time_slots_hint:
          "Review the calendar events to find free blocks. Schedule the highest-priority tasks into those blocks using schedule_block.",
      });
    }

    // ── propose_day_plan ───────────────────────────────────────────────────────
    case "propose_day_plan": {
      const res = await generateDayPlan(env, userId);
      if (!res)
        return json({
          proposed: false,
          note: "Today's plan was already accepted or dismissed; not overwriting.",
        });
      return json({
        proposed: true,
        plan_id: res.id,
        date: res.plan.date,
        blocks: res.plan.blocks,
        unscheduled: res.plan.unscheduled,
        note: "Draft saved. The user can accept it in the app to write the time-blocks.",
      });
    }

    // ── sync_vault_tasks (pull) ────────────────────────────────────────────────
    case "sync_vault_tasks": {
      const items =
        (args.items as { path: string; line: number; text: string }[] | undefined) ?? [];
      const today = (await todayFor(db, userId));
      const applied: string[] = [];
      const conflicts: string[] = [];
      const unmatched: string[] = [];
      const seenTaskIds = new Set<string>();

      for (const item of items) {
        const parsed = parseVaultLine(item.text);
        if (!parsed) continue; // not a task checkbox line at all

        // Match by exact stored line text first (line numbers drift), then by
        // stored line number as the fallback for lines the vault edited.
        let t = await db
          .prepare(
            `SELECT id, title, status, due_date, vault_dirty, source_text FROM tasks
               WHERE user_id = ? AND source_path = ? AND source_text = ? LIMIT 1`
          )
          .bind(userId, item.path, item.text.trim())
          .first<{ id: string; title: string; status: string; due_date: string | null; vault_dirty: number; source_text: string | null }>();
        if (!t) {
          t = await db
            .prepare(
              `SELECT id, title, status, due_date, vault_dirty, source_text FROM tasks
                 WHERE user_id = ? AND source_path = ? AND source_line = ? LIMIT 1`
            )
            .bind(userId, item.path, item.line)
            .first<typeof t extends infer _ ? any : never>();
        }
        if (!t || seenTaskIds.has(t.id)) {
          if (!t) unmatched.push(`${item.path}:${item.line} ${item.text.trim().slice(0, 60)}`);
          continue;
        }
        seenTaskIds.add(t.id);

        const decision = pullDecision(item.text, t.source_text, !!t.vault_dirty);
        if (decision.kind === "apply_vault") {
          // Vault is the fresh side: its done-state, date and #now apply.
          const status = parsed.checked ? "done" : t.status === "done" ? "todo" : t.status;
          await db
            .prepare(
              `UPDATE tasks SET status = ?, completed_at = ?, due_date = ?,
                 planned_date = COALESCE(?, planned_date),
                 source_text = ?, source_line = ?, updated_at = ?
               WHERE id = ? AND user_id = ?`
            )
            .bind(
              status,
              parsed.checked ? now() : null,
              parsed.due_date,
              parsed.now ? today : null,
              item.text.trim(),
              item.line,
              now(),
              t.id,
              userId
            )
            .run();
          applied.push(`${t.title}: ${parsed.checked ? "done" : "open"}${parsed.due_date ? `, due ${parsed.due_date}` : ""}`);
        } else if (decision.kind === "conflict") {
          // Both sides changed. Vault wins on done-state, Checkbox wins on the
          // date; the stored line stays as the vault has it and the task stays
          // dirty, so the next writeback re-asserts Checkbox's date into the
          // note. Reported, never silent.
          const status = parsed.checked ? "done" : t.status === "done" ? "todo" : t.status;
          await db
            .prepare(
              `UPDATE tasks SET status = ?, completed_at = ?,
                 source_text = ?, source_line = ?, updated_at = ?
               WHERE id = ? AND user_id = ?`
            )
            .bind(status, parsed.checked ? now() : null, item.text.trim(), item.line, now(), t.id, userId)
            .run();
          conflicts.push(
            `${t.title}: both sides changed. Kept vault's done-state (${parsed.checked ? "done" : "open"}) and Checkbox's date (${t.due_date ?? "none"}); the note's date will be updated on writeback.`
          );
        } else if (decision.kind === "in_sync" ) {
          // Only the line number may have drifted; keep it fresh.
          await db
            .prepare("UPDATE tasks SET source_line = ? WHERE id = ? AND user_id = ?")
            .bind(item.line, t.id, userId)
            .run();
        }
        // writeback_pending: nothing to pull; list_vault_writebacks handles it.
      }

      const lines = [
        `Pull done: ${applied.length} applied, ${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"}, ${unmatched.length} unmatched.`,
        ...(applied.length ? ["", "Applied:", ...applied.map((s) => `- ${s}`)] : []),
        ...(conflicts.length ? ["", "CONFLICTS (tell the user):", ...conflicts.map((s) => `- ${s}`)] : []),
        ...(unmatched.length
          ? ["", "Unmatched lines (no linked task; scan_notes_for_tasks can file them):", ...unmatched.slice(0, 10).map((s) => `- ${s}`)]
          : []),
        "",
        "Now call list_vault_writebacks to see what Checkbox owes the vault.",
      ];
      return text(lines.join("\n"));
    }

    // ── list_vault_writebacks (push, step 1) ───────────────────────────────────
    case "list_vault_writebacks": {
      const { results } = await db
        .prepare(
          `SELECT id, title, status, due_date, source_path, source_line, source_text
             FROM tasks WHERE user_id = ? AND vault_dirty = 1 AND source_path IS NOT NULL
             ORDER BY source_path, source_line`
        )
        .bind(userId)
        .all<{
          id: string;
          title: string;
          status: string;
          due_date: string | null;
          source_path: string;
          source_line: number | null;
          source_text: string | null;
        }>();

      const items = (results ?? [])
        .map((t) => {
          const newText = t.source_text
            ? renderVaultLine(t.source_text, {
                checked: t.status === "done",
                due_date: t.due_date,
              })
            : null;
          return { t, newText };
        })
        .filter((x) => x.newText && x.newText !== x.t.source_text);

      if (items.length === 0) return text("Nothing to write back: the vault already agrees with Checkbox.");

      const lines = [
        `${items.length} line${items.length === 1 ? "" : "s"} to write back. Apply protocol: exact-match replace only, never delete or reorder lines, never touch other files, skip and report any line you cannot find, then call confirm_vault_writebacks with what you actually wrote. First-ever pass: show the user these edits and ask before writing.`,
        "",
        ...items.flatMap(({ t, newText }) => [
          `task ${t.id} · ${t.source_path}${t.source_line ? `:${t.source_line}` : ""}`,
          `  old: ${t.source_text}`,
          `  new: ${newText}`,
        ]),
      ];
      return text(lines.join("\n"));
    }

    // ── confirm_vault_writebacks (push, step 2) ────────────────────────────────
    case "confirm_vault_writebacks": {
      const items =
        (args.items as { id: string; new_text: string; new_line?: number }[] | undefined) ?? [];
      let confirmed = 0;
      for (const item of items) {
        const r = await db
          .prepare(
            `UPDATE tasks SET vault_dirty = 0, source_text = ?,
               source_line = COALESCE(?, source_line), updated_at = ?
             WHERE id = ? AND user_id = ? AND vault_dirty = 1`
          )
          .bind(item.new_text.trim(), item.new_line ?? null, now(), item.id, userId)
          .run();
        if (r.meta.changes > 0) confirmed++;
      }
      return text(`Confirmed ${confirmed} writeback${confirmed === 1 ? "" : "s"}. Vault and Checkbox agree again.`);
    }

    // ── scan_notes_for_tasks ───────────────────────────────────────────────────
    case "scan_notes_for_tasks": {
      const inputNotes =
        (args.notes as { path?: string; text: string }[] | undefined) ?? [];
      const commitments =
        (args.commitments as
          | { title: string; path?: string; line?: number; context?: string }[]
          | undefined) ?? [];

      const candidates: CandidateInput[] = [];
      for (const note of inputNotes) {
        for (const t of extractNoteTasks(note.text ?? "")) {
          candidates.push({
            title: t.title,
            source_path: note.path ?? null,
            source_line: t.line,
            kind: t.kind,
            context: t.context,
          });
        }
      }
      for (const cmt of commitments) {
        candidates.push({
          title: cmt.title,
          source_path: cmt.path ?? null,
          source_line: cmt.line ?? null,
          kind: "commitment",
          context: cmt.context ?? null,
        });
      }

      const added = await insertCandidates(db, userId, candidates);
      return json({
        scanned_notes: inputNotes.length,
        found: candidates.length,
        added,
        skipped_duplicates: candidates.length - added,
        note: "New candidates are pending in the app's Backlog → 'From your notes' inbox for the user to accept or reject.",
      });
    }

    // ── add_mail_candidates ────────────────────────────────────────────────────
    case "add_mail_candidates": {
      const items = Array.isArray(args.candidates)
        ? (args.candidates as MailCandidateInput[])
        : [];
      let created = 0;
      let updated = 0;
      let skipped = 0;
      for (const it of items) {
        if (!it || typeof it.thread_id !== "string" || typeof it.message_id !== "string") {
          skipped++;
          continue;
        }
        const r = await upsertMailCandidate(db, userId, { ...it, source: "planner" });
        if (r.created) created++;
        else updated++;
      }
      return json({
        received: items.length,
        created,
        updated,
        skipped_invalid: skipped,
        note: "Coverage recorded. Rows a human has dismissed or filed were left frozen. The user reviews these in the app's Mail coverage panel.",
      });
    }

    // ── daily_brief ──────────────────────────────────────────────────────────
    case "daily_brief": {
      const date = (args.date as string | undefined) ?? (await todayFor(db, userId));
      const nextDay = new Date(date + "T00:00:00Z");
      nextDay.setDate(nextDay.getDate() + 1);
      const nextDayStr = nextDay.toISOString().slice(0, 10);

      const [parkedRes, leftRes, dueRes, overdueRes, completedRes, eventsRes] = await Promise.all([
        db.prepare(PARKED_DUE_SQL).bind(userId, date).all(),
        db.prepare(LEFT_BEHIND_SQL).bind(userId).all(),
        db.prepare(
          `SELECT id, title, priority, status, due_time, scheduled_start, time_estimate_min
           FROM tasks WHERE user_id = ? AND parked_at IS NULL AND (due_date = ? OR DATE(scheduled_start) = ?)
           ORDER BY priority, position`
        ).bind(userId, date, date).all(),
        db.prepare(
          "SELECT COUNT(*) as cnt FROM tasks WHERE user_id = ? AND due_date < ? AND status != 'done' AND parked_at IS NULL"
        ).bind(userId, date).first<{ cnt: number }>(),
        db.prepare(
          "SELECT COUNT(*) as cnt FROM tasks WHERE user_id = ? AND DATE(completed_at) = ?"
        ).bind(userId, date).first<{ cnt: number }>(),
        db.prepare(
          `SELECT title, start, end FROM calendar_events_cache
           WHERE user_id = ? AND NOT all_day AND start >= ? AND start < ? ORDER BY start`
        ).bind(userId, date + "T00:00:00.000Z", nextDayStr + "T00:00:00.000Z").all(),
      ]);

      const dueTasks = dueRes.results as Record<string, unknown>[];
      const remaining = dueTasks.filter((t) => t.status !== "done").length;
      const doneToday = dueTasks.filter((t) => t.status === "done").length;

      return json({
        date,
        summary: {
          due_today: dueTasks.length,
          done_of_due: doneToday,
          remaining,
          overdue: overdueRes?.cnt ?? 0,
          completed_today: completedRes?.cnt ?? 0,
        },
        due_today: dueTasks,
        parked_to_review: decorate(parkedRes.results as Record<string, unknown>[], base),
        // Still open though the task they sit under is finished: ask about them.
        left_behind: decorate(leftRes.results as Record<string, unknown>[], base),
        meetings: eventsRes.results,
      });
    }

    // ── weekly_review ────────────────────────────────────────────────────────
    case "weekly_review": {
      const today = (await todayFor(db, userId));
      const weekAgo = new Date(today + "T00:00:00Z");
      weekAgo.setDate(weekAgo.getDate() - 7);
      const weekAgoStr = weekAgo.toISOString().slice(0, 10);
      const weekAhead = new Date(today + "T00:00:00Z");
      weekAhead.setDate(weekAhead.getDate() + 7);
      const weekAheadStr = weekAhead.toISOString().slice(0, 10);

      const [parkedRes, leftRes, noDateRes, completedRes, slippedRes, upcomingRes] = await Promise.all([
        db.prepare(PARKED_DUE_SQL).bind(userId, today).all(),
        db.prepare(LEFT_BEHIND_SQL).bind(userId).all(),
        db.prepare(NO_DATE_SQL).bind(userId, today).all(),
        db.prepare(
          `SELECT id, title, priority, completed_at FROM tasks
           WHERE user_id = ? AND status = 'done' AND completed_at >= ?
           ORDER BY completed_at DESC`
        ).bind(userId, weekAgoStr + "T00:00:00.000Z").all(),
        db.prepare(
          `SELECT id, title, priority, due_date FROM tasks
           WHERE user_id = ? AND due_date >= ? AND due_date < ? AND status != 'done' AND parked_at IS NULL
           ORDER BY due_date, priority`
        ).bind(userId, weekAgoStr, today).all(),
        db.prepare(
          `SELECT id, title, priority, due_date FROM tasks
           WHERE user_id = ? AND due_date >= ? AND due_date <= ? AND status != 'done' AND parked_at IS NULL
           ORDER BY due_date, priority`
        ).bind(userId, today, weekAheadStr).all(),
      ]);

      return json({
        period: { from: weekAgoStr, to: today },
        stats: {
          completed: completedRes.results.length,
          slipped: slippedRes.results.length,
          upcoming_next_7_days: upcomingRes.results.length,
        },
        completed_tasks: completedRes.results,
        slipped_tasks: slippedRes.results,
        upcoming_tasks: upcomingRes.results,
        // Parked tasks whose look-again day has come: keep parked, restart or delete.
        parked_to_review: decorate(parkedRes.results as Record<string, unknown>[], base),
        // Still open though the task they sit under is finished: ask about them.
        left_behind: decorate(leftRes.results as Record<string, unknown>[], base),
        // Filed and open with no date of any kind: only their area's page shows them.
        no_date: decorate(noDateRes.results as Record<string, unknown>[], base),
      });
    }

    // ── get_calendar ─────────────────────────────────────────────────────────
    case "get_calendar": {
      const date = (args.date as string | undefined) ?? (await todayFor(db, userId));
      const next = new Date(date + "T00:00:00Z");
      next.setDate(next.getDate() + 1);
      const nextStr = next.toISOString().slice(0, 10);

      const [timedRes, allDayRes] = await Promise.all([
        db.prepare(
          `SELECT gcal_event_id, title, start, end, is_checkbox_owned, task_id
           FROM calendar_events_cache
           WHERE user_id = ? AND NOT all_day AND start >= ? AND start < ?
           ORDER BY start`
        ).bind(userId, date + "T00:00:00.000Z", nextStr + "T00:00:00.000Z").all(),
        db.prepare(
          `SELECT gcal_event_id, title, start FROM calendar_events_cache
           WHERE user_id = ? AND all_day AND start = ?`
        ).bind(userId, date).all(),
      ]);

      return json({
        date,
        all_day_events: allDayRes.results,
        timed_events: timedRes.results.map((e) => ({
          ...e,
          is_checkbox_owned: e.is_checkbox_owned === 1,
        })),
      });
    }

    // ── create_area ───────────────────────────────────────────────────────────
    case "create_area": {
      const nm = String(args.name ?? "").trim();
      if (!nm) return text("name required.");
      const id = uuid();
      await db.prepare(
        "INSERT INTO areas (id, user_id, name, color, icon) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, userId, nm, args.color ?? null, args.icon ?? null).run();
      return text(`Created area "${nm}" (id: ${id}).`);
    }

    // ── update_area ───────────────────────────────────────────────────────────
    case "update_area": {
      const { id: _id, archived, ...body } = args;
      if (archived != null) body.archived_at = archived ? now() : null;
      const r = await call("PATCH", `/areas/${args.id}`, body);
      if (!r.ok) return text(problem(r));
      return text(r.data ? `Updated area ${args.id}.` : `Area ${args.id} not found.`);
    }

    // ── archive_area ──────────────────────────────────────────────────────────
    case "archive_area": {
      const res = await db.prepare(
        "UPDATE areas SET archived_at = ?, updated_at = ? WHERE id = ? AND user_id = ?"
      ).bind(now(), now(), args.id, userId).run();
      if (!res.meta.changes) return text(`Area ${args.id} not found.`);
      return text(`Archived area ${args.id}.`);
    }

    // ── create_project ────────────────────────────────────────────────────────
    case "create_project": {
      const nm = String(args.name ?? "").trim();
      if (!nm) return text("name required.");
      if (args.area_id) {
        const a = await db.prepare(
          "SELECT 1 FROM areas WHERE id = ? AND user_id = ?"
        ).bind(args.area_id, userId).first();
        if (!a) return text(`area_id ${args.area_id} not found.`);
      }
      const id = uuid();
      const cols = Array.isArray(args.board_columns) ? args.board_columns : ["To do", "Doing", "Done"];
      await db.prepare(
        `INSERT INTO projects (id, user_id, area_id, name, description, goal, due_date, board_columns)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id, userId, args.area_id ?? null, nm,
        args.description ?? null, args.goal ?? null, args.due_date ?? null,
        JSON.stringify(cols)
      ).run();
      return text(`Created project "${nm}" (id: ${id}).`);
    }

    // ── update_project ────────────────────────────────────────────────────────
    case "update_project": {
      if (args.area_id) {
        const a = await db.prepare(
          "SELECT 1 FROM areas WHERE id = ? AND user_id = ?"
        ).bind(args.area_id, userId).first();
        if (!a) return text(`area_id ${args.area_id} not found.`);
      }
      const patch: Record<string, unknown> = { ...args };
      if (Array.isArray(patch.board_columns)) patch.board_columns = JSON.stringify(patch.board_columns);
      const fields = [
        "name", "area_id", "description", "goal", "status",
        "start_date", "due_date", "board_columns", "starred",
      ].filter((f) => f in patch);
      if (!fields.length) return text("No fields to update.");
      const set = fields.map((f) => `${f} = ?`).join(", ");
      const res = await db.prepare(
        `UPDATE projects SET ${set}, updated_at = ? WHERE id = ? AND user_id = ?`
      ).bind(...fields.map((f) => patch[f]), now(), args.id, userId).run();
      if (!res.meta.changes) return text(`Project ${args.id} not found.`);
      // Tasks in a project carry its area_id too; re-home them on a move.
      if ("area_id" in patch) {
        await db.prepare(
          "UPDATE tasks SET area_id = ?, updated_at = ? WHERE project_id = ? AND user_id = ?"
        ).bind(patch.area_id ?? null, now(), args.id, userId).run();
      }
      return text(`Updated project ${args.id}.`);
    }

    // ── archive_project ───────────────────────────────────────────────────────
    case "archive_project": {
      const res = await db.prepare(
        "UPDATE projects SET status = 'archived', updated_at = ? WHERE id = ? AND user_id = ?"
      ).bind(now(), args.id, userId).run();
      if (!res.meta.changes) return text(`Project ${args.id} not found.`);
      return text(`Archived project ${args.id}.`);
    }

    // ── create_subtask ────────────────────────────────────────────────────────
    case "create_subtask": {
      const taskId = args.task_id as string;
      const title = String(args.title ?? "").trim();
      if (!title) return text("title required.");
      if (!(await ownsTask(db, userId, taskId))) return text(`Task ${taskId} not found.`);
      const pos = await db.prepare(
        "SELECT COALESCE(MAX(position) + 1, 0) AS p FROM subtasks WHERE task_id = ?"
      ).bind(taskId).first<{ p: number }>();
      const id = uuid();
      // due_date rides through the same gate as every other date the connector
      // takes: DATE_FIELDS covers it above the switch, so "null" and "" have
      // already become SQL NULL by the time we get here.
      await db.prepare(
        "INSERT INTO subtasks (id, task_id, title, position, due_date, priority) VALUES (?, ?, ?, ?, ?, ?)"
      )
        .bind(
          id,
          taskId,
          title,
          pos?.p ?? 0,
          (args.due_date as string | null) ?? null,
          typeof args.priority === "number" ? args.priority : null
        )
        .run();
      return text(
        `Added subtask "${title}" (id: ${id}) to task ${taskId}` +
          (args.due_date ? `, due ${args.due_date}` : "") +
          "."
      );
    }

    // ── update_subtask ────────────────────────────────────────────────────────
    case "update_subtask": {
      const step = await db
        .prepare(
          "SELECT s.task_id FROM subtasks s JOIN tasks t ON t.id = s.task_id WHERE s.id = ? AND t.user_id = ?"
        )
        .bind(args.id, userId)
        .first<{ task_id: string }>();
      if (!step) return text(`Subtask ${args.id} not found.`);
      const { id: _id, ...body } = args;
      if (!Object.keys(body).length) return text("No fields to update.");
      const r = await call("PATCH", `/tasks/${step.task_id}/subtasks/${args.id}`, body);
      return text(r.ok ? `Updated subtask ${args.id}.` : problem(r));
    }

    // ── delete_subtask ────────────────────────────────────────────────────────
    case "delete_subtask": {
      const res = await db.prepare(
        `DELETE FROM subtasks
         WHERE id = ? AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)`
      ).bind(args.id, userId).run();
      if (!res.meta.changes) return text(`Subtask ${args.id} not found.`);
      return text(`Deleted subtask ${args.id}.`);
    }

    // ── set_task_dependency ───────────────────────────────────────────────────
    case "set_task_dependency": {
      const taskId = args.task_id as string;
      const dep = args.depends_on_id as string;
      if (!dep || dep === taskId) return text("Invalid dependency (a task cannot depend on itself).");
      if (!(await ownsTask(db, userId, taskId)) || !(await ownsTask(db, userId, dep)))
        return text("Task not found.");
      const problem = await blockProblem(db, userId, taskId, dep);
      if (problem) return text(`Rejected: ${problem}`);
      await db.prepare(
        "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)"
      ).bind(taskId, dep).run();
      const [task, blocker] = await nameTasks(db, userId, [taskId, dep]);
      return text(`${task} is now blocked by ${blocker}.`);
    }

    // ── remove_task_dependency ────────────────────────────────────────────────
    case "remove_task_dependency": {
      const taskId = args.task_id as string;
      if (!(await ownsTask(db, userId, taskId))) return text(`Task ${taskId} not found.`);
      const res = await db.prepare(
        "DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_id = ?"
      ).bind(taskId, args.depends_on_id).run();
      const [task, blocker] = await nameTasks(db, userId, [taskId, String(args.depends_on_id)]);
      // Getting the two the wrong way round is easy, and used to read as success.
      return text(
        res.meta.changes
          ? `${task} is no longer blocked by ${blocker}.`
          : `Nothing removed: ${task} was not blocked by ${blocker}. Check which of the two waits on the other.`
      );
    }

    // ── link_tasks ────────────────────────────────────────────────────────────
    // Both rows in one batch, so the table never holds half a link.
    case "link_tasks": {
      const taskId = args.task_id as string;
      const other = args.linked_id as string;
      if (!other || other === taskId) return text("Invalid link (a task cannot link to itself).");
      if (!(await ownsTask(db, userId, taskId)) || !(await ownsTask(db, userId, other)))
        return text("Task not found.");
      const ins = db.prepare(
        "INSERT OR IGNORE INTO task_links (task_id, linked_id) VALUES (?, ?)"
      );
      await db.batch([ins.bind(taskId, other), ins.bind(other, taskId)]);
      return text(`Linked ${(await nameTasks(db, userId, [taskId, other])).join(" and ")} as related.`);
    }

    // ── unlink_tasks ──────────────────────────────────────────────────────────
    case "unlink_tasks": {
      const taskId = args.task_id as string;
      const other = args.linked_id as string;
      if (!(await ownsTask(db, userId, taskId))) return text(`Task ${taskId} not found.`);
      const del = db.prepare(
        "DELETE FROM task_links WHERE task_id = ? AND linked_id = ?"
      );
      const gone = await db.batch([del.bind(taskId, other), del.bind(other, taskId)]);
      const names = (await nameTasks(db, userId, [taskId, other])).join(" and ");
      return text(
        gone.some((g) => g.meta.changes)
          ? `${names} are no longer related.`
          : `Nothing removed: ${names} were not linked as related.`
      );
    }

    // ── Cadence trackers ─────────────────────────────────────────────────────

    // ── Saved filters ────────────────────────────────────────────────────────
    case "list_filters": {
      const { results } = await db
        .prepare(
          "SELECT id, name, query, position FROM saved_filters WHERE user_id = ? ORDER BY position, name"
        )
        .bind(userId)
        .all();
      return json({
        filters: (results as Record<string, unknown>[]).map((r) => ({
          id: r.id,
          name: r.name,
          query: safeQuery(r.query),
        })),
      });
    }

    case "run_filter": {
      const row = await findFilter(db, userId, args);
      if (!row) return text("Filter not found.");
      // Shares the app's executor rather than re-implementing the query
      // language (routes/filters runFilterQuery). Two copies of THIS would be
      // the worst place in the codebase to have them.
      const rows = await runFilterQuery(db, userId, safeQuery(row.query));
      const hydrated = decorate(await hydrateTasks(db, rows), base);
      return json({ filter: row.name, count: hydrated.length, tasks: hydrated });
    }

    case "save_filter": {
      const name = String(args.name ?? "").trim();
      if (!name) return text("name required.");
      const query = JSON.stringify(args.query ?? {});
      const id = args.id as string | undefined;
      if (id) {
        const res = await db
          .prepare(
            "UPDATE saved_filters SET name = ?, query = ? WHERE id = ? AND user_id = ?"
          )
          .bind(name, query, id, userId)
          .run();
        if (!res.meta.changes) return text(`Filter ${id} not found.`);
        return text(`Updated filter "${name}".`);
      }
      const newId = uuid();
      await db
        .prepare(
          `INSERT INTO saved_filters (id, user_id, name, query, position)
           VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position)+1,0) FROM saved_filters WHERE user_id = ?))`
        )
        .bind(newId, userId, name, query, userId)
        .run();
      return text(`Created filter "${name}" (id: ${newId}).`);
    }

    case "delete_filter": {
      const res = await db
        .prepare("DELETE FROM saved_filters WHERE id = ? AND user_id = ?")
        .bind(args.id, userId)
        .run();
      if (!res.meta.changes) return text(`Filter ${args.id} not found.`);
      return text(`Deleted filter ${args.id}.`);
    }

    // ── update_tracker ───────────────────────────────────────────────────────
    case "update_tracker": {
      const id = args.id as string;
      const sets: string[] = [];
      const binds: unknown[] = [];
      // `in args` and not truthiness: null is a real value on several of these
      // (clear the target, take it out of a section).
      for (const f of ["name", "target_days", "area_id", "section", "task_title"]) {
        if (f in args) {
          sets.push(`${f} = ?`);
          binds.push(args[f] ?? null);
        }
      }
      for (const f of ["auto_task", "archived"]) {
        if (f in args) {
          sets.push(`${f} = ?`);
          binds.push(flagOn(args[f]) ? 1 : 0);
        }
      }
      if (!sets.length) return text("No fields to update.");
      const res = await db
        .prepare(`UPDATE trackers SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`)
        .bind(...binds, id, userId)
        .run();
      if (!res.meta.changes) return text(`Tracker ${id} not found.`);
      return text(`Updated tracker ${id}.`);
    }

    case "set_focus": {
      const raw = Array.isArray(args.ids) ? (args.ids as unknown[]) : null;
      if (!raw || !raw.every((x) => typeof x === "string"))
        return text("ids must be an array of task ids or codes.");
      const ids: string[] = [];
      for (const ref of raw as string[]) {
        const resolved = await resolveTaskId(db, userId, ref);
        if (!resolved) return text(`No task ${ref}.`);
        ids.push(resolved);
      }
      const r = await setFocus(db, userId, ids, await todayFor(db, userId));
      if (!r.ok) return text(r.error);
      return text(ids.length ? `Focus set: ${ids.length} task(s), first is Now.` : "Focus cleared.");
    }

    case "list_trackers": {
      const binds: unknown[] = [userId];
      let sql = `
        SELECT t.id, t.name, t.kind, t.target_days, t.area_id,
               (SELECT MAX(e.occurred_at) FROM tracker_events e WHERE e.tracker_id = t.id) AS last_at
          FROM trackers t
         WHERE t.user_id = ? AND t.archived = 0`;
      if (args.area_id) {
        sql += " AND t.area_id = ?";
        binds.push(args.area_id);
      }
      const { results } = await db.prepare(sql).bind(...binds).all<{
        id: string;
        name: string;
        kind: string;
        target_days: number | null;
        area_id: string | null;
        last_at: string | null;
      }>();

      // days_since is computed here rather than in SQL so it is CALENDAR days in
      // the user's zone, matching what the app shows. julianday() on a UTC
      // timestamp would disagree with the UI by a day around midnight. The last
      // log is converted to the user's own day too (localDayOf), not read off the
      // UTC date.
      const tz = await userTz(db, userId);
      const today = todayIn(tz);
      const rows = (results ?? []).map((r) => {
        const days = r.last_at ? daysBetweenIso(localDayOf(r.last_at, tz), today) : null;
        return {
          ...r,
          days_since: days,
          // "Due" means at or past the cadence. A tracker with no target is never
          // due, however long it has been: that is what omitting a target means.
          due: r.target_days == null ? false : days == null || days >= r.target_days,
        };
      });

      const list = args.due_only ? rows.filter((r) => r.due) : rows;
      // Most neglected first, so the answer to "who should I call" is the top row.
      list.sort((a, b) => {
        const ra = a.target_days ? (a.days_since ?? Infinity) / a.target_days : -1;
        const rb = b.target_days ? (b.days_since ?? Infinity) / b.target_days : -1;
        return rb - ra;
      });
      return json({ trackers: list });
    }

    case "log_tracker": {
      const id = args.id as string;
      const owns = await db
        .prepare("SELECT name FROM trackers WHERE id = ? AND user_id = ?")
        .bind(id, userId)
        .first<{ name: string }>();
      if (!owns) return text(`Tracker ${id} not found.`);

      // A bare date is accepted for convenience ("I called her on the 14th") and
      // widened to midday, so a timezone shift cannot slide it to the wrong day.
      const raw = typeof args.occurred_at === "string" ? args.occurred_at : "";
      const occurredAt = !raw
        ? new Date().toISOString()
        : /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? `${raw}T12:00:00.000Z`
        : raw;

      await db
        .prepare(
          "INSERT INTO tracker_events (id, user_id, tracker_id, occurred_at, note) VALUES (?, ?, ?, ?, ?)"
        )
        .bind(uuid(), userId, id, occurredAt, (args.note as string) ?? null)
        .run();
      return text(`Logged "${owns.name}" at ${occurredAt.slice(0, 10)}.`);
    }

    case "create_tracker": {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return text("A name is required.");
      const target =
        typeof args.target_days === "number" && args.target_days > 0
          ? Math.round(args.target_days)
          : null;
      const id = uuid();
      // auto_task without a target would never fire, so it is only honoured
      // alongside one rather than being silently stored as a dead flag.
      const autoTask = args.auto_task === true && target != null ? 1 : 0;
      await db
        .prepare(
          `INSERT INTO trackers (id, user_id, name, kind, target_days, area_id, auto_task, task_title, position, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX(position) + 1 FROM trackers WHERE user_id = ?), 0), ?)`
        )
        .bind(
          id,
          userId,
          name,
          typeof args.kind === "string" && args.kind ? args.kind : "contact",
          target,
          (args.area_id as string) ?? null,
          autoTask,
          typeof args.task_title === "string" && args.task_title.trim()
            ? args.task_title.trim()
            : null,
          userId,
          now()
        )
        .run();
      if (typeof args.last_at === "string" && args.last_at) {
        await db
          .prepare(
            "INSERT INTO tracker_events (id, user_id, tracker_id, occurred_at) VALUES (?, ?, ?, ?)"
          )
          .bind(uuid(), userId, id, args.last_at)
          .run();
      }
      return text(
        `Tracking "${name}"${target ? ` every ${target} days` : " (no target)"}${
          autoTask ? ", making a task when it falls behind" : ""
        } (id: ${id}).`
      );
    }

    default: {
      const tool = CONNECTOR_TOOLS.find((t) => t.name === name);
      if (!tool) throw { code: -32601, message: `Unknown tool: ${name}` };
      const missing = (tool.inputSchema.required ?? []).find((k) => args[k] == null);
      if (missing) return text(`${missing} is required.`);
      const result = await tool.run(args, {
        call,
        resolveTask: (ref) => resolveTaskId(db, userId, ref),
      });
      return typeof result === "string" ? text(result) : json(result);
    }
  }
}

// ── Route: POST /mcp ──────────────────────────────────────────────────────────

// Everything tools/list publishes: a connector tool goes out without its handler.
export const ALL_TOOLS = [...TOOLS, ...CONNECTOR_TOOLS.map(({ run: _run, ...t }) => t)];

mcp.post("/", async (c) => {
  const auth = authHeaderFor(c.req.header("Authorization"), c.req.query("token"));
  const userId = await mcpUser(c.env, auth);
  if (!userId) {
    return c.json(err(null, -32000, "Unauthorized"), 401);
  }

  let body: { jsonrpc: string; id: unknown; method: string; params?: Record<string, unknown> };
  try {
    body = await c.req.json();
  } catch {
    return c.json(err(null, -32700, "Parse error"), 400);
  }

  const { id, method, params = {} } = body;

  // ── initialize ────────────────────────────────────────────────────────────
  if (method === "initialize") {
    return c.json(
      ok(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "checkbox", version: "3.3.0" },
        // Server-level instructions: the client reads these once and they shape
        // every reply it writes about her tasks.
        //
        // This exists because of a specific complaint: agents discussing her
        // tasks quoted the uuid, since in the JSON the uuid was the only unique
        // thing to quote, and a conversation full of them is one she cannot
        // follow up on. Every task now carries a `code` and a `url`, and this is
        // what tells a client to USE them.
        instructions: HOW_TO_TALK_ABOUT_TASKS,
      })
    );
  }

  // ── tools/list ────────────────────────────────────────────────────────────
  if (method === "tools/list") {
    return c.json(ok(id, { tools: ALL_TOOLS }));
  }

  // ── tools/call ────────────────────────────────────────────────────────────
  if (method === "tools/call") {
    const toolName = params.name as string;
    const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      // Hono's executionCtx getter throws when there is none (tests).
      let exec: ExecutionContext | undefined;
      try {
        exec = c.executionCtx as ExecutionContext;
      } catch {
        exec = undefined;
      }
      const result = await handleTool(
        toolName,
        toolArgs,
        c.env,
        userId,
        makeAppCall(c.env, auth, exec)
      );
      return c.json(ok(id, result));
    } catch (e) {
      const msg =
        (e as { message?: string }).message ??
        (e instanceof Error ? e.message : "Internal error");
      return c.json(ok(id, { content: [{ type: "text", text: `Error: ${msg}` }], isError: true }));
    }
  }

  // ── notifications/initialized (no response expected) ─────────────────────
  if (method.startsWith("notifications/")) {
    return c.body(null, 204);
  }

  return c.json(err(id, -32601, `Method not found: ${method}`), 404);
});

// ── Route: GET /mcp (capability discovery) ───────────────────────────────────

mcp.get("/", (c) => {
  return c.json({
    name: "checkbox",
    version: "3.3.0",
    description: "Checkbox task manager MCP server",
    tools_count: ALL_TOOLS.length,
    auth:
      c.env.DEV_AUTH_BYPASS === "1" && !c.env.MCP_AUTH_TOKEN ? "none (dev mode)" : "bearer",
  });
});
