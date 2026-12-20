import { useEffect, useState } from "react";
import { format, addDays, nextSaturday } from "date-fns";
import type { Task } from "../../shared/types";
import { api } from "../lib/api";
import { useTaskInvalidate } from "../lib/queries";
import { BlockedIcon } from "../lib/icons";

// The two ways a task can be held up by something that is not a task. Both are
// opened from the one Link control (LinksEditor), which also holds the links to
// other tasks. They stay separate fields because they do different work:
//   • a DATE         suppresses the task until then. Nothing to chase.
//   • a PERSON/event turns into a CHASE nudge once its expected date passes,
//                    because by then the useful action is chasing, not waiting.

// The shared shell, and it holds no state of its own: an editor is visible when
// it has a value, or when the control above opened it. One owner, so "which
// editors are showing" cannot be answered two different ways.
function Collapsible({
  filled,
  forceOpen,
  children,
}: {
  filled: boolean;
  forceOpen: boolean;
  children: React.ReactNode;
}) {
  if (!filled && !forceOpen) return null;
  return <div className="w-full">{children}</div>;
}

// Blocked until a DATE ("wait until next Saturday"). Independent of blockers;
// either one keeps the task blocked.
export function BlockedUntilEditor({
  task,
  forceOpen = false,
}: {
  task: Task;
  forceOpen?: boolean;
}) {
  const invalidate = useTaskInvalidate();
  const [blockedUntil, setBlockedUntil] = useState(task.blocked_until ?? "");
  useEffect(() => setBlockedUntil(task.blocked_until ?? ""), [task]);

  async function setBlock(date: string | null) {
    setBlockedUntil(date ?? "");
    await api.updateTask(task.id, { blocked_until: date });
    invalidate();
  }

  return (
    <Collapsible filled={!!blockedUntil} forceOpen={forceOpen}>
      <span className="flex items-center gap-1.5 text-xs text-muted">
        <BlockedIcon className="h-3.5 w-3.5" /> Blocked until
        {blockedUntil && <span className="text-warning">{blockedUntil}</span>}
      </span>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <input
          type="date"
          value={blockedUntil}
          onChange={(e) => setBlock(e.target.value || null)}
          className="h-8 rounded-md border border-input bg-surface px-2 text-sm text-foreground outline-none focus:border-primary"
        />
        <button
          onClick={() => setBlock(format(nextSaturday(new Date()), "yyyy-MM-dd"))}
          className="rounded-md bg-surface-2 px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-2/70"
        >
          Next Saturday
        </button>
        <button
          onClick={() => setBlock(format(addDays(new Date(), 7), "yyyy-MM-dd"))}
          className="rounded-md bg-surface-2 px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-2/70"
        >
          In a week
        </button>
        {blockedUntil && (
          <button
            onClick={() => setBlock(null)}
            className="rounded-md px-2 py-1 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            Clear
          </button>
        )}
      </div>
    </Collapsible>
  );
}

// Waiting on an EXTERNAL event ("Revolut card arrives"): not a block, the task
// stays visible with a chip; once the expected date passes the chip flips to
// "chase". Blockers wait on tasks, this waits on the world.
export function WaitingOnEditor({
  task,
  forceOpen = false,
}: {
  task: Task;
  forceOpen?: boolean;
}) {
  const invalidate = useTaskInvalidate();
  const [waitingOn, setWaitingOn] = useState(task.waiting_on ?? "");
  const [waitingExpected, setWaitingExpected] = useState(task.waiting_expected ?? "");

  useEffect(() => setWaitingOn(task.waiting_on ?? ""), [task]);
  useEffect(() => setWaitingExpected(task.waiting_expected ?? ""), [task]);

  async function saveWaiting(on: string, expected: string) {
    await api.updateTask(task.id, {
      waiting_on: on.trim() || null,
      waiting_expected: on.trim() ? expected || null : null,
    });
    invalidate();
  }

  return (
    <Collapsible filled={!!task.waiting_on} forceOpen={forceOpen}>
      <span className="flex items-center gap-1.5 text-xs text-muted">
        <BlockedIcon className="h-3.5 w-3.5" /> Waiting on
        {task.waiting_expected && task.waiting_on && (
          <span className="text-warning">by {task.waiting_expected}</span>
        )}
      </span>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <input
          value={waitingOn}
          onChange={(e) => setWaitingOn(e.target.value)}
          onBlur={() => saveWaiting(waitingOn, waitingExpected)}
          placeholder="e.g. Revolut card arrives"
          autoFocus={!task.waiting_on}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-surface px-2 text-sm text-foreground outline-none placeholder:text-subtle focus:border-primary"
        />
        <input
          type="date"
          value={waitingExpected}
          onChange={(e) => {
            setWaitingExpected(e.target.value);
            if (waitingOn.trim()) saveWaiting(waitingOn, e.target.value);
          }}
          title="Expected by"
          className="h-8 rounded-md border border-input bg-surface px-2 text-sm text-foreground outline-none focus:border-primary"
        />
        {(waitingOn || waitingExpected) && (
          <button
            onClick={() => {
              setWaitingOn("");
              setWaitingExpected("");
              saveWaiting("", "");
            }}
            className="rounded-md px-2 py-1 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            Clear
          </button>
        )}
      </div>
    </Collapsible>
  );
}
