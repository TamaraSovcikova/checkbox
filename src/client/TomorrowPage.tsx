// The other half of Today: what tomorrow brings, and what is still open today.
//
// The two are kept apart on purpose. Run together they would be today's list over
// again with a couple of new rows lost in it.

import { useRef, useState, type ReactNode } from "react";
import { format, parseISO } from "date-fns";
import type { CalendarEvent, Subtask, Task } from "../shared/types";
import { addDaysIso } from "../shared/tz";
import { api } from "./lib/api";
import {
  useCalendarRange,
  useCalendarStatus,
  useCompleteTask,
  useTaskInvalidate,
  useToggleSubtask,
  useView,
} from "./lib/queries";
import { foldWaiting, type TidyGroup } from "./lib/tidy";
import { joinTodayBody, moveToDayBody, undoLeaveTodayBody } from "./lib/today";
import { useCompletedToast } from "./lib/completion";
import { useCompleteGuard } from "./lib/use-complete-guard";
import { useTaskUI } from "./lib/ui-context";
import { useToast } from "./lib/toast";
import { PRIORITY_VAR } from "./lib/colors";
import { ChevronRightIcon, ICON_SIZE, TodayIcon } from "./lib/icons";
import { cn, todayStr } from "./lib/utils";
import { DaySwitch } from "./components/DaySwitch";
import { Header } from "./components/PageHeader";
import { QuickCapture } from "./components/QuickCapture";
import { TaskMeta } from "./components/TaskMeta";

const dayLabel = (day: string) => format(parseISO(day), "EEE d MMM");

const PILL =
  "min-h-7 whitespace-nowrap rounded-md bg-surface-2 px-2.5 py-1 text-[13px] leading-none text-foreground transition-shadow hover:ring-1 hover:ring-subtle aria-expanded:ring-1 aria-expanded:ring-subtle disabled:opacity-50";

function Tick({ label, color, onClick, small }: {
  label: string;
  color?: string;
  onClick: () => void;
  small?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={`Complete ${label}`}
      onClick={onClick}
      style={{ borderColor: color }}
      className={cn(
        "relative mt-0.5 shrink-0 rounded-full border transition-colors before:absolute before:-inset-1.5 before:content-[''] hover:border-primary hover:bg-primary/20",
        small ? "h-3.5 w-3.5" : "h-4 w-4"
      )}
    />
  );
}

function Row({ task, tick, quiet, under, children }: {
  task: Task;
  tick?: () => void;
  quiet?: boolean;
  under?: ReactNode;
  children?: ReactNode;
}) {
  const { open } = useTaskUI();
  return (
    <li className="flex flex-wrap items-start gap-x-2.5 gap-y-2 border-b border-border px-1 py-2.5 sm:flex-nowrap">
      {tick ? (
        <Tick label={task.title} color={PRIORITY_VAR[task.priority]} onClick={tick} />
      ) : (
        <span className="w-4 shrink-0" />
      )}
      {/* Leaves room for the circle, so on a phone the buttons take the next line. */}
      <div className="min-w-0 basis-[calc(100%-2rem)] sm:flex-1 sm:basis-0">
        <button
          type="button"
          onClick={() => open(task)}
          className={cn(
            "block w-full text-left text-sm leading-snug hover:underline",
            quiet ? "text-muted" : "text-foreground"
          )}
        >
          {task.title}
        </button>
        <TaskMeta task={task} hideDueSubs />
        {under}
      </div>
      {children && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-[1.625rem] text-[13px] text-muted sm:pl-0">
          {children}
        </div>
      )}
    </li>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className="mb-1 px-1 text-[13px] font-semibold text-muted">{title}</h2>
      {children}
    </section>
  );
}

