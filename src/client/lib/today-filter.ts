// The questions Today's Filter button asks of a task.
//
// Every question gives every task exactly ONE answer, so the counts add up and no
// task can fall between two pills. Picking answers narrows: several answers to one
// question widen each other (P1 or P2), different questions combine (overdue AND
// not blocked), nothing picked means everything.

import type { Task } from "../../shared/types";
import { openUnlocks } from "../../shared/flow";
import { isBlocked } from "./blocked";

export type FilterDim = "date" | "blocked" | "priority" | "area";
export type TodaySelection = Record<FilterDim, string[]>;
export type FilterOption = { id: string; label: string };
export type FilterQuestion = { dim: FilterDim; label: string; options: FilterOption[] };

export const NO_SELECTION: TodaySelection = { date: [], blocked: [], priority: [], area: [] };
export const NOT_BLOCKED = "no";

const DATES: FilterOption[] = [
  { id: "overdue", label: "Overdue" },
  { id: "today", label: "Today" },
  { id: "later", label: "Later" },
  { id: "none", label: "No date" },
];

export function answer(task: Task, dim: FilterDim, today: string): string {
  switch (dim) {
    case "date":
      if (!task.due_date) return "none";
      return task.due_date < today ? "overdue" : task.due_date === today ? "today" : "later";
    case "blocked":
      return isBlocked(task, today) ? "yes" : NOT_BLOCKED;
    case "priority":
      return `p${task.priority}`;
    case "area":
      return task.area_id ?? "none";
  }
}

const DIMS: FilterDim[] = ["date", "blocked", "priority", "area"];

// `skip` leaves one question out, which is how a pill counts what picking it would
// show given everything else that is picked.
export function matches(task: Task, sel: TodaySelection, today: string, skip?: FilterDim): boolean {
  return DIMS.every(
    (d) => d === skip || sel[d].length === 0 || sel[d].includes(answer(task, d, today))
  );
}

// Only areas with a task in the list are offered: the rest could never match.
export function questions(
  tasks: Task[],
  areas: { id: string; name: string }[]
): FilterQuestion[] {
  const used = new Set(tasks.map((t) => t.area_id ?? "none"));
  return [
    { dim: "date", label: "Date", options: DATES },
    {
      dim: "blocked",
      label: "Blocked",
      options: [
        { id: NOT_BLOCKED, label: "Not blocked" },
        { id: "yes", label: "Blocked" },
      ],
    },
    {
      dim: "priority",
      label: "Priority",
      options: [1, 2, 3, 4].map((p) => ({ id: `p${p}`, label: `P${p}` })),
    },
    {
      dim: "area",
      label: "Area",
      options: [
        ...areas.filter((a) => used.has(a.id)).map((a) => ({ id: a.id, label: a.name })),
        ...(used.has("none") ? [{ id: "none", label: "No area" }] : []),
      ],
    },
  ];
}

// Picking every answer asks for everything, which is the same as picking none, so
// the section clears rather than sitting there lit and doing nothing.
export function togglePick(
  sel: TodaySelection,
  { dim, options }: FilterQuestion,
  id: string
): TodaySelection {
  const cur = sel[dim];
  const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  const all = options.every((o) => next.includes(o.id));
  return { ...sel, [dim]: all && options.length > 1 ? [] : next };
}

// A task in a project takes the project's area when it has none of its own, which
// is how its card is coloured and labelled.
export function withArea(
  tasks: Task[],
  projects: { id: string; area_id?: string | null }[]
): Task[] {
  const areaOf = new Map(projects.map((p) => [p.id, p.area_id ?? null]));
  return tasks.map((t) =>
    t.area_id || !t.project_id ? t : { ...t, area_id: areaOf.get(t.project_id) ?? null }
  );
}

// What finishing a task opens up, most first; priority settles a tie.
export const byUnlocks = (a: Task, b: Task): number =>
  openUnlocks(b).length - openUnlocks(a).length || a.priority - b.priority;
