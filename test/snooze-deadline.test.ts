// A snoozed task comes back on its deadline, never after it.
import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { Hono } from "hono";
import { freshDb, type Db, type TestD1 } from "./d1-adapter";
import { mcp } from "../src/worker/routes/mcp";
import { snoozeToDeadline } from "../src/shared/dates";
import { brussels } from "./dates";

const T = "2026-07-15";

describe("snoozeToDeadline", () => {
  const due = (d: string | null, s: string | null = null) => ({ due_date: d, snoozed_until: s });
  it("shortens a snooze that runs past a deadline still ahead", () => {
    expect(snoozeToDeadline({ snoozed_until: "2026-07-25" }, due("2026-07-18"), T)).toEqual({
      snoozed_until: "2026-07-18",
    });
  });
  it("leaves a snooze that ends by the deadline, or has none to respect", () => {
    expect(snoozeToDeadline({ snoozed_until: "2026-07-18" }, due("2026-07-18"), T)).toEqual({});
    expect(snoozeToDeadline({ snoozed_until: "2026-07-25" }, due(null), T)).toEqual({});
    expect(snoozeToDeadline({ snoozed_until: null }, due("2026-07-18", "2026-07-25"), T)).toEqual({});
  });
  it("lets a late or due-today task be snoozed on purpose", () => {
    expect(snoozeToDeadline({ snoozed_until: "2026-07-16" }, due(T), T)).toEqual({});
    expect(snoozeToDeadline({ snoozed_until: "2026-07-22" }, due("2026-07-01"), T)).toEqual({});
  });
  it("follows a deadline moved under a standing snooze, and only when it moved", () => {
    expect(snoozeToDeadline({ due_date: "2026-07-20" }, due(null, "2026-07-25"), T)).toEqual({
      snoozed_until: "2026-07-20",
    });
    expect(snoozeToDeadline({ due_date: "2026-07-01" }, due("2026-07-01", "2026-07-25"), T)).toEqual({});
  });
});

describe("through the app's own routes", () => {
  let raw: Db;
  let d1: TestD1;
  beforeEach(() => {
    ({ raw, d1 } = freshDb(join(__dirname, "..", "migrations")));
    raw.exec(`INSERT INTO users (id, email) VALUES ('u', 'a@example.com');
      INSERT INTO mcp_tokens (token, user_id) VALUES ('tok', 'u');
      INSERT INTO tasks (id, user_id, title, due_date) VALUES ('t', 'u', 'Renew the pass', '${brussels(3)}');`);
  });
  it("stores the deadline and says so", async () => {
    const app = new Hono<any>();
    app.route("/", mcp);
    const res = await app.request(
      "/",
      {
        method: "POST",
        headers: { Authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "update_task", arguments: { id: "t", snoozed_until: brussels(9) } },
        }),
      },
      { DB: d1, WORKER_URL: "https://app.example" } as any
    );
    const said = ((await res.json()) as any).result.content[0].text;
    expect(said).toContain(`Snoozed only until ${brussels(3)}, its deadline.`);
    expect(raw.prepare("SELECT snoozed_until FROM tasks WHERE id = 't'").get()).toMatchObject({
      snoozed_until: brussels(3),
    });
  });
});
