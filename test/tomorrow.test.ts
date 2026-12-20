// Tomorrow's list, and moving a task from Today to another day.
import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { freshDb, type Db } from "./d1-adapter";
import { viewQuery } from "../src/worker/lib/viewSql";
import { foldWaiting } from "../src/client/lib/tidy";
import { inTodayView, joinTodayBody, moveToDayBody } from "../src/client/lib/today";
import type { Task } from "../src/shared/types";

const T = "2026-07-15";
const TMR = "2026-07-16";
const LATER = "2026-07-20";
let raw: Db;

beforeEach(() => {
  ({ raw } = freshDb(join(__dirname, "..", "migrations")));
  raw.exec("INSERT INTO users (id, email) VALUES ('u', 'u@example.com'), ('v', 'v@example.com')");
});
const add = (id: string, cols: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { id, user_id: "u", title: id, ...cols };
  const keys = Object.keys(row);
  raw
    .prepare(`INSERT INTO tasks (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...(Object.values(row) as string[]));
};
const ids = (view: "today" | "tomorrow", on = T) => {
  const q = viewQuery(view, "u", on);
  return (raw.prepare(q.sql).all(...(q.binds as string[])) as { id: string }[]).map((r) => r.id).sort();
};

describe("the tomorrow view", () => {
  it("holds what falls on that day, for any of Today's reasons", () => {
    add("due", { due_date: TMR });
    add("planned", { planned_date: TMR, due_date: "2026-08-01" });
    add("blocked-in", { scheduled_start: `${TMR}T09:00:00` });
    add("check-in", { checkpoint_next: TMR, due_date: "2026-09-01" });
    add("step", { due_date: "2026-08-01" });
    raw.exec(`INSERT INTO subtasks (id, task_id, title, done, position, due_date) VALUES ('s', 'step', 's', 0, 0, '${TMR}')`);
    add("back", { due_date: "2026-07-01", snoozed_until: TMR });
    expect(ids("tomorrow")).toEqual(["back", "blocked-in", "check-in", "due", "planned", "step"]);
  });
  it("leaves out what is only still open from today, and what is put away", () => {
    add("late", { due_date: "2026-07-01" });
    add("now", { planned_date: T });
    add("later", { due_date: LATER });
    add("parked", { due_date: TMR, parked_at: T });
    add("asleep", { planned_date: TMR, snoozed_until: LATER });
    add("finished", { due_date: TMR, status: "done" });
    add("other-user", { due_date: TMR, user_id: "v" });
    expect(ids("tomorrow")).toEqual([]);
  });
});

describe("moving a task off Today", () => {
  const cols = ["planned_date", "due_date", "snoozed_until", "checkpoint_next", "scheduled_start"];
  const cases: Record<string, Record<string, unknown>> = {
    late: { due_date: "2026-07-01" },
    dueToday: { due_date: T },
    carried: { planned_date: "2026-07-10" },
    both: { planned_date: "2026-07-10", due_date: "2026-07-11" },
    checkIn: { checkpoint_next: T, due_date: "2026-09-01" },
    timed: { scheduled_start: `${T}T09:00:00` },
  };
  for (const [name, seed] of Object.entries(cases))
    for (const day of [TMR, LATER])
      it(`${name} to ${day}: gone until then, there on the day, deadline kept`, () => {
        add("t", seed);
        expect(ids("today")).toEqual(["t"]);
        const row = { ...Object.fromEntries(cols.map((c) => [c, null])), ...seed, id: "t" };
        const body = moveToDayBody(row as unknown as Task, T, day);
        expect(body).not.toHaveProperty("due_date");
        const keys = Object.keys(body);
        raw.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(",")} WHERE id = 't'`)
          .run(...(Object.values(body) as string[]));
        expect(ids("today")).toEqual([]);
        expect(ids("tomorrow")).toEqual(day === TMR ? ["t"] : []);
        expect(ids("today", day)).toEqual(["t"]);
      });

  it("a task set aside is not in Today, and adding it back ends the snooze", () => {
    const t = { due_date: "2026-07-01", snoozed_until: TMR } as Task;
    expect(inTodayView(t, T)).toBe(false);
    expect(inTodayView(t, TMR)).toBe(true);
    expect(joinTodayBody(t, T)).toEqual({ planned_date: T, snoozed_until: null });
    expect(joinTodayBody({ snoozed_until: null } as Task, T)).toEqual({ planned_date: T });
  });
});

describe("foldWaiting", () => {
  const task = (id: string, by: string[] = [], status = "todo") =>
    ({ id, depends_on: by.map((b) => ({ id: b, status })) }) as unknown as Task;
  const shape = (ts: Task[]) =>
    foldWaiting(ts).map((g) => [g.lead.id, g.waiting.map((w) => w.id)]);
  it("folds a chain under the task at its start, whatever the order", () => {
    expect(shape([task("c", ["b"]), task("b", ["a"]), task("x"), task("a")])).toEqual([
      ["a", ["c", "b"]],
      ["x", []],
    ]);
  });
  it("keeps a task visible when its blocker is elsewhere or finished", () => {
    expect(shape([task("a", ["gone"]), task("b", ["a"], "done")])).toEqual([["a", []], ["b", []]]);
  });
  it("loses nothing to a circle", () => {
    expect(shape([task("a", ["b"]), task("b", ["a"])]).flat(2).sort()).toEqual(
      expect.arrayContaining(["a", "b"])
    );
  });
});
