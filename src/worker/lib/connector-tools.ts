// Connector tools that run the app's OWN routes.
//
// The connector used to write its own SQL for everything, and each copy drifted
// from the app sooner or later: completing a repeating task over the connector
// followed rules the app had dropped in July. A tool here only says which route
// to call, so the two cannot disagree.
//
// test/connector-routes.test.ts walks every route in INTERNAL and fails when one
// has neither a tool nor a stated reason not to.

import { Hono } from "hono";
import type { Bindings } from "../db";
import { prefs } from "../routes/prefs";
import { areas } from "../routes/areas";
import { projects } from "../routes/projects";
import { tasks } from "../routes/tasks";
import { labels } from "../routes/labels";
import { views } from "../routes/views";
import { calendar } from "../routes/calendar";
import { triage } from "../routes/triage";
import { filters } from "../routes/filters";
import { stats } from "../routes/stats";
import { review } from "../routes/review";
import { templates } from "../routes/templates";
import { attachments } from "../routes/attachments";
import { plans } from "../routes/plans";
import { notes } from "../routes/notes";
import { mail } from "../routes/mail";
import { pins } from "../routes/pins";
import { trackers } from "../routes/trackers";
import { focus } from "../routes/focus";

// The app's routes, mounted as in index.ts. Absent on purpose: auth, push,
// gmail sign-in and the full export, which are browser actions.
export const INTERNAL = new Hono<{ Bindings: Bindings }>();
INTERNAL.route("/api/prefs", prefs);
INTERNAL.route("/api/areas", areas);
INTERNAL.route("/api/projects", projects);
INTERNAL.route("/api/tasks", tasks);
INTERNAL.route("/api/labels", labels);
INTERNAL.route("/api/views", views);
INTERNAL.route("/api/calendar", calendar);
INTERNAL.route("/api/triage", triage);
INTERNAL.route("/api/saved-filters", filters);
INTERNAL.route("/api/stats", stats);
INTERNAL.route("/api/review", review);
INTERNAL.route("/api/templates", templates);
INTERNAL.route("/api/attachments", attachments);
INTERNAL.route("/api/plans", plans);
INTERNAL.route("/api/notes", notes);
INTERNAL.route("/api/mail", mail);
INTERNAL.route("/api/pins", pins);
INTERNAL.route("/api/trackers", trackers);
INTERNAL.route("/api/focus", focus);

type Json = any; // route responses, each with its own shape
export type AppResult = { ok: boolean; status: number; data: Json };
export type AppCall = (method: string, path: string, body?: unknown) => Promise<AppResult>;

// Call a route as the user the connector token belongs to. The token itself is
// passed on, so the route authenticates exactly as it would for the app.
export function makeAppCall(
  env: Bindings,
  authHeader: string | undefined,
  execCtx: ExecutionContext | undefined
): AppCall {
  return async (method, path, body) => {
    // Routes push to Google in the background. With no execution context (tests)
    // that work is awaited here instead.
    const pending: Promise<unknown>[] = [];
    const ctx =
      execCtx ??
      ({
        waitUntil: (p: Promise<unknown>) => void pending.push(p),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext);
    const res = await INTERNAL.request(
      `/api${path}`,
      {
        method,
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
      ctx
    );
    await Promise.allSettled(pending);
    const raw = await res.text();
    let data: Json = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = { error: raw.slice(0, 300) };
    }
    return { ok: res.ok, status: res.status, data };
  };
}

export const problem = (r: AppResult) =>
  `Failed: ${r.data?.error ?? `the app answered ${r.status}`}.`;

// ── Tools ────────────────────────────────────────────────────────────────────

type Args = Record<string, any>;
type Ctx = {
  call: AppCall;
  // Turns a code (CB-142) into an id, or null.
  resolveTask: (ref: unknown) => Promise<string | null>;
};
export type ConnectorTool = {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  run: (a: Args, ctx: Ctx) => Promise<unknown>;
};

const str = { type: "string" };
const nstr = { type: ["string", "null"] };
const enc = encodeURIComponent;
const pick = (a: Args, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => k in a).map((k) => [k, a[k]]));

// The value a tool returns: the route's data, or a sentence saying what failed.
const out = (r: AppResult) => (r.ok ? (r.data ?? { ok: true }) : problem(r));
const need = (a: Args, key: string) =>
  a[key] == null || a[key] === "" ? `${key} is required for action "${a.action}".` : null;

const action = (values: string[], description?: string) => ({
  type: "string",
  enum: values,
  ...(description ? { description } : {}),
});

