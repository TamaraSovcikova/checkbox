import { useState } from "react";
import type { Task } from "../../shared/types";
import { api } from "../lib/api";
import { useTaskUI } from "../lib/ui-context";
import { useCompleteTask, useTaskInvalidate } from "../lib/queries";
import { taskCode } from "../../shared/taskCode";
import { AddIcon, SubtaskIcon } from "../lib/icons";
import { cn } from "@/lib/utils";

// Subtasks are full tasks that sit under this one (parent_task_id): each has
// its own code and dates and opens on its own. The checklist below them is for
// small steps that only need a tick. One level deep: a subtask has no subtasks.

export function PartOf({ task }: { task: Task }) {
  const { open } = useTaskUI();
  const invalidate = useTaskInvalidate();
  if (!task.parent) return null;
  const parent = task.parent;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <button
        type="button"
        onClick={async () => open(await api.getTask(parent.id))}
        className="inline-flex min-w-0 items-center gap-1 text-primary hover:underline"
        title="Open the task this is part of"
      >
        <SubtaskIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">Part of {parent.title}</span>
      </button>
      <button
        type="button"
        onClick={async () => {
          await api.updateTask(task.id, { parent_task_id: null });
          invalidate();
        }}
        className="text-subtle hover:text-foreground"
      >
        Make it stand alone
      </button>
    </div>
  );
}

export function SubtaskCards({ task }: { task: Task }) {
  const { open } = useTaskUI();
  const complete = useCompleteTask();
  const invalidate = useTaskInvalidate();
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  if (task.parent) return null;
  const kids = task.children ?? [];
  const done = kids.filter((k) => k.status === "done").length;

  async function add() {
    const t = title.trim();
    if (!t) return;
    setTitle("");
    await api.createTask({
      title: t,
      parent_task_id: task.id,
      area_id: task.area_id,
      project_id: task.project_id,
    });
    invalidate();
  }

  if (kids.length === 0 && !adding)
    return (
      <button
        type="button"
        onClick={() => setAdding(true)}
        className="inline-flex w-fit items-center gap-1 rounded-full border border-dashed border-input px-2.5 py-1 text-[11.5px] text-subtle transition-colors hover:border-primary/50 hover:text-foreground"
      >
        <AddIcon className="h-3 w-3" />
        Subtask
      </button>
    );

  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted">Subtasks</span>
        {kids.length > 0 && (
          <span className="text-[11px] text-subtle">
            {done}/{kids.length}
          </span>
        )}
      </div>
      <ul className="mt-1.5 divide-y divide-border rounded-md border border-border">
        {kids.map((k) => (
          <li key={k.id} className="flex items-center gap-2 px-2 py-1.5">
            <button
              type="button"
              aria-label={`${k.status === "done" ? "Reopen" : "Finish"} ${k.title}`}
              onClick={async () => {
                await complete.mutateAsync({ id: k.id, done: k.status !== "done" });
                invalidate();
              }}
              className={cn(
                "grid h-4 w-4 shrink-0 place-items-center rounded-full border border-muted text-[10px] transition-colors hover:border-primary",
                k.status === "done" && "border-primary bg-primary text-white"
              )}
            >
              {k.status === "done" ? "✓" : ""}
            </button>
            <button
              type="button"
              onClick={async () => open(await api.getTask(k.id))}
              className="flex min-w-0 flex-1 items-baseline gap-2 text-left text-sm hover:text-primary"
              title="Open this subtask"
            >
              <span className={cn("min-w-0 flex-1", k.status === "done" && "text-subtle line-through")}>
                {k.title}
              </span>
              {k.due_date && <span className="shrink-0 text-[11px] text-subtle">{k.due_date}</span>}
              {k.seq != null && (
                <span className="shrink-0 font-mono text-[11px] text-subtle">{taskCode(k.seq)}</span>
              )}
            </button>
          </li>
        ))}
      </ul>
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && add()}
        autoFocus={adding && kids.length === 0}
        placeholder="Add a subtask and press Enter"
        className="mt-1.5 h-9 w-full rounded-md border border-input bg-surface px-3 text-sm text-foreground outline-none focus:border-primary"
      />
    </div>
  );
}
