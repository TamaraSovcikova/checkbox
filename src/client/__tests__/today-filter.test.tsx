// @vitest-environment happy-dom
// Today's Filter button and the unlocks / blocked highlight.
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import {
  NO_SELECTION,
  answer,
  byUnlocks,
  matches,
  questions,
  togglePick,
  withArea,
} from "../lib/today-filter";
import { TodayFilter } from "../components/TodayFilter";
import { HighlightProvider, useHighlight, useHighlightTone } from "../lib/highlight";
import type { Task } from "../../shared/types";

const T = "2026-07-15";
const task = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, title: id, status: "todo", priority: 2, due_date: null, area_id: null, ...over }) as Task;
const ref = (id: string, seq: number) => ({ id, title: id, seq, status: "todo" as const });

const cake = task("cake", { seq: 1, blocks: [ref("party", 2), ref("photos", 3)], due_date: "2026-07-10" });
const party = task("party", { seq: 2, depends_on: [ref("cake", 1)], priority: 1, area_id: "home" });
const all = [party, cake, task("post", { due_date: T })];

describe("the filter's questions", () => {
  it("give every task exactly one answer to each", () => {
    for (const q of questions(all, [{ id: "home", name: "Home" }, { id: "x", name: "Unused" }])) {
      for (const t of all)
        expect(q.options.filter((o) => o.id === answer(t, q.dim, T))).toHaveLength(1);
      expect(q.options.map((o) => o.label)).not.toContain("Unused");
    }
  });
  it("widen within a question and narrow across them", () => {
    const ids = (sel: object) =>
      all.filter((t) => matches(t, { ...NO_SELECTION, ...sel }, T)).map((t) => t.id);
    expect(ids({})).toHaveLength(3);
    expect(ids({ blocked: ["no"] })).toEqual(["cake", "post"]);
    expect(ids({ date: ["overdue", "today"] })).toEqual(["cake", "post"]);
    expect(ids({ date: ["overdue"], blocked: ["yes"] })).toEqual([]);
  });
  it("clear a section once everything in it is picked", () => {
    const blocked = questions(all, []).find((q) => q.dim === "blocked")!;
    const one = togglePick(NO_SELECTION, blocked, "no");
    expect(one.blocked).toEqual(["no"]);
    expect(togglePick(one, blocked, "yes").blocked).toEqual([]);
  });
  it("take the project's area when the task has none", () => {
    const [t] = withArea([task("paint", { project_id: "flat" })], [{ id: "flat", area_id: "home" }]);
    expect(t.area_id).toBe("home");
  });
  it("sort what unlocks the most first", () => {
    expect([...all].sort(byUnlocks)[0].id).toBe("cake");
  });
});

it("the button says how many tasks it is hiding, and clears", () => {
  function Page() {
    const [sel, setSel] = useState(NO_SELECTION);
    return <TodayFilter tasks={all} areas={[]} selection={sel} onChange={setSel} sort={[]} />;
  }
  render(<Page />);
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
  fireEvent.click(screen.getByRole("button", { name: /^Not blocked/ }));
  expect(screen.getByLabelText("Filter, 1 hidden")).toHaveTextContent("1 hidden");
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByLabelText("Filter")).toBeInTheDocument();
});

function Card({ t }: { t: Task }) {
  const h = useHighlight()!;
  return (
    <div data-task-id={t.id} data-testid={t.id} className={useHighlightTone(t.id) || ""}>
      <button onClick={() => h.toggle({ id: t.id, kind: "unlocks" })}>chip {t.id}</button>
    </div>
  );
}

describe("the highlight", () => {
  const show = (shown: Task[], onShowAll = vi.fn()) => {
    render(
      <HighlightProvider shown={shown} all={all} onShowAll={onShowAll}>
        {shown.map((t) => (
          <Card key={t.id} t={t} />
        ))}
      </HighlightProvider>
    );
    fireEvent.click(screen.getByText("chip cake"));
    return onShowAll;
  };
  it("outlines what is unlocked, fades the rest, and names what is not on the page", () => {
    show(all);
    expect(screen.getByTestId("party").className).toContain("ring-primary");
    expect(screen.getByTestId("post").className).toContain("opacity-30");
    expect(screen.getByRole("status")).toHaveTextContent("CB-1 unlocks 2: CB-2");
    expect(screen.getByRole("status")).toHaveTextContent("Not on this page: CB-3");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByTestId("post").className).toBe("");
  });
  it("names a task its own filter hides and offers to show it", () => {
    const onShowAll = show(all.filter((t) => t.id !== "party"));
    expect(screen.getByRole("status")).toHaveTextContent("Hidden by your filter: CB-2");
    fireEvent.click(screen.getByRole("button", { name: "Show it" }));
    expect(onShowAll).toHaveBeenCalled();
  });
});
