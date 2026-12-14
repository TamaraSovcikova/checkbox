// What the connector can actually reach.
//
// Her ask: "ensure the MCP has access to editing and creating all these fields
// on a task as well as subtasks and such." The gap was invisible from inside a
// chat: an agent asked to "mark this as waiting on Maxime" had no field for it
// and would do something else instead, confidently.
//
// This pins COVERAGE, not behaviour: the connector's writable set must not fall
// behind the app's. A field the sheet can set and the connector cannot is a
// field that silently does not exist over MCP.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_TOOLS } from "../src/worker/routes/mcp";
import { TASK_VIEWS } from "../src/worker/lib/viewSql";

const src = (f: string) =>
  readFileSync(join(__dirname, "..", "src", "worker", "routes", f), "utf8");

// The array literal after a given const name.
function writableSet(text: string, name: string): Set<string> {
  const i = text.indexOf(`const ${name}`);
  const open = text.indexOf("[", i);
  const close = text.indexOf("]", open);
  return new Set(
    [...text.slice(open, close).matchAll(/"([a-z_]+)"/g)].map((m) => m[1])
  );
}

const schemaOf = (name: string) =>
  (ALL_TOOLS.find((t) => t.name === name) as any).inputSchema.properties as Record<
    string,
    { type: string | string[] }
  >;

describe("MCP task field coverage", () => {
  const rest = writableSet(src("tasks.ts"), "WRITABLE");

  // Deliberate exceptions, each with a reason:
  //   position       set by the reorder tool, as a whole list.
  //   gcal_hidden    set by hiding a chip in the calendar UI.
  //   checkpoint_*   owned by set_task_checkpoint, which computes the next
  //                  pulse rather than taking it raw.
  //   source_*       written by the vault sync, never by hand.
  const elsewhere = new Set([
    "position",
    "gcal_hidden",
    "checkpoint_days",
    "checkpoint_next",
    "source_path",
    "source_line",
    "source_text",
  ]);

  // Checked on the PUBLISHED schema. The old check read the handler's list, so
  // it passed for months while update_task's schema was missing `whenever` and
  // `optional` and no agent could set either.
  for (const tool of ["create_task", "update_task"])
    it(`${tool} shows an agent every field the app can set`, () => {
      const shown = schemaOf(tool);
      expect([...rest].filter((f) => !(f in shown) && !elsewhere.has(f))).toEqual([]);
    });

  it("create_tasks items take the same fields", () => {
    const items = (schemaOf("create_tasks").tasks as any).items.properties;
    expect(Object.keys(items)).toEqual(Object.keys(schemaOf("create_task")));
  });

  it("every field that can be empty says null in its type", () => {
    const always = new Set(["id", "title", "priority", "status", "whenever", "optional", "recurrence_mode", "label_names"]);
    const shown = schemaOf("update_task");
    const stuck = Object.keys(shown).filter(
      (f) => !always.has(f) && !([] as string[]).concat(shown[f].type).includes("null")
    );
    expect(stuck).toEqual([]);
  });

  it("a step takes its own due date and priority", () => {
    for (const t of ["create_subtask", "update_subtask"]) {
      expect(schemaOf(t)).toHaveProperty("due_date");
      expect(schemaOf(t)).toHaveProperty("priority");
    }
  });
});

describe("MCP views and filters", () => {
  const names = ALL_TOOLS.map((t) => t.name);

  it("has no two tools with one name", () =>
    expect(new Set(names).size).toBe(names.length));

  it("can run AND build a saved filter, not merely list them", () => {
    for (const t of ["list_filters", "run_filter", "save_filter", "delete_filter"])
      expect(names).toContain(t);
  });

  it("offers every view the app has", () =>
    expect([...(schemaOf("list_tasks").view as any).enum].sort()).toEqual([...TASK_VIEWS].sort()));
});
