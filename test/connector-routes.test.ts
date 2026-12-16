// Claude can do everything the app can.
//
// Walks EVERY route the app mounts. Each one must be reached by a connector tool
// (proved below by running the tool and recording what it calls), or named as
// covered by one of the connector's own tools, or carry a reason it belongs to
// the browser. Adding a route without deciding fails this test.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTOR_TOOLS, INTERNAL, type AppCall } from "../src/worker/lib/connector-tools";
import { ALL_TOOLS } from "../src/worker/routes/mcp";
import { TASK_VIEWS } from "../src/worker/lib/viewSql";

// One call per route a connector tool is meant to reach.
const CALLS: [string, Record<string, unknown>][] = [
  ["search_tasks", { query: "x" }],
  ["restore_task", { snapshot: { id: "t" } }],
  ["skip_occurrence", { task_id: "t" }],
  ["track_time", { task_id: "t", action: "start" }],
  ["track_time", { task_id: "t", action: "stop" }],
  ["track_time", { task_id: "t", action: "set", minutes: 5 }],
  ["complete_all_subtasks", { task_id: "t" }],
  ["make_step_a_subtask", { task_id: "t", subtask_id: "s" }],
  ["reorder", { what: "tasks", ids: ["t"] }],
  ["reorder", { what: "projects", ids: ["p"] }],
  ["reorder", { what: "filters", ids: ["f"] }],
  ["manage_label", { action: "create", name: "n" }],
  ["manage_label", { action: "update", id: "l", name: "n" }],
  ["manage_label", { action: "delete", id: "l" }],
  ["delete_project", { id: "p" }],
  ["delete_area", { id: "a" }],
  ["tracker_history", { id: "k", action: "list" }],
  ["tracker_history", { id: "k", action: "delete_entry", entry_id: "e" }],
  ["tracker_history", { id: "k", action: "delete_tracker" }],
  ["attachments", { task_id: "t", action: "list" }],
  ["attachments", { task_id: "t", action: "add_link", url: "https://example.com" }],
  ["attachments", { task_id: "t", action: "delete", attachment_id: "x" }],
  ["cards", { action: "list" }],
  ["cards", { action: "create", title: "c" }],
  ["cards", { action: "update", id: "c", title: "d" }],
  ["cards", { action: "delete", id: "c" }],
  ["cards", { action: "add_line", id: "c", line: "x" }],
  ["cards", { action: "set_line", id: "c", line_id: "l", done: true }],
  ["cards", { action: "remove_line", id: "c", line_id: "l" }],
  ["cards", { action: "line_to_task", id: "c", line_id: "l" }],
  ["cards", { action: "text_to_lines", id: "c" }],
  ["task_templates", { action: "list" }],
  ["task_templates", { action: "create", name: "n" }],
  ["task_templates", { action: "update", id: "m", name: "n" }],
  ["task_templates", { action: "apply", id: "m" }],
  ["task_templates", { action: "delete", id: "m" }],
  ["day_plan", { action: "get" }],
  ["day_plan", { action: "generate" }],
  ["day_plan", { action: "accept", id: "d" }],
  ["day_plan", { action: "dismiss", id: "d" }],
  ...["notes", "mail", "filing"].flatMap((source): [string, Record<string, unknown>][] => [
    ["review_suggestions", { source, action: "list" }],
    ["review_suggestions", { source, action: "accept", id: "s" }],
    ["review_suggestions", { source, action: "reject", id: "s" }],
  ]),
  ["review_suggestions", { source: "notes", action: "reject_all" }],
  ["review_suggestions", { source: "filing", action: "generate" }],
  ["calendar_settings", { action: "status" }],
  ["calendar_settings", { action: "list_calendars" }],
  ["calendar_settings", { action: "hide_calendar", calendar_id: "c" }],
  ["calendar_settings", { action: "sync_now" }],
  ["app_settings", { action: "get" }],
  ["app_settings", { action: "set", timezone: "Europe/London", settings: { a: 1 } }],
  ["statistics", {}],
];

