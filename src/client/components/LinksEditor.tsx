import { useEffect, useState } from "react";
import type { Task, TaskRef } from "../../shared/types";
import { taskCode } from "../../shared/taskCode";
import { api, errorText } from "../lib/api";
import { useTaskInvalidate } from "../lib/queries";
import { useTaskUI } from "../lib/ui-context";
import { AddIcon, CloseIcon } from "../lib/icons";
import { cn, todayStr } from "@/lib/utils";
import { dueLabel } from "../lib/due";
import { BlockedUntilEditor, WaitingOnEditor } from "./DependencyEditor";

// Everything a task is connected to, in both directions, and one control to add
// to any of it. Each row opens the task it names, so you can walk from one to the
// next. A link shows on both tasks whichever one it was made from.

type TaskLink = "blocked_by" | "blocks" | "related";
type Kind = TaskLink | "date" | "person";

const KINDS: { kind: Kind; label: string }[] = [
  { kind: "blocked_by", label: "Blocked by" },
  { kind: "blocks", label: "Blocks" },
  { kind: "related", label: "Related to" },
  { kind: "date", label: "Blocked until a date" },
  { kind: "person", label: "Waiting on someone" },
];

type Write = (id: string, other: string) => Promise<unknown>;
const write: Record<TaskLink, { add: Write; remove: Write }> = {
  blocked_by: {
    add: (id, other) => api.addDependency(id, other),
    remove: (id, other) => api.removeDependency(id, other),
  },
  blocks: {
    add: (id, other) => api.addDependency(other, id),
    remove: (id, other) => api.removeDependency(other, id),
  },
  related: {
    add: (id, other) => api.linkTask(id, other),
    remove: (id, other) => api.unlinkTask(id, other),
  },
};

const FIELD =
  "h-9 rounded-md border border-input bg-surface px-2 text-sm text-foreground outline-none focus:border-primary";

// Rendered with key={task.id}: what is open here belongs to one task.
export function LinksEditor({ task }: { task: Task }) {
  const invalidate = useTaskInvalidate();
  const { open } = useTaskUI();
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<Kind>("blocked_by");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Task[]>([]);
  const [problem, setProblem] = useState<string | null>(null);

  const kids = new Set((task.children ?? []).map((c) => c.id));
  const blockers = task.depends_on ?? [];
  const lists: { link: TaskLink; label: string; refs: TaskRef[] }[] = [
    // A subtask that blocks its main task says so on its own row under Subtasks.
    { link: "blocked_by", label: "Blocked by", refs: blockers.filter((d) => !kids.has(d.id)) },
    { link: "blocks", label: "Blocks", refs: task.blocks ?? [] },
    { link: "related", label: "Related", refs: task.related ?? [] },
  ];
  // Already connected this way. Blocking counts in both directions.
  const taken = new Set([
    task.id,
    ...(kind === "related" ? (task.related ?? []) : [...blockers, ...(task.blocks ?? [])]).map(
      (r) => r.id
    ),
  ]);

  const byTask = kind !== "date" && kind !== "person";
  const needle = q.trim();
  useEffect(() => {
    setResults([]);
    if (!adding || needle.length < 2) return;
    let live = true;
    api
      .searchTasks(needle)
      .then((r) => live && setResults(r))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [needle, adding]);
  const found = results.filter((t) => !taken.has(t.id));

  function close() {
    setAdding(false);
    setQ("");
    setProblem(null);
  }

  async function add(t: Task) {
    try {
      await write[kind as TaskLink].add(task.id, t.id);
      close();
    } catch (e) {
      setProblem(errorText(e));
    }
    invalidate();
  }

  async function remove(link: TaskLink, id: string) {
    setProblem(null);
    try {
      await write[link].remove(task.id, id);
    } catch (e) {
      setProblem(errorText(e));
    }
    invalidate();
  }

  return (
    <div className="space-y-3">
      {lists.map(
        ({ link, label, refs }) =>
          refs.length > 0 && (
            <section key={link} aria-label={label}>
              <h3 className="text-xs text-muted">{label}</h3>
              <ul className="mt-1.5 divide-y divide-border rounded-md border border-border">
                {refs.map((r) => (
                  <li key={r.id} className="flex items-center gap-1 pr-1">
                    <button
                      type="button"
                      onClick={async () => open(await api.getTask(r.id))}
                      title="Open this task"
                      className="flex min-w-0 flex-1 items-baseline gap-2 px-2 py-1.5 text-left text-sm hover:text-primary"
                    >
                      <span
                        className={cn(
                          "min-w-0 flex-1",
                          r.status === "done" && "text-subtle line-through"
                        )}
                      >
                        {r.title}
                      </span>
                      {r.status !== "done" && r.due_date && (
                        <span className="shrink-0 text-[11px] text-subtle">
                          due {dueLabel(r.due_date, todayStr())}
                        </span>
                      )}
                      {r.seq != null && (
                        <span className="shrink-0 font-mono text-[11px] text-subtle">
                          {taskCode(r.seq)}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(link, r.id)}
                      aria-label={`Remove link to ${r.title}`}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded text-subtle hover:text-danger"
                    >
                      <CloseIcon className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )
      )}

      <BlockedUntilEditor task={task} forceOpen={adding && kind === "date"} />
      <WaitingOnEditor task={task} forceOpen={adding && kind === "person"} />

      {adding ? (
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as Kind);
                setProblem(null);
              }}
              aria-label="Kind of link"
              className={FIELD}
            >
              {KINDS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
            {byTask && (
              <input
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setProblem(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && found[0]) add(found[0]);
                }}
                autoFocus
                aria-label="Find a task"
                placeholder="Type a title or CB code"
                className={cn(FIELD, "min-w-40 flex-1")}
              />
            )}
            <button
              type="button"
              onClick={close}
              className="px-1 text-xs text-muted hover:text-foreground"
            >
              {byTask ? "Cancel" : "Close"}
            </button>
          </div>
          {byTask && found.length > 0 && (
            <div className="mt-1.5 max-h-48 overflow-y-auto rounded-md border border-border bg-surface">
              {found.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => add(t)}
                  className="flex w-full items-baseline gap-2 px-2 py-1.5 text-left text-sm text-foreground hover:bg-surface-2"
                >
                  <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  <span className="shrink-0 font-mono text-[11px] text-subtle">
                    {taskCode(t.seq)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="inline-flex items-center gap-1 rounded-full border border-dashed border-input px-2.5 py-1 text-[11.5px] text-subtle transition-colors hover:border-primary/50 hover:text-foreground"
        >
          <AddIcon className="h-3 w-3" />
          Link
        </button>
      )}
      {problem && (
        <p role="alert" className="text-xs text-warning">
          {problem}
        </p>
      )}
    </div>
  );
}
