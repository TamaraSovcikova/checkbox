// No open task may be somewhere nobody looks.

import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { Hono } from "hono";
import { freshDb, type Db, type TestD1 } from "./d1-adapter";
import { mcp } from "../src/worker/routes/mcp";
import { TASK_VIEWS, viewQuery } from "../src/worker/lib/viewSql";
import { unfinishedUnder } from "../src/shared/leftBehind";
import { brussels } from "./dates";

const U = "user-a";
let raw: Db;
let d1: TestD1;

beforeEach(() => {
  ({ raw, d1 } = freshDb(join(__dirname, "..", "migrations")));
  raw.exec(`INSERT INTO users (id, email) VALUES ('${U}', 'a@example.com');
    INSERT INTO mcp_tokens (token, user_id) VALUES ('tok', '${U}');
    INSERT INTO areas (id, user_id, name) VALUES ('home', '${U}', 'Home');`);
});

const add = (id: string, cols: Record<string, unknown> = {}) => {
  const r: Record<string, unknown> = { id, user_id: U, title: id, status: "todo", ...cols };
  raw
    .prepare(`INSERT INTO tasks (${Object.keys(r).join(",")}) VALUES (${Object.keys(r).map(() => "?").join(",")})`)
    .run(...(Object.values(r) as any[]));
};

async function say(name: string, args: Record<string, unknown> = {}) {
  const app = new Hono<any>();
  app.route("/", mcp);
  const res = await app.request(
    "/",
    {
      method: "POST",
      headers: { Authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    },
    { DB: d1, WORKER_URL: "https://app.example" } as any
  );
  return ((await res.json()) as any).result.content[0].text as string;
}

describe("every open task is on a page", () => {
  it("whatever its dates, flags and parent", () => {
    add("parent", { status: "done" });
    const days = [null, brussels(-3), brussels(0), brussels(3)];
    let n = 0;
    for (const due_date of days)
      for (const planned_date of days)
        for (const snoozed_until of [null, brussels(5)])
          for (const parked_at of [null, `${brussels(-1)}T09:00:00.000Z`])
            for (const whenever of [0, 1])
              for (const parent_task_id of [null, "parent"])
                for (const area_id of [null, "home"])
                  add(`t${n++}`, { due_date, planned_date, snoozed_until, parked_at, whenever, parent_task_id, area_id });
    const seen = new Set<string>();
    for (const v of TASK_VIEWS) {
      const { sql, binds } = viewQuery(v, U, brussels(0));
      for (const r of raw.prepare(sql).all(...(binds as any[])) as { id: string }[]) seen.add(r.id);
    }
    // A filed task with no date is on its area's page, and only there.
    const lost = (raw.prepare("SELECT id FROM tasks WHERE status != 'done' AND area_id IS NULL").all() as { id: string }[])
      .filter((r) => !seen.has(r.id));
    expect(n).toBe(512);
    expect(lost).toEqual([]);
  });
});

describe("cards under a finished card", () => {
  beforeEach(() => {
    add("party", { seq: 1 });
    add("cake", { seq: 2, parent_task_id: "party" });
  });

  it("are named when the parent is finished", async () => {
    expect(await say("complete_task", { id: "party" })).toContain("Still open under it: cake (CB-2)");
    expect(await say("complete_task", { id: "cake" })).not.toContain("Still open");
  });

  it("are raised by the brief and the review until dealt with", async () => {
    const left = async (tool: string) => JSON.parse(await say(tool)).left_behind.map((t: any) => t.id);
    expect(await left("weekly_review")).toEqual([]);
    await say("complete_task", { id: "party" });
    expect(await left("weekly_review")).toEqual(["cake"]);
    expect(await left("daily_brief")).toEqual(["cake"]);
    await say("complete_task", { id: "cake" });
    expect(await left("weekly_review")).toEqual([]);
  });

  it("count as unfinished when the app asks before finishing", () => {
    const under = unfinishedUnder({
      subtasks: [{ id: "s", title: "Step", done: false }] as any,
      children: [
        { id: "a", title: "Open", status: "todo" },
        { id: "b", title: "Done", status: "done" },
      ],
    });
    expect(under.map((x) => x.id)).toEqual(["s", "a"]);
  });
});

describe("the weekly review's no-date list", () => {
  it("names filed, open tasks with no date, and nothing else", async () => {
    add("filed", { area_id: "home", seq: 7 });
    add("dated", { area_id: "home", due_date: brussels(2) });
    add("loose");
    add("later", { area_id: "home", whenever: 1 });
    add("aside", { area_id: "home", parked_at: `${brussels(-1)}T09:00:00.000Z` });
    const r = JSON.parse(await say("weekly_review"));
    expect(r.no_date.map((t: any) => [t.id, t.place])).toEqual([["filed", "Home"]]);
  });
});

describe("checklist steps left unticked when a task is finished", () => {
  beforeEach(() => {
    add("trip", { seq: 7 });
    raw.exec(`INSERT INTO subtasks (id, task_id, title, done, position) VALUES
      ('s1', 'trip', 'pack the bag', 0, 0),
      ('s2', 'trip', 'book the train', 0, 1),
      ('s3', 'trip', 'check the forecast', 1, 2);`);
  });

  it("are named by complete_task, with the question to ask", async () => {
    const said = await say("complete_task", { id: "trip" });
    expect(said).toContain("Checklist steps still unticked: pack the bag; book the train.");
    expect(said).toContain("Ask the user whether to tick them all");
    expect(said).not.toContain("check the forecast");
  });

  it("are named when update_task sets status done, which also records when", async () => {
    const said = await say("update_task", { id: "trip", status: "done" });
    expect(said).toContain("Checklist steps still unticked: pack the bag; book the train.");
    expect(raw.prepare("SELECT completed_at FROM tasks WHERE id = 'trip'").get()).toMatchObject({
      completed_at: expect.any(String),
    });
  });

  it("are not mentioned once they are all ticked", async () => {
    raw.exec("UPDATE subtasks SET done = 1");
    expect(await say("complete_task", { id: "trip" })).not.toContain("unticked");
  });

  it("setting status straight to todo clears the finish date again", async () => {
    await say("update_task", { id: "trip", status: "done" });
    await say("update_task", { id: "trip", status: "todo" });
    expect(raw.prepare("SELECT status, completed_at FROM tasks WHERE id = 'trip'").get()).toEqual({
      status: "todo",
      completed_at: null,
    });
  });
});