// Routes the connector's own tools cover.
const OWN_TOOL: Record<string, string> = {
  "GET /api/areas": "list_areas",
  "POST /api/areas": "create_area",
  "PATCH /api/areas/:id": "update_area",
  "DELETE /api/areas/:id/banner": "update_area",
  "GET /api/projects": "list_projects",
  "POST /api/projects": "create_project",
  "PATCH /api/projects/:id": "update_project",
  "POST /api/projects/:id/complete": "update_project",
  "GET /api/tasks": "list_tasks",
  "POST /api/tasks": "create_task",
  "GET /api/tasks/code/:seq": "get_task",
  "GET /api/tasks/ref/:prefix": "get_task",
  "GET /api/tasks/:id": "get_task",
  "PATCH /api/tasks/:id": "update_task",
  "DELETE /api/tasks/:id": "delete_task",
  "POST /api/tasks/:id/complete": "complete_task",
  "POST /api/tasks/:id/reschedule": "reschedule_task",
  "POST /api/tasks/:id/snooze": "update_task",
  "POST /api/tasks/:id/dependencies": "set_task_dependency",
  "DELETE /api/tasks/:id/dependencies/:depId": "remove_task_dependency",
  "POST /api/tasks/:id/links": "link_tasks",
  "DELETE /api/tasks/:id/links/:linkedId": "unlink_tasks",
  "POST /api/tasks/:id/subtasks": "create_subtask",
  "PATCH /api/tasks/:id/subtasks/:subId": "update_subtask",
  "DELETE /api/tasks/:id/subtasks/:subId": "delete_subtask",
  "GET /api/labels": "list_labels",
  ...Object.fromEntries(
    TASK_VIEWS.filter((v) => v !== "focus").map((v) => [`GET /api/views/${v}`, "list_tasks"])
  ),
  "GET /api/calendar/events": "get_calendar",
  "GET /api/saved-filters": "list_filters",
  "POST /api/saved-filters": "save_filter",
  "PATCH /api/saved-filters/:id": "save_filter",
  "DELETE /api/saved-filters/:id": "delete_filter",
  "GET /api/saved-filters/:id/tasks": "run_filter",
  "GET /api/review": "weekly_review",
  "POST /api/notes/candidates": "scan_notes_for_tasks",
  "GET /api/trackers": "list_trackers",
  "POST /api/trackers": "create_tracker",
  "PATCH /api/trackers/:id": "update_tracker",
  "POST /api/trackers/:id/log": "log_tracker",
  "GET /api/focus": "list_tasks",
  "PUT /api/focus": "set_focus",
};

// Routes that belong to the browser.
const BROWSER_ONLY: Record<string, string> = {
  "POST /api/areas/:id/banner": "uploads an image file; update_area takes a link instead",
  "GET /api/areas/:id/banner": "serves the uploaded image file",
  "POST /api/attachments/:taskId/file": "uploads a file; the tool attaches links",
  "GET /api/attachments/file/:id": "downloads a file",
  "GET /api/calendar/connect": "Google sign-in",
  "GET /api/calendar/callback": "Google sign-in",
  "DELETE /api/calendar/disconnect": "removes Google access, undone only by signing in again",
  "POST /api/calendar/webhook": "called by Google",
  "GET /api/prefs/mcp-token": "shows the connector's own key",
  "POST /api/prefs/mcp-token": "replaces the connector's own key, cutting Claude off",
};

// Route groups mounted in the app and not in INTERNAL.
const NOT_MOUNTED: Record<string, string> = {
  auth: "signing in",
  push: "notification permission belongs to a browser",
  gmail: "Google sign-in and its status",
  export: "a file download",
};

const routes = [
  ...new Set(
    INTERNAL.routes
      .filter((r) => r.method !== "ALL")
      .map((r) => `${r.method} ${r.path.replace(/(.)\/$/, "$1")}`)
  ),
];

const matcher = (route: string) => {
  const [method, path] = route.split(" ");
  return new RegExp(`^${method} ${path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "[^/]+")}$`);
};

async function reached(): Promise<Set<string>> {
  const hit = new Set<string>();
  const call: AppCall = async (method, path) => {
    const line = `${method} /api${path.split("?")[0]}`;
    // The router tries routes in order, so an exact path wins over a pattern.
    const route = routes.find((r) => r === line) ?? routes.find((r) => matcher(r).test(line));
    if (!route) throw new Error(`${line} is not a route`);
    hit.add(route);
    const data = path === "/pins" && method === "GET" ? [] : {};
    return { ok: true, status: 200, data };
  };
  for (const [name, args] of CALLS) {
    const tool = CONNECTOR_TOOLS.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    await tool.run(args, { call, resolveTask: async (x) => String(x) });
  }
  return hit;
}

describe("Claude can do everything the app can", () => {
  it("reaches every route, or says why not", async () => {
    const hit = await reached();
    const left = routes.filter((r) => !hit.has(r) && !OWN_TOOL[r] && !BROWSER_ONLY[r]);
    expect(left, "routes Claude cannot reach").toEqual([]);
  });

  it("lists no route that does not exist, and no tool that does not exist", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    for (const r of [...Object.keys(OWN_TOOL), ...Object.keys(BROWSER_ONLY)])
      expect(routes, r).toContain(r);
    for (const t of Object.values(OWN_TOOL)) expect(names).toContain(t);
  });

  it("mounts every route group the app has", () => {
    const index = readFileSync(join(__dirname, "..", "src", "worker", "index.ts"), "utf8");
    const groups = [...index.matchAll(/app\.route\("\/api\/([a-z-]+)"/g)].map((m) => m[1]);
    const mounted = new Set(routes.map((r) => r.split("/")[2]));
    expect(groups.filter((g) => !mounted.has(g) && !NOT_MOUNTED[g])).toEqual([]);
  });

  it("every connector tool has at least one call above", () => {
    const tried = new Set(CALLS.map(([n]) => n));
    expect(CONNECTOR_TOOLS.map((t) => t.name).filter((n) => !tried.has(n))).toEqual([]);
  });
});
