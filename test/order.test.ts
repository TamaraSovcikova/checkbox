// No link may leave a circle of tasks waiting on each other, however long it is.
import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { freshDb, type Db, type TestD1 } from "./d1-adapter";
import { blockProblem } from "../src/worker/lib/order";
import { parentProblem } from "../src/worker/lib/parent";

let raw: Db;
let d1: TestD1;
const db = () => d1 as unknown as D1Database;
const waits = (task: string, on: string) =>
  raw.prepare("INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)").run(task, on);
const problem = (task: string, on: string) => blockProblem(db(), "u", task, on);

beforeEach(() => {
  ({ raw, d1 } = freshDb(join(__dirname, "..", "migrations")));
  raw.exec("INSERT INTO users (id, email) VALUES ('u', 'a@example.com'), ('v', 'b@example.com');");
  for (const id of ["a", "b", "c", "d"])
    raw.prepare("INSERT INTO tasks (id, user_id, title) VALUES (?, 'u', ?)").run(id, id);
  raw.exec("INSERT INTO tasks (id, user_id, title) VALUES ('x', 'v', 'x');");
});

describe("blocking", () => {
  it("refuses a circle of two and of three, and allows a second route", async () => {
    waits("b", "a");
    waits("c", "b");
    expect(await problem("a", "b")).toMatch(/wait for each other/);
    expect(await problem("a", "c")).toMatch(/wait for each other/);
    expect(await problem("a", "a")).toMatch(/itself/);
    expect(await problem("c", "a")).toBeNull();
    expect(await problem("a", "d")).toBeNull();
  });
  it("ends on a circle already in the data", async () => {
    waits("a", "b");
    waits("b", "a");
    expect(await problem("c", "a")).toBeNull();
    expect(await problem("a", "c")).toBeNull();
  });
  it("does not see another account's task", async () => {
    expect(await problem("a", "x")).toBe("not found");
  });
});

describe("subtasks", () => {
  beforeEach(() => raw.exec("UPDATE tasks SET parent_task_id = 'a' WHERE id = 'b'"));
  it("lets a subtask block its main task, never the reverse", async () => {
    expect(await problem("a", "b")).toBeNull();
    expect(await problem("b", "a")).toMatch(/main task finishes last/);
  });
  it("sees the circle that runs through the main task", async () => {
    // c waits on the main task, which waits for its subtask b to finish.
    waits("c", "a");
    expect(await problem("b", "c")).toMatch(/wait for each other/);
  });
  it("refuses to file a task under one that blocks it", async () => {
    waits("d", "c");
    expect(await parentProblem(db(), "u", "d", "c")).toMatch(/cannot be its subtask/);
    expect(await parentProblem(db(), "u", "c", "d")).toBeNull();
  });
});
