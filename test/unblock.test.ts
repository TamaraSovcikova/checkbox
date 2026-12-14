// When the last blocker is ticked off, the tasks it was holding are NAMED.
//
// They used to be planned for today automatically, which filled Today with tasks
// nobody had chosen. The app's toast now offers that and the connector asks, so
// the finder must never write. These tests pin both halves: who is named, and
// that nothing on them changed.

import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import { freshDb, type TestD1, type Db } from "./d1-adapter";
import { findNewlyUnblocked } from "../src/worker/lib/unblock";

const MIGRATIONS = join(__dirname, "..", "migrations");
const USER = "user-a";
const OTHER = "user-b";
const TODAY = "2026-09-02";

let raw: Db;
let d1: TestD1;

beforeEach(() => {
  ({ raw, d1 } = freshDb(MIGRATIONS));
  raw.exec(`
    INSERT INTO users (id, email) VALUES ('${USER}', 'a@example.com');
    INSERT INTO users (id, email) VALUES ('${OTHER}', 'b@example.com');
  `);
});

function task(
  id: string,
  over: {
    user?: string;
    status?: string;
    planned?: string | null;
    snoozed?: string | null;
    blockedUntil?: string | null;
    whenever?: number;
  } = {}
) {
  raw
    .prepare(
      `INSERT INTO tasks (id, user_id, title, status, planned_date, snoozed_until, blocked_until, whenever)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      over.user ?? USER,
      id,
      over.status ?? "todo",
      over.planned ?? null,
      over.snoozed ?? null,
      over.blockedUntil ?? null,
      over.whenever ?? 0
    );
}

// waiter is blocked by blocker.
function blocks(blocker: string, waiter: string) {
  raw
    .prepare(
      "INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)"
    )
    .run(waiter, blocker);
}

const done = (id: string) =>
  raw.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);

const plannedOf = (id: string) =>
  (
    raw.prepare("SELECT planned_date FROM tasks WHERE id = ?").get(id) as {
      planned_date: string | null;
    }
  ).planned_date;

const run = (completed: string) =>
  findNewlyUnblocked(d1 as any, USER, completed, TODAY);

describe("findNewlyUnblocked", () => {
  it("names the waiting task, and leaves its plan alone", async () => {
    task("blocker");
    task("waiter");
    blocks("blocker", "waiter");
    done("blocker");

    const freed = await run("blocker");
    expect(freed.map((t) => t.id)).toEqual(["waiter"]);
    expect(plannedOf("waiter")).toBeNull();
  });

  it("does NOTHING while another blocker is still open", async () => {
    task("b1");
    task("b2");
    task("waiter");
    blocks("b1", "waiter");
    blocks("b2", "waiter");
    done("b1");

    await expect(run("b1")).resolves.toEqual([]);
    expect(plannedOf("waiter")).toBeNull();
  });

  it("fires once the LAST blocker goes", async () => {
    task("b1");
    task("b2");
    task("waiter");
    blocks("b1", "waiter");
    blocks("b2", "waiter");
    done("b1");
    await run("b1");
    done("b2");

    const freed = await run("b2");
    expect(freed.map((t) => t.id)).toEqual(["waiter"]);
    expect(plannedOf("waiter")).toBeNull();
  });

  it("never overwrites a plan she already made", async () => {
    task("blocker");
    task("waiter", { planned: "2026-09-20" });
    blocks("blocker", "waiter");
    done("blocker");

    await expect(run("blocker")).resolves.toEqual([]);
    expect(plannedOf("waiter")).toBe("2026-09-20");
  });

  it("respects the explicit 'not yet' answers: snoozed and blocked-until", async () => {
    task("blocker");
    task("snoozed", { snoozed: "2026-09-30" });
    task("dated", { blockedUntil: "2026-09-30" });
    blocks("blocker", "snoozed");
    blocks("blocker", "dated");
    done("blocker");

    await expect(run("blocker")).resolves.toEqual([]);
    expect(plannedOf("snoozed")).toBeNull();
    expect(plannedOf("dated")).toBeNull();
  });

  it("never dates a `whenever` task, which is the one thing that flag means", async () => {
    task("blocker");
    task("someday", { whenever: 1 });
    blocks("blocker", "someday");
    done("blocker");

    await expect(run("blocker")).resolves.toEqual([]);
    expect(plannedOf("someday")).toBeNull();
  });

  it("skips a waiter that is already done", async () => {
    task("blocker");
    task("waiter", { status: "done" });
    blocks("blocker", "waiter");
    done("blocker");

    await expect(run("blocker")).resolves.toEqual([]);
  });

  it("never names a parked task: it was set aside on purpose", async () => {
    task("blocker");
    task("parked");
    raw.prepare("UPDATE tasks SET parked_at = '2026-08-01T00:00:00.000Z' WHERE id = 'parked'").run();
    blocks("blocker", "parked");
    done("blocker");

    await expect(run("blocker")).resolves.toEqual([]);
  });

  it("never touches a DUE date", async () => {
    task("blocker");
    task("waiter");
    blocks("blocker", "waiter");
    done("blocker");
    await run("blocker");

    const row = raw
      .prepare("SELECT due_date FROM tasks WHERE id = 'waiter'")
      .get() as { due_date: string | null };
    expect(row.due_date).toBeNull();
  });

  it("cannot reach another user's tasks", async () => {
    task("blocker");
    task("theirs", { user: OTHER });
    blocks("blocker", "theirs");
    done("blocker");

    await expect(run("blocker")).resolves.toEqual([]);
    expect(plannedOf("theirs")).toBeNull();
  });

  it("frees several waiters at once", async () => {
    task("blocker");
    task("w1");
    task("w2");
    blocks("blocker", "w1");
    blocks("blocker", "w2");
    done("blocker");

    const freed = await run("blocker");
    expect(freed.map((t) => t.id).sort()).toEqual(["w1", "w2"]);
  });
});