function DayEvents({ day }: { day: string }) {
  const { data: status } = useCalendarStatus();
  const { data = [], isSuccess } = useCalendarRange(day, addDaysIso(day, 1));
  if (!status?.connected || !isSuccess) return null;
  // The app's own entries are tasks, and those are listed below.
  const events = data
    .filter((e: CalendarEvent) => !e.is_checkbox_owned)
    .filter((e) =>
      e.all_day
        ? e.start.slice(0, 10) <= day && (e.end.slice(0, 10) > day || e.start.slice(0, 10) === day)
        : format(new Date(e.start), "yyyy-MM-dd") === day
    )
    .sort((a, b) => Number(b.all_day) - Number(a.all_day) || a.start.localeCompare(b.start));
  const time = (iso: string) => format(new Date(iso), "HH:mm");
  return (
    <Section title="Calendar">
      {events.length === 0 && <p className="px-1 py-1 text-sm text-subtle">Nothing in the calendar.</p>}
      <ul>
        {events.map((e) => (
          <li key={e.id} className="flex gap-3 px-1 py-1 text-sm">
            <span className="w-24 shrink-0 tabular-nums text-muted">
              {e.all_day ? "All day" : `${time(e.start)} to ${time(e.end)}`}
            </span>
            <span className="min-w-0">{e.title || "Untitled"}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

type Decision = TidyGroup & { said: string; undo: () => Promise<boolean> };

export function TomorrowPage() {
  const today = todayStr();
  const day = addDaysIso(today, 1);
  const tomorrow = useView("tomorrow");
  const current = useView("today");
  const { toast } = useToast();
  const invalidate = useTaskInvalidate();
  const complete = useCompleteTask();
  const toggleStep = useToggleSubtask();
  const completedToast = useCompletedToast();
  const { guard, dialog } = useCompleteGuard();

  const [openTidy, setOpenTidy] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // What was decided on this visit, by lead task. Those rows stay where they
  // were, with an Undo, instead of the list jumping under the pointer.
  const [decided, setDecided] = useState<Record<string, Decision>>({});
  const order = useRef<string[]>([]);

  const dayTasks = tomorrow.data ?? [];
  const todayTasks = current.data ?? [];
  const onToday = new Set(todayTasks.map((t) => t.id));
  const onDay = new Set(dayTasks.map((t) => t.id));
  const settled = new Set(
    Object.values(decided).flatMap((d) => [d.lead, ...d.waiting].map((t) => t.id))
  );
  // Already listed above when tomorrow has its own claim on it.
  const left = todayTasks.filter((t) => !onDay.has(t.id) && !settled.has(t.id));
  const groups: TidyGroup[] = [...foldWaiting(left), ...Object.values(decided)];
  for (const g of groups) if (!order.current.includes(g.lead.id)) order.current.push(g.lead.id);
  groups.sort((a, b) => order.current.indexOf(a.lead.id) - order.current.indexOf(b.lead.id));

  // Every write here covers one or more tasks, and must land as a whole or be
  // reported: refresh either way, so the page shows what was really saved.
  async function save(writes: { id: string; body: Record<string, unknown> }[]) {
    setBusy(true);
    const results = await Promise.allSettled(writes.map((w) => api.updateTask(w.id, w.body)));
    setBusy(false);
    invalidate();
    const ok = results.every((r) => r.status === "fulfilled");
    if (!ok) toast("Could not save all of that. Check the list and try again.");
    return ok;
  }

  const forget = (id: string) =>
    setDecided(({ [id]: _, ...rest }) => rest);

  async function decide(group: TidyGroup, said: string, bodyFor: (t: Task) => Record<string, unknown>) {
    const writes = [group.lead, ...group.waiting].map((t) => ({ t, body: bodyFor(t) }));
    setPicking(null);
    if (!(await save(writes.map(({ t, body }) => ({ id: t.id, body }))))) return;
    const back = writes.map(({ t, body }) => ({ id: t.id, body: undoLeaveTodayBody(t, body) }));
    setDecided((d) => ({ ...d, [group.lead.id]: { ...group, said, undo: () => save(back) } }));
  }

  function move(group: TidyGroup, to: string) {
    const { due_date: due } = group.lead;
    const where = to === day ? "Moved to tomorrow" : `Moved to ${dayLabel(to)}`;
    // Today still lists a task on its deadline, so say when that comes first.
    const early = due && due > today && due < to ? `, back on its deadline ${dayLabel(due)}` : "";
    decide(group, where + early, (t) => moveToDayBody(t, today, to));
  }

  const finish = (task: Task, after?: (undo: () => Promise<boolean>) => void, undone?: () => void) =>
    guard(task, async () => {
      const res = await complete.mutateAsync({ id: task.id, done: true });
      const undo = async () => {
        await complete.mutateAsync({ id: task.id, done: false });
        undone?.();
        return true;
      };
      after?.(undo);
      completedToast(task, res, undo);
    });

  async function doToday(task: Task) {
    const body = joinTodayBody(task, today);
    if (await save([{ id: task.id, body }]))
      toast("Moved to Today", () => save([{ id: task.id, body: undoLeaveTodayBody(task, body) }]));
  }

  const steps = (task: Task): Subtask[] =>
    (task.subtasks ?? []).filter((s) => !s.done && s.due_date === day);

  const ready = tomorrow.isSuccess && current.isSuccess;
  return (
    <div>
      <Header
        title="Tomorrow"
        heading={<DaySwitch day="tomorrow" />}
        icon={<TodayIcon className={ICON_SIZE} />}
        actions={<span className="text-sm text-muted">{format(parseISO(day), "EEEE d MMMM")}</span>}
        below={<QuickCapture defaultPlannedDate={day} label="Add a task for tomorrow" />}
      />
      {/* Room under the last row for the phone's + button. */}
      <div className="max-w-3xl pb-24 md:pb-6">
        <DayEvents day={day} />
        {tomorrow.isError || current.isError ? (
          <p className="px-1 text-sm text-subtle">Could not load your tasks. Reload to try again.</p>
        ) : !ready ? (
          <p className="px-1 text-sm text-subtle">Loading…</p>
        ) : (
          <>
            <Section title="Tasks">
              {dayTasks.length === 0 && (
                <p className="px-1 py-1 text-sm text-subtle">Nothing set for tomorrow yet.</p>
              )}
              <ul>
                {foldWaiting(dayTasks).map(({ lead: t, waiting }) => (
                  <Row
                    key={t.id}
                    task={t}
                    tick={() => finish(t)}
                    under={
                      <>
                        {steps(t).map((s) => (
                          <div key={s.id} className="mt-1.5 flex items-start gap-2 text-[13px]">
                            <Tick
                              small
                              label={s.title}
                              onClick={() =>
                                toggleStep.mutate({ taskId: t.id, subId: s.id, done: true })
                              }
                            />
                            <span>{s.title}</span>
                          </div>
                        ))}
                        <Waiting tasks={waiting} say="after this" />
                      </>
                    }
                  >
                    {onToday.has(t.id) ? (
                      "Also on Today"
                    ) : settled.has(t.id) ? null : (
                      <button type="button" className={PILL} disabled={busy} onClick={() => doToday(t)}>
                        Do today
                      </button>
                    )}
                  </Row>
                ))}
              </ul>
            </Section>

            <button
              type="button"
              aria-expanded={openTidy}
              onClick={() => setOpenTidy((o) => !o)}
              className="flex w-full items-center gap-1.5 border-y border-border px-1 py-2.5 text-left text-sm font-medium transition-colors hover:bg-surface-2/50"
            >
              <ChevronRightIcon
                className={cn("h-3.5 w-3.5 text-muted transition-transform", openTidy && "rotate-90")}
              />
              {left.length ? `${left.length} still open today` : "Nothing left open today"}
            </button>
            {openTidy && (
              <ul aria-label="Still open today">
                {groups.map((g) => {
                  const { lead } = g;
                  const was = decided[lead.id];
                  if (was)
                    return (
                      <Row key={lead.id} task={lead} quiet under={<Waiting tasks={g.waiting} say="went with it" />}>
                        <span>{was.said}</span>
                        <button
                          type="button"
                          disabled={busy}
                          className="text-primary-hover underline underline-offset-2 hover:text-foreground"
                          onClick={async () => (await was.undo()) && forget(lead.id)}
                        >
                          Undo
                        </button>
                      </Row>
                    );
                  return (
                    <Row
                      key={lead.id}
                      task={lead}
                      tick={() =>
                        finish(
                          lead,
                          // Alone: finishing it frees the waiting ones to be decided.
                          (undo) =>
                            setDecided((d) => ({ ...d, [lead.id]: { lead, waiting: [], said: "Done", undo } })),
                          () => forget(lead.id)
                        )
                      }
                      under={
                        <>
                          <Waiting tasks={g.waiting} say="go with it" />
                          {picking === lead.id && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {[2, 3, 4, 5, 6, 7].map((n) => addDaysIso(today, n)).map((d) => (
                                <button key={d} type="button" className={PILL} disabled={busy} onClick={() => move(g, d)}>
                                  {dayLabel(d)}
                                </button>
                              ))}
                              <DatePick min={day} onPick={(d) => move(g, d)} />
                            </div>
                          )}
                        </>
                      }
                    >
                      <button type="button" className={PILL} disabled={busy} onClick={() => move(g, day)}>
                        Tomorrow
                      </button>
                      <button
                        type="button"
                        className={PILL}
                        aria-expanded={picking === lead.id}
                        onClick={() => setPicking((p) => (p === lead.id ? null : lead.id))}
                      >
                        Another day
                      </button>
                      <button
                        type="button"
                        className={PILL}
                        disabled={busy}
                        title="Set aside. It leaves every list, and comes up again in 30 days."
                        onClick={() => {
                          const at = new Date().toISOString();
                          decide(g, "Parked", () => ({ parked_at: at }));
                        }}
                      >
                        Park
                      </button>
                    </Row>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
      {dialog}
    </div>
  );
}

function Waiting({ tasks, say }: { tasks: Task[]; say: string }) {
  if (!tasks.length) return null;
  return (
    <p className="mt-1 text-xs text-muted" title={tasks.map((t) => t.title).join("\n")}>
      {tasks.length} waiting {tasks.length === 1 ? "task" : "tasks"} {say}
    </p>
  );
}

// Applied with a button: a date field reports a half-typed year as a real date.
function DatePick({ min, onPick }: { min: string; onPick: (day: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      className="flex gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (value >= min) onPick(value);
      }}
    >
      <input
        type="date"
        aria-label="Any date"
        min={min}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="h-7 rounded-md border border-input bg-surface px-2 text-[13px] text-foreground outline-none focus:border-primary"
      />
      {value >= min && (
        <button type="submit" className={PILL}>
          Move
        </button>
      )}
    </form>
  );
}
