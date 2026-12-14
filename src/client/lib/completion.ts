import type { Task } from "../../shared/types";
import { api } from "./api";
import { useTaskInvalidate } from "./queries";
import { useToast } from "./toast";
import { todayStr } from "./utils";

type Freed = { id: string; title: string }[];

// What the toast says when a task is finished. One place, because three surfaces
// complete a task and all three should report the same consequences.
export function completedMessage(
  task: Pick<Task, "recurrence">,
  result?: { unblocked?: Freed }
): string {
  // A recurring task stays crossed out for the rest of the day and the morning
  // sweep wakes the next occurrence: say so, so its calm is never mistaken for
  // the repeat being broken.
  const base = task.recurrence
    ? "Done for today · repeats tomorrow morning"
    : "Completed";
  const freed = result?.unblocked ?? [];
  if (!freed.length) return base;
  // Named at one, counted beyond that: three titles in a toast is a wall.
  const who =
    freed.length === 1
      ? `"${freed[0].title}" is`
      : `${freed.length} tasks are`;
  return `${base} · ${who} now unblocked`;
}

// The toast after finishing a task: undo, plus an offer to plan whatever it
// freed. An offer and not a write, because filling Today with tasks nobody chose
// is what this replaced (worker/lib/unblock).
export function useCompletedToast() {
  const { toast } = useToast();
  const invalidate = useTaskInvalidate();
  return (
    task: Pick<Task, "recurrence">,
    result: { unblocked?: Freed } | undefined,
    undo: () => void
  ) => {
    const freed = result?.unblocked ?? [];
    toast(
      completedMessage(task, result),
      undo,
      freed.length
        ? {
            label: "Plan for today",
            run: () => {
              Promise.all(
                freed.map((t) => api.updateTask(t.id, { planned_date: todayStr() }))
              )
                .then(() => toast("Planned for today"))
                .catch(() => toast("Could not plan it. Try again."))
                .finally(invalidate);
            },
          }
        : undefined
    );
  };
}
