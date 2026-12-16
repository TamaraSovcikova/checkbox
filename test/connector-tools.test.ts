// The connector against a real database: what Claude does, the app would do too.

import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import { Hono } from "hono";
import { freshDb, type TestD1, type Db } from "./d1-adapter";
import { mcp } from "../src/worker/routes/mcp";
import { INTERNAL } from "../src/worker/lib/connector-tools";
import { applyParkRule, parkReviewDay } from "../src/shared/park";
import { brussels } from "./dates";

const MIGRATIONS = join(__dirname, "..", "migrations");
const A = "user-a";
const B = "user-b";
let raw: Db;
let d1: TestD1;
let app: Hono<any>;

beforeEach(() => {
  ({ raw, d1 } = freshDb(MIGRATIONS));
  raw.exec(`
    INSERT INTO users (id, email) VALUES ('${A}', 'a@example.com'), ('${B}', 'b@example.com');
    INSERT INTO mcp_tokens (token, user_id) VALUES ('tok-a', '${A}'), ('tok-b', '${B}');
  `);
  app = new Hono();
  app.route("/", mcp);
});

const env = () => ({ DB: d1, WORKER_URL: "https://app.example" }) as any;

async function say(name: string, args: Record<string, unknown> = {}, token = "tok-a") {
  const res = await app.request(
    "/",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    },
    env()
  );
  return ((await res.json()) as any).result.content[0].text as string;
}
const ask = async (name: string, args: Record<string, unknown> = {}, token = "tok-a") =>
  JSON.parse(await say(name, args, token));

const add = (id: string, cols: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { id, user_id: A, title: id, status: "todo", ...cols };
  raw
    .prepare(`INSERT INTO tasks (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`)
    .run(...(Object.values(row) as any[]));
};
const row = (id: string) => raw.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as any;

describe("child cards", () => {
  beforeEach(() => {
    add("parent");
    add("child", { parent_task_id: "parent", due_date: brussels(-3) });
  });

  it("show in the views, in search and in an area list like any task", async () => {
    const titles = async (a: Record<string, unknown>) =>
      (await ask("list_tasks", a)).tasks.map((t: any) => t.id);
    expect(await titles({ view: "overdue" })).toContain("child");
    expect(await titles({ view: "today" })).toContain("child");
    expect(await titles({})).toContain("child");
    expect((await ask("search_tasks", { query: "child" })).tasks[0].id).toBe("child");
  });

  it("name their parent, and the parent names them", async () => {
    expect((await ask("get_task", { id: "child" })).task.parent.id).toBe("parent");
    expect((await ask("get_task", { id: "parent" })).task.children[0].id).toBe("child");
  });

  it("survive their parent being deleted, and go back under it on restore", async () => {
    const { snapshot } = await ask("delete_task", { id: "parent" });
    expect(row("parent")).toBeUndefined();
    expect(row("child").parent_task_id).toBeNull();
    await say("restore_task", { snapshot });
    expect(row("parent").title).toBe("parent");
    expect(row("child").parent_task_id).toBe("parent");
  });

  it("cannot form a loop, sit under themselves, or sit under a stranger's task", async () => {
    add("theirs", { user_id: B });
    expect(await say("update_task", { id: "parent", parent_task_id: "child" })).toContain("cannot");
    expect(await say("update_task", { id: "child", parent_task_id: "child" })).toContain("under itself");
    expect(await say("update_task", { id: "child", parent_task_id: "theirs" })).toContain("not found");
    expect(row("parent").parent_task_id).toBeNull();
  });

  it("can be pulled out with null", async () => {
    await say("update_task", { id: "child", parent_task_id: null });
    expect(row("child").parent_task_id).toBeNull();
  });
});

describe("flags and parking", () => {
  it("sends a task to Whenever and to optional, and says which dates went", async () => {
    add("t", { due_date: brussels(2) });
    expect(await say("update_task", { id: "t", whenever: 1, optional: 1 })).toContain("Cleared due_date");
    expect(row("t")).toMatchObject({ whenever: 1, optional: 1, due_date: null });
  });

  it("gives a parked task a day to look again, and the brief and review raise it", async () => {
    add("t");
    await say("update_task", { id: "t", parked_at: new Date().toISOString(), park_reason: "later" });
    expect(row("t").park_review_on).toBe(brussels(30));
    expect((await ask("daily_brief")).parked_to_review).toEqual([]);

    await say("update_task", { id: "t", park_review_on: brussels(0) });
    expect((await ask("daily_brief")).parked_to_review[0].id).toBe("t");
    expect((await ask("weekly_review")).parked_to_review[0].park_reason).toBe("later");

    await say("update_task", { id: "t", parked_at: null });
    expect(row("t")).toMatchObject({ parked_at: null, park_review_on: null });
  });

  it("counts an old parked task from the day it was parked", async () => {
    add("old", { parked_at: `${brussels(-31)}T09:00:00.000Z` });
    add("new", { parked_at: `${brussels(-5)}T09:00:00.000Z` });
    expect((await ask("weekly_review")).parked_to_review.map((t: any) => t.id)).toEqual(["old"]);
    expect(parkReviewDay({ parked_at: "2026-01-01T09:00:00Z" })).toBe("2026-01-31");
  });

  it("keeps a day the caller names", () =>
    expect(applyParkRule({ parked_at: "x", park_review_on: "2026-05-01" }, "2026-01-01")).toMatchObject({
      park_review_on: "2026-05-01",
    }));
});

