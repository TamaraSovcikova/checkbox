// "What does finishing this open up?", answered on the page itself.
//
// Clicking a card's "unlocks 3" outlines those three and fades the rest; clicking
// "blocked by 1" does the reverse. The bar at the foot of the screen names the
// tasks, jumps to each, and says when one is hidden by a filter or is not on this
// page at all, because a highlight that silently skips a card is a wrong answer.
//
// Lists outside a provider get null and their chips stay plain text.

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { Task, TaskRef } from "../../shared/types";
import { openUnlocks } from "../../shared/flow";
import { taskCode } from "../../shared/taskCode";
import { openBlockers } from "./blocked";
import { api } from "./api";
import { useTaskUI } from "./ui-context";

export type HighlightKind = "unlocks" | "blockers";
type Picked = { id: string; kind: HighlightKind };

const HighlightContext = createContext<{
  picked: Picked | null;
  linked: Set<string>;
  toggle: (p: Picked) => void;
} | null>(null);

export const useHighlight = () => useContext(HighlightContext);

// Last in a card's class list, so it wins over the tones that fade far-off work.
export function useHighlightTone(taskId: string): string | false {
  const h = useHighlight();
  if (!h?.picked) return false;
  if (h.picked.id === taskId) return "opacity-100 ring-2 ring-foreground";
  return h.linked.has(taskId) ? "opacity-100 ring-2 ring-primary" : "opacity-30";
}

const name = (t: TaskRef) => (t.seq ? taskCode(t.seq) : t.title);

export function HighlightProvider({
  shown,
  all,
  onShowAll,
  children,
}: {
  shown: Task[]; // on screen after filtering
  all: Task[]; // everything this page holds
  onShowAll: () => void;
  children: ReactNode;
}) {
  const { open } = useTaskUI();
  const [wanted, setWanted] = useState<Picked | null>(null);
  // Derived, so finishing or filtering out the card ends its highlight with it.
  const source = wanted ? shown.find((t) => t.id === wanted.id) : undefined;
  const refs: TaskRef[] = !source
    ? []
    : wanted!.kind === "unlocks"
      ? openUnlocks(source)
      : openBlockers(source);
  const picked = refs.length ? wanted : null;

  const active = picked != null;
  useEffect(() => {
    if (!active) return;
    // Open ones only: a closed panel stays in the page while it fades out.
    const busy = () =>
      document.querySelector('[role="dialog"][data-state="open"]') != null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy()) setWanted(null);
    };
    const onClick = (e: MouseEvent) => {
      const el = e.target as Element;
      if (busy() || el.closest("[data-task-id],[data-highlight-bar],button,a,input")) return;
      setWanted(null);
    };
    // Capture: a dialog closing on this same Escape is still in the page here.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("click", onClick);
    };
  }, [active]);

  const has = (list: Task[], r: TaskRef) => list.some((t) => t.id === r.id);
  const here = refs.filter((r) => has(shown, r));
  const hidden = refs.filter((r) => !has(shown, r) && has(all, r));
  const away = refs.filter((r) => !has(all, r));
  const link = "text-primary-hover underline underline-offset-2 hover:text-foreground";

  const names = (list: TaskRef[], onPick: (r: TaskRef) => void) =>
    list.map((r, i) => (
      <span key={r.id}>
        {i > 0 && ", "}
        <button type="button" title={r.title} className={link} onClick={() => onPick(r)}>
          {name(r)}
        </button>
      </span>
    ));

  return (
    <HighlightContext.Provider
      value={{
        picked,
        linked: new Set(refs.map((r) => r.id)),
        toggle: (p) =>
          setWanted((cur) => (cur?.id === p.id && cur.kind === p.kind ? null : p)),
      }}
    >
      {children}
      {picked && source && (
        <div
          data-highlight-bar
          role="status"
          // Clear of the phone's round add button, which sits in the bottom corner.
          className="fixed bottom-24 left-1/2 z-30 flex w-max max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-wrap gap-x-4 md:bottom-4 gap-y-1 rounded-xl border border-border bg-surface-2 px-4 py-2.5 text-sm text-muted shadow-lg"
        >
          <span>
            <strong className="font-semibold text-foreground">{name(source)}</strong>{" "}
            {picked.kind === "unlocks" ? "unlocks" : "is waiting for"} {refs.length}
            {here.length > 0 && ": "}
            {names(here, (r) =>
              document
                .querySelector(`[data-task-id="${CSS.escape(r.id)}"]`)
                ?.scrollIntoView({ block: "center", behavior: "smooth" })
            )}
          </span>
          {hidden.length > 0 && (
            <span>
              Hidden by your filter: {hidden.map(name).join(", ")}{" "}
              <button type="button" className={link} onClick={onShowAll}>
                Show {hidden.length === 1 ? "it" : "them"}
              </button>
            </span>
          )}
          {away.length > 0 && (
            <span>
              Not on this page: {names(away, async (r) => open(await api.getTask(r.id)))}
            </span>
          )}
          <button type="button" className={link} onClick={() => setWanted(null)}>
            Clear highlight
          </button>
        </div>
      )}
    </HighlightContext.Provider>
  );
}
