import type { Task } from "../../shared/types";
import { openBlockers } from "./blocked";

// A task, and the tasks in the same list that cannot start until it is done.
export type TidyGroup = { lead: Task; waiting: Task[] };

// Fold each waiting task under the one holding it up, so a list of ten asks for
// as many decisions as there are tasks that can actually move. Only a blocker in
// the SAME list folds anything: a task waiting on something elsewhere stays
// visible, since nothing here would speak for it.
export function foldWaiting(tasks: Task[]): TidyGroup[] {
  const here = new Map(tasks.map((t) => [t.id, t]));
  const leadOf = (task: Task): Task => {
    const seen = new Set([task.id]);
    let lead = task;
    for (;;) {
      const blocker = openBlockers(lead).find((b) => here.has(b.id) && !seen.has(b.id));
      if (!blocker) return lead;
      seen.add(blocker.id);
      lead = here.get(blocker.id)!;
    }
  };
  const groups = new Map<string, TidyGroup>();
  const group = (lead: Task) => {
    if (!groups.has(lead.id)) groups.set(lead.id, { lead, waiting: [] });
    return groups.get(lead.id)!;
  };
  for (const t of tasks) {
    const lead = leadOf(t);
    const g = group(lead);
    if (lead.id !== t.id) g.waiting.push(t);
  }
  return [...groups.values()];
}