describe("finishing a task", () => {
  it("names what it freed and changes nothing on it", async () => {
    add("a");
    add("b");
    raw.exec("INSERT INTO task_dependencies (task_id, depends_on_id) VALUES ('b','a')");
    expect(await say("complete_task", { id: "a" })).toContain("Now unblocked, not planned: b");
    expect(row("b").planned_date).toBeNull();
  });

  it("completes a repeating task the way the app does, without moving its date", async () => {
    add("r", { recurrence: "daily", due_date: brussels(0) });
    await say("complete_task", { id: "r" });
    expect(row("r")).toMatchObject({ status: "done", due_date: brussels(0) });
  });

  it("update_task status done records when, like the app's circle", async () => {
    add("t");
    await say("update_task", { id: "t", status: "done" });
    expect(row("t").completed_at).toBeTruthy();
    await say("update_task", { id: "t", status: "doing" });
    expect(row("t")).toMatchObject({ status: "doing", completed_at: null });
  });

  it("ticking a step moves its task to doing", async () => {
    add("t");
    raw.exec("INSERT INTO subtasks (id, task_id, title) VALUES ('s','t','step')");
    await say("update_subtask", { id: "s", done: true, due_date: brussels(1) });
    expect(row("t").status).toBe("doing");
    await say("update_subtask", { id: "s", due_date: null });
    expect((raw.prepare("SELECT * FROM subtasks").get() as any)).toMatchObject({ done: 1, due_date: null });
  });
});

