// Today's one control: a Filter button holding the filters, the sort and (on the
// list) the grouping. While something is hidden the button says how much, which is
// the only sign of filtering on the page and must never be missing: a task you
// cannot see and are not told about reads as a task you lost.

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { FilterIcon, ICON_SIZE } from "../lib/icons";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import type { MenuChoice } from "./TopBar";
import type { Task } from "../../shared/types";
import { todayStr } from "../lib/utils";
import {
  NO_SELECTION,
  answer,
  matches,
  questions,
  togglePick,
  type TodaySelection,
} from "../lib/today-filter";

function Pill({
  on,
  disabled,
  onClick,
  children,
}: {
  on: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "min-h-7 rounded-md px-2 py-1 text-[13px] leading-none transition-colors disabled:opacity-40",
        on
          ? "bg-primary text-[var(--primary-foreground)]"
          : "bg-surface-2 text-foreground enabled:hover:ring-1 enabled:hover:ring-subtle"
      )}
    >
      {children}
    </button>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-xs font-medium text-muted">{label}</h3>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </section>
  );
}

export function TodayFilter({
  tasks,
  areas,
  selection,
  onChange,
  sort,
  group,
}: {
  tasks: Task[];
  areas: { id: string; name: string }[];
  selection: TodaySelection;
  onChange: (s: TodaySelection) => void;
  sort: MenuChoice[];
  group?: MenuChoice[];
}) {
  const today = todayStr();
  const shown = tasks.filter((t) => matches(t, selection, today)).length;
  const hidden = tasks.length - shown;
  const filtering = Object.values(selection).some((v) => v.length > 0);
  const choices = (label: string, items: MenuChoice[]) => (
    <Section label={label}>
      {items.map((c) => (
        <Pill key={c.label} on={!!c.active} onClick={c.onSelect}>
          {c.label}
        </Pill>
      ))}
    </Section>
  );
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={hidden > 0 ? `Filter, ${hidden} hidden` : "Filter"}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-medium transition-colors hover:bg-surface-2 hover:text-foreground data-[state=open]:bg-surface-2 sm:px-2.5",
            filtering ? "text-primary" : "text-muted"
          )}
        >
          <FilterIcon className={ICON_SIZE} />
          {hidden > 0 ? `${hidden} hidden` : "Filter"}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={12}
        aria-label="Filter and sort"
        className="max-h-[var(--radix-popover-content-available-height)] w-[21rem] max-w-[calc(100vw-1.5rem)] space-y-3.5 overflow-y-auto p-3.5"
      >
        {questions(tasks, areas).map(({ dim, label, options }) => (
          <Section key={dim} label={label}>
            {options.map((o) => {
              const n = tasks.filter(
                (t) => matches(t, selection, today, dim) && answer(t, dim, today) === o.id
              ).length;
              const on = selection[dim].includes(o.id);
              return (
                <Pill
                  key={o.id}
                  on={on}
                  disabled={n === 0 && !on}
                  onClick={() => onChange(togglePick(selection, { dim, label, options }, o.id))}
                >
                  {o.label} <span className={on ? undefined : "text-muted"}>{n}</span>
                </Pill>
              );
            })}
          </Section>
        ))}
        <div className="space-y-3.5 border-t border-border pt-3">
          {choices("Sort", sort)}
          {group && choices("Group", group)}
        </div>
        <div className="flex justify-between text-[13px] text-muted">
          <span>
            Showing {shown} of {tasks.length}
          </span>
          {filtering && (
            <button
              type="button"
              onClick={() => onChange(NO_SELECTION)}
              className="text-primary-hover underline underline-offset-2 hover:text-foreground"
            >
              Clear filters
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