export const CONNECTOR_TOOLS: ConnectorTool[] = [
  {
    name: "search_tasks",
    description:
      "Find tasks by words in the title OR notes, parked ones included, or by code or id, done ones included. Use this rather than list_tasks `search`, which reads titles only.",
    inputSchema: { type: "object", properties: { query: str }, required: ["query"] },
    run: async (a, { call }) => {
      const r = await call("GET", `/tasks/search?q=${enc(String(a.query ?? ""))}`);
      return r.ok ? { tasks: r.data, count: r.data.length } : problem(r);
    },
  },
  {
    name: "restore_task",
    description:
      "Undo a delete_task. Pass the `snapshot` that delete_task returned; steps, labels, blockers and links come back with it.",
    inputSchema: {
      type: "object",
      properties: { snapshot: { type: "object", description: "Exactly what delete_task returned." } },
      required: ["snapshot"],
    },
    run: async (a, { call }) => out(await call("POST", "/tasks/restore", a.snapshot)),
  },
  {
    name: "skip_occurrence",
    description: "Skip one occurrence of a repeating task: the date moves on and nothing is marked done.",
    inputSchema: { type: "object", properties: { task_id: str }, required: ["task_id"] },
    run: async (a, { call }) => out(await call("POST", `/tasks/${enc(a.task_id)}/skip-occurrence`)),
  },
  {
    name: "track_time",
    description: "Start or stop a task's timer, or set its total time spent in minutes.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str,
        action: action(["start", "stop", "set"]),
        minutes: { type: "number", description: "For `set`: the new total." },
      },
      required: ["task_id", "action"],
    },
    run: async (a, { call }) => {
      const base = `/tasks/${enc(a.task_id)}`;
      if (a.action === "set")
        return need(a, "minutes") ?? out(await call("POST", `${base}/time-spent`, { minutes: a.minutes }));
      const r = await call("POST", `${base}/timer/${a.action === "stop" ? "stop" : "start"}`);
      return r.ok
        ? { timer_started_at: r.data.timer_started_at, time_spent_min: r.data.time_spent_min }
        : problem(r);
    },
  },
  {
    name: "complete_all_subtasks",
    description: "Tick every open step of a task at once. The task itself stays open.",
    inputSchema: { type: "object", properties: { task_id: str }, required: ["task_id"] },
    run: async (a, { call }) => out(await call("POST", `/tasks/${enc(a.task_id)}/subtasks/complete-all`)),
  },
  {
    name: "make_step_a_subtask",
    description:
      "Turn a checklist step into a subtask: a full task under the same parent, with its own code, keeping the step's title, date and priority. A step on a subtask becomes a sibling, since subtasks hold none of their own. Use when a step has grown into real work.",
    inputSchema: {
      type: "object",
      properties: { task_id: str, subtask_id: str },
      required: ["task_id", "subtask_id"],
    },
    run: async (a, { call }) =>
      out(await call("POST", `/tasks/${enc(a.task_id)}/subtasks/${enc(a.subtask_id)}/promote`)),
  },
  {
    name: "reorder",
    description:
      "Set the manual order of tasks, projects, saved filters, areas, cadence trackers or cards. Pass the ids in the order wanted.",
    inputSchema: {
      type: "object",
      properties: {
        what: { type: "string", enum: ["tasks", "projects", "filters", "areas", "trackers", "cards"] },
        ids: { type: "array", items: str, description: "Task codes are accepted for tasks." },
      },
      required: ["what", "ids"],
    },
    run: async (a, { call, resolveTask }) => {
      let ids: string[] = Array.isArray(a.ids) ? a.ids.map(String) : [];
      if (!ids.length) return "ids is required.";
      if (a.what === "tasks") {
        const found = await Promise.all(ids.map((x) => resolveTask(x)));
        const bad = found.findIndex((x) => !x);
        if (bad >= 0) return `No task ${ids[bad]}.`;
        ids = found as string[];
      }
      const rows = ids.map((id, position) => ({ id, position }));
      const bulk: Record<string, string> = {
        tasks: "/tasks/reorder",
        projects: "/projects/reorder",
        filters: "/saved-filters/reorder",
      };
      if (bulk[a.what]) return out(await call("POST", bulk[a.what], rows));
      const one: Record<string, string> = { areas: "/areas", trackers: "/trackers", cards: "/pins" };
      if (!one[a.what]) return `Cannot reorder ${a.what}.`;
      for (const r of rows) {
        const res = await call("PATCH", `${one[a.what]}/${enc(r.id)}`, { position: r.position });
        if (!res.ok) return problem(res);
      }
      return { ok: true };
    },
  },
  {
    name: "manage_label",
    description:
      "Create, rename, recolour or delete a label. Deleting removes it from every task. Labels on one task are set with update_task label_names.",
    inputSchema: {
      type: "object",
      properties: {
        action: action(["create", "update", "delete"]),
        id: { type: "string", description: "From list_labels. For update and delete." },
        name: str,
        color: nstr,
      },
      required: ["action"],
    },
    run: async (a, { call }) => {
      if (a.action === "create") return need(a, "name") ?? out(await call("POST", "/labels", pick(a, ["name", "color"])));
      const miss = need(a, "id");
      if (miss) return miss;
      return out(
        a.action === "delete"
          ? await call("DELETE", `/labels/${enc(a.id)}`)
          : await call("PATCH", `/labels/${enc(a.id)}`, pick(a, ["name", "color"]))
      );
    },
  },
  {
    name: "delete_project",
    description:
      "Delete a project for good. Its tasks stay, with no project. archive_project is the reversible choice, so confirm with the user first.",
    inputSchema: { type: "object", properties: { id: str }, required: ["id"] },
    run: async (a, { call }) => out(await call("DELETE", `/projects/${enc(a.id)}`)),
  },
  {
    name: "delete_area",
    description:
      "Delete an area for good. Its tasks and projects stay, with no area. archive_area is the reversible choice, so confirm with the user first.",
    inputSchema: { type: "object", properties: { id: str }, required: ["id"] },
    run: async (a, { call }) => out(await call("DELETE", `/areas/${enc(a.id)}`)),
  },
  {
    name: "tracker_history",
    description:
      "List a cadence tracker's past entries, remove one wrong entry, or delete the tracker with its whole history (update_tracker archived:true keeps the history).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Tracker id, from list_trackers." },
        action: action(["list", "delete_entry", "delete_tracker"]),
        entry_id: { type: "string", description: "For delete_entry." },
      },
      required: ["id", "action"],
    },
    run: async (a, { call }) => {
      const base = `/trackers/${enc(a.id)}`;
      if (a.action === "delete_tracker") return out(await call("DELETE", base));
      if (a.action === "delete_entry")
        return need(a, "entry_id") ?? out(await call("DELETE", `${base}/log/${enc(a.entry_id)}`));
      return out(await call("GET", `${base}/events`));
    },
  },
  {
    name: "attachments",
    description:
      "List a task's attachments, attach a web link, or delete an attachment. Files can only be uploaded in the app.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str,
        action: action(["list", "add_link", "delete"]),
        url: { type: "string", description: "For add_link." },
        name: { type: "string", description: "For add_link: what to call it." },
        attachment_id: { type: "string", description: "For delete." },
      },
      required: ["task_id", "action"],
    },
    run: async (a, { call }) => {
      const base = `/attachments/${enc(a.task_id)}`;
      if (a.action === "add_link")
        return need(a, "url") ?? out(await call("POST", `${base}/link`, { url: a.url, filename: a.name }));
      if (a.action === "delete")
        return need(a, "attachment_id") ?? out(await call("DELETE", `${base}/${enc(a.attachment_id)}`));
      return out(await call("GET", base));
    },
  },
  {
    name: "cards",
    description:
      "The user's Lists (shown as Lists in the app, stored as cards): things to keep that are not tasks and never appear in Today or any count, such as wants, ideas, a packing list or a shopping list. RULE: something with no date and no commitment (a wish, an idea, a thing to buy one day) goes on a list as a line, never into a task. A list has optional text on top (markdown, `body`) and lines below. Each line can carry a note, a price, a link and a group. `mode`: plain (no ticks, for wants and ideas), clear (a ticked line folds away) or keep (ticks stay, progress shows). `got_label` puts a button such as \"Got it\" on each line that sets it aside without deleting it (set_line got). line_to_task turns a line into a task and takes it off the list. text_to_lines turns each row of the text into a line.",
    inputSchema: {
      type: "object",
      properties: {
        action: action([
          "list",
          "create",
          "update",
          "add_line",
          "set_line",
          "remove_line",
          "line_to_task",
          "text_to_lines",
          "archive",
          "restore",
          "delete",
        ]),
        id: { type: "string", description: "List id. For everything but list and create." },
        title: str,
        body: { type: "string", description: "The text on top of the list (markdown)." },
        lines: { type: "array", items: str, description: "For create, and for add_line when adding several." },
        line: { type: "string", description: "For add_line, or the new text in set_line." },
        line_id: { type: "string", description: "For set_line, remove_line and line_to_task." },
        note: nstr,
        price: nstr,
        link: nstr,
        group: { type: ["string", "null"], description: "Lines with the same group show together under it." },
        done: { type: "boolean", description: "For set_line: ticked." },
        got: { type: "boolean", description: "For set_line: set aside with the list's got_label button." },
        mode: { type: "string", enum: ["plain", "clear", "keep"] },
        got_label: nstr,
        area_id: { type: "string", description: "For line_to_task: file the new task in this area." },
        project_id: { type: "string", description: "For line_to_task: file the new task in this project." },
        color: nstr,
        scope: { type: "string", description: "Page it shows on: today, view:<name>, area:<id> or project:<id>." },
        placement: {
          type: "string",
          enum: ["unpinned", "top", "side"],
          description: "unpinned keeps it on the Lists page only.",
        },
        kind: { type: "string", enum: ["note", "list"], description: "Legacy; text and lines both work on either." },
      },
      required: ["action"],
    },
    run: async (a, { call }) => {
      if (a.action === "list") return out(await call("GET", "/pins"));
      const look = pick(a, ["kind", "title", "body", "color", "scope", "placement", "mode", "got_label"]);
      const lineFields = pick(a, ["note", "price", "link", "group"]);
      if (a.action === "create") {
        const made = await call("POST", "/pins", {
          placement: "unpinned",
          ...look,
          kind: a.kind ?? (a.lines || !a.body ? "list" : "note"),
        });
        if (!made.ok || !a.lines?.length) return out(made);
        const filled = await call("POST", `/pins/${enc(made.data.id)}/items`, { lines: a.lines, at: "end" });
        return filled.ok ? filled.data.card : problem(filled);
      }
      const miss = need(a, "id");
      if (miss) return miss;
      const path = `/pins/${enc(a.id)}`;
      if (a.action === "update") return out(await call("PATCH", path, look));
      if (a.action === "archive" || a.action === "restore")
        return out(await call("PATCH", path, { archived_at: a.action === "archive" }));
      if (a.action === "delete") return out(await call("DELETE", path));
      if (a.action === "text_to_lines") return out(await call("POST", `${path}/text-to-lines`));
      if (a.action === "add_line") {
        const texts = [...(a.lines ?? []), ...(a.line ? [a.line] : [])];
        if (!texts.length) return "line or lines is required.";
        return out(await call("POST", `${path}/items`, { lines: texts, at: "end", ...lineFields }));
      }
      const noLine = need(a, "line_id");
      if (noLine) return noLine;
      const linePath = `${path}/items/${enc(a.line_id)}`;
      if (a.action === "remove_line") return out(await call("DELETE", linePath));
      if (a.action === "line_to_task") {
        const r = await call("POST", `${linePath}/task`, pick(a, ["area_id", "project_id"]));
        if (!r.ok) return problem(r);
        const t = r.data.task;
        return { ...r.data, code: t?.seq != null ? `CB-${t.seq}` : undefined };
      }
      return out(
        await call("PATCH", linePath, {
          ...lineFields,
          ...(a.line != null ? { text: a.line } : {}),
          ...pick(a, ["done", "got"]),
        })
      );
    },
  },
  {
    name: "task_templates",
    description:
      "Reusable sets of tasks. `apply` creates the whole set at once, each task dated offset_days after `anchor`.",
    inputSchema: {
      type: "object",
      properties: {
        action: action(["list", "create", "update", "apply", "delete"]),
        id: str,
        name: str,
        items: {
          type: "array",
          description: "The full list: update replaces it.",
          items: {
            type: "object",
            properties: {
              title: str,
              notes: nstr,
              priority: { type: "number", enum: [1, 2, 3, 4] },
              offset_days: { type: ["number", "null"], description: "Days after the anchor, or null for no date." },
            },
            required: ["title"],
          },
        },
        anchor: { type: "string", description: "For apply: YYYY-MM-DD. Defaults to today." },
        area_id: str,
        project_id: str,
      },
      required: ["action"],
    },
    run: async (a, { call }) => {
      if (a.action === "list") return out(await call("GET", "/templates"));
      if (a.action === "create")
        return need(a, "name") ?? out(await call("POST", "/templates", pick(a, ["name", "items"])));
      const miss = need(a, "id");
      if (miss) return miss;
      const path = `/templates/${enc(a.id)}`;
      if (a.action === "delete") return out(await call("DELETE", path));
      if (a.action === "apply")
        return out(await call("POST", `${path}/apply`, pick(a, ["anchor", "area_id", "project_id"])));
      return out(await call("PATCH", path, pick(a, ["name", "items"])));
    },
  },
  {
    name: "day_plan",
    description:
      "The app's drafted plan for today. `generate` drafts it again, `accept` puts its blocks on the calendar, `dismiss` drops it.",
    inputSchema: {
      type: "object",
      properties: { action: action(["get", "generate", "accept", "dismiss"]), id: str },
      required: ["action"],
    },
    run: async (a, { call }) => {
      if (a.action === "get") return out(await call("GET", "/plans/today"));
      if (a.action === "generate") return out(await call("POST", "/plans/generate"));
      return need(a, "id") ?? out(await call("POST", `/plans/${enc(a.id)}/${a.action === "accept" ? "accept" : "dismiss"}`));
    },
  },
  {
    name: "review_suggestions",
    description:
      "Suggestions waiting for a yes or no: tasks found in notes, email threads not filed yet, and where to file backlog tasks. Accepting a note or email creates the task.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["notes", "mail", "filing"] },
        action: action(["list", "accept", "reject", "reject_all", "generate"], "reject_all is for notes; generate is for filing."),
        id: { type: "string", description: "For accept and reject." },
        area_id: { type: "string", description: "filing accept: file it here instead." },
        project_id: { type: "string", description: "filing accept: file it here instead." },
        days: { type: "number", description: "mail list: how many days back (default 7)." },
      },
      required: ["source", "action"],
    },
    run: async (a, { call }) => {
      const base = { notes: "/notes/candidates", mail: "/mail/candidates", filing: "/triage" }[a.source as string];
      if (!base) return "source must be notes, mail or filing.";
      if (a.action === "list") return out(await call("GET", a.source === "mail" ? `${base}?days=${Number(a.days) || 7}` : base));
      if (a.action === "generate")
        return a.source === "filing" ? out(await call("POST", "/triage/generate")) : "generate is only for filing.";
      if (a.action === "reject_all")
        return a.source === "notes" ? out(await call("POST", "/notes/candidates/reject-all")) : "reject_all is only for notes.";
      const miss = need(a, "id");
      if (miss) return miss;
      const no = a.source === "mail" ? "dismiss" : "reject";
      return out(
        await call("POST", `${base}/${enc(a.id)}/${a.action === "accept" ? "accept" : no}`, pick(a, ["area_id", "project_id"]))
      );
    },
  },
  {
    name: "calendar_settings",
    description:
      "Google Calendar in the app: connection status, which calendars are shown, show or hide one, or sync now. Connecting and disconnecting the account is done in the app.",
    inputSchema: {
      type: "object",
      properties: {
        action: action(["status", "list_calendars", "show_calendar", "hide_calendar", "sync_now"]),
        calendar_id: str,
      },
      required: ["action"],
    },
    run: async (a, { call }) => {
      if (a.action === "status") return out(await call("GET", "/calendar/status"));
      if (a.action === "list_calendars") return out(await call("GET", "/calendar/feeds"));
      if (a.action === "sync_now") return out(await call("POST", "/calendar/sync"));
      return (
        need(a, "calendar_id") ??
        out(await call("PATCH", `/calendar/feeds/${enc(a.calendar_id)}`, { enabled: a.action === "show_calendar" }))
      );
    },
  },
  {
    name: "app_settings",
    description:
      "Read or change the app's own settings: hidden views, sidebar order, default view modes, dashboard widgets, calendar sync switches, and the timezone that decides what 'today' is. Call get first; set changes only the keys passed.",
    inputSchema: {
      type: "object",
      properties: {
        action: action(["get", "set"]),
        settings: { type: "object", description: "For set: the keys to change, in the shape get returns." },
        timezone: { type: "string", description: "For set: an IANA zone such as Europe/London." },
      },
      required: ["action"],
    },
    run: async (a, { call }) => {
      // The route replaces the whole record, so a change is merged into what is
      // there rather than sent on its own.
      const cur = await call("GET", "/prefs");
      if (!cur.ok) return problem(cur);
      if (a.action === "set") {
        if (a.timezone) {
          const tz = await call("PUT", "/prefs/timezone", { timezone: a.timezone });
          if (!tz.ok) return problem(tz);
        }
        if (a.settings && typeof a.settings === "object") {
          const r = await call("PUT", "/prefs", { ...cur.data, ...a.settings });
          if (!r.ok) return problem(r);
          cur.data = r.data;
        }
      }
      const tz = await call("GET", "/prefs/timezone");
      return { settings: cur.data, timezone: tz.data?.timezone };
    },
  },
  {
    name: "statistics",
    description: "How many tasks were completed per day, and the current streak.",
    inputSchema: { type: "object", properties: {} },
    run: async (_a, { call }) => out(await call("GET", "/stats")),
  },
];