describe("the newer tools", () => {
  it("cards: makes a list, adds and ticks lines, archives it", async () => {
    const card = await ask("cards", { action: "create", title: "Packing", lines: ["socks"] });
    await say("cards", { action: "add_line", id: card.id, line: "torch" });
    let items = (await ask("cards", { action: "list" }))[0].items;
    expect(items.map((i: any) => i.text)).toEqual(["socks", "torch"]);
    await say("cards", { action: "set_line", id: card.id, line_id: items[0].id, done: true });
    items = (await ask("cards", { action: "list" }))[0].items;
    expect(items.map((i: any) => i.done)).toEqual([true, false]);
    await say("cards", { action: "archive", id: card.id });
    expect((await ask("cards", { action: "list" }))[0].archived_at).toBeTruthy();
  });

  it("settings: a change keeps every other setting", async () => {
    const before = (await ask("app_settings", { action: "get" })).settings;
    const key = Object.keys(before).find((k) => typeof before[k] === "boolean")!;
    const after = await ask("app_settings", {
      action: "set",
      settings: { [key]: !before[key] },
      timezone: "Europe/London",
    });
    expect(after.timezone).toBe("Europe/London");
    expect(after.settings).toEqual({ ...before, [key]: !before[key] });
  });

  it("reorder takes short codes, and refuses a task that is not there", async () => {
    await say("create_task", { title: "one" });
    await say("create_task", { title: "two" });
    await say("reorder", { what: "tasks", ids: ["CB-2", "CB-1"] });
    const order = raw.prepare("SELECT title FROM tasks ORDER BY position").all() as any[];
    expect(order.map((t) => t.title)).toEqual(["two", "one"]);
    expect(await say("reorder", { what: "tasks", ids: ["CB-99"] })).toContain("No task CB-99");
  });

  it("says what is missing instead of failing", async () => {
    expect(await say("skip_occurrence")).toContain("task_id is required");
    expect(await say("manage_label", { action: "delete" })).toContain("id is required");
  });

  it("never reaches another user's data", async () => {
    add("mine");
    const card = await ask("cards", { action: "create", title: "private" });
    expect(await ask("cards", { action: "list" }, "tok-b")).toEqual([]);
    await say("cards", { action: "delete", id: card.id }, "tok-b");
    expect(await say("delete_task", { id: "mine" }, "tok-b")).toContain("not found");
    await say("track_time", { task_id: "mine", action: "set", minutes: 9 }, "tok-b");
    expect(row("mine").time_spent_min).toBe(0);
    expect((await ask("cards", { action: "list" })).length).toBe(1);
  });

  it("the internal routes still refuse a call with no token", async () => {
    const res = await INTERNAL.request("/api/pins", {}, env());
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("subtasks, one level deep", () => {
  beforeEach(() => {
    add("trip", { seq: 10, area_id: null });
    add("book", { seq: 11, parent_task_id: "trip" });
    add("other", { seq: 12 });
  });

  it("a subtask holds no subtasks, and a task with subtasks goes under nothing", async () => {
    expect(await say("update_task", { id: "other", parent_task_id: "book" })).toContain(
      "cannot have subtasks of its own"
    );
    expect(await say("update_task", { id: "trip", parent_task_id: "other" })).toContain(
      "with subtasks cannot become a subtask"
    );
    expect(row("other").parent_task_id).toBeNull();
  });

  it("turns a step into a subtask with its title, date and priority", async () => {
    raw.prepare(
      "INSERT INTO subtasks (id, task_id, title, due_date, priority) VALUES ('s', 'trip', 'Call the hotel', '2030-01-02', 2)"
    ).run();
    const made = await ask("make_step_a_subtask", { task_id: "trip", subtask_id: "s" });
    expect(row(made.id)).toMatchObject({
      title: "Call the hotel",
      due_date: "2030-01-02",
      priority: 2,
      parent_task_id: "trip",
      status: "todo",
    });
    expect(row(made.id).seq).toBeGreaterThan(12);
    expect(raw.prepare("SELECT COUNT(*) n FROM subtasks").get()).toEqual({ n: 0 });
  });

  it("a step on a subtask becomes its sibling", async () => {
    raw.prepare("INSERT INTO subtasks (id, task_id, title) VALUES ('s2', 'book', 'Pay the deposit')").run();
    const made = await ask("make_step_a_subtask", { task_id: "book", subtask_id: "s2" });
    expect(row(made.id).parent_task_id).toBe("trip");
  });
});

describe("lists", () => {
  it("text and lines on one list, lines with details, set aside and turned into a task", async () => {
    const list = await ask("cards", {
      action: "create",
      title: "Wants",
      body: "Things I would like",
      lines: ["Leather gloves"],
      mode: "plain",
      got_label: "Got it",
    });
    expect(list).toMatchObject({ mode: "plain", got_label: "Got it", body: "Things I would like", placement: "unpinned" });
    const gloves = list.items[0];
    await say("cards", { action: "add_line", id: list.id, line: "Wool scarf", group: "Clothes", price: "30" });
    let items = (await ask("cards", { action: "list" }))[0].items;
    expect(items.map((i: any) => i.text)).toEqual(["Leather gloves", "Wool scarf"]);
    expect(items[1]).toMatchObject({ group: "Clothes", price: "30" });

    await say("cards", { action: "set_line", id: list.id, line_id: gloves.id, got: true, note: "brown" });
    items = (await ask("cards", { action: "list" }))[0].items;
    expect(items[0]).toMatchObject({ got: true, note: "brown" });
    await say("cards", { action: "set_line", id: list.id, line_id: gloves.id, note: "" });
    items = (await ask("cards", { action: "list" }))[0].items;
    expect(items[0].note).toBeUndefined();

    const made = await ask("cards", { action: "line_to_task", id: list.id, line_id: items[1].id });
    expect(made.code).toMatch(/^CB-\d+$/);
    expect(row(made.task.id)).toMatchObject({ title: "Wool scarf", notes: "Price: 30", status: "todo" });
    items = (await ask("cards", { action: "list" }))[0].items;
    expect(items.map((i: any) => i.text)).toEqual(["Leather gloves"]);
  });

  it("turns each row of the text into a line, headings into groups", async () => {
    const list = await ask("cards", {
      action: "create",
      title: "Trip",
      body: "## Pack\n- socks\n- [x] torch\n\n## Book\n1. train",
    });
    const after = await ask("cards", { action: "text_to_lines", id: list.id });
    expect(after.body).toBeNull();
    expect(after.items.map((i: any) => [i.text, i.done, i.group])).toEqual([
      ["socks", false, "Pack"],
      ["torch", true, "Pack"],
      ["train", false, "Book"],
    ]);
  });

  it("two edits to different lines both survive", async () => {
    const list = await ask("cards", { action: "create", title: "Shop", lines: ["milk", "eggs"] });
    const [milk, eggs] = list.items;
    await Promise.all([
      say("cards", { action: "set_line", id: list.id, line_id: milk.id, done: true }),
      say("cards", { action: "set_line", id: list.id, line_id: eggs.id, line: "six eggs" }),
    ]);
    const items = (await ask("cards", { action: "list" }))[0].items;
    expect(items.map((i: any) => [i.text, i.done])).toEqual([
      ["milk", true],
      ["six eggs", false],
    ]);
  });

  it("refuses a mode it does not know", async () => {
    const list = await ask("cards", { action: "create", title: "x", mode: "loud" });
    expect(list.mode).toBeNull();
  });
});
