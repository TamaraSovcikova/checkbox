// @vitest-environment happy-dom
// A task's links: both directions shown, every row opens, one control adds any kind.
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Task } from "../../shared/types";
import { ToastProvider } from "../lib/toast";
import { TaskUIContext } from "../lib/ui-context";

const api = vi.hoisted(() => ({
  addDependency: vi.fn(async (_id: string, _other: string) => ({})),
  removeDependency: vi.fn(async () => ({})),
  linkTask: vi.fn(async () => ({})),
  unlinkTask: vi.fn(async () => ({})),
  getTask: vi.fn(async (id: string) => ({ id })),
  searchTasks: vi.fn(async () => [{ id: "chairs", title: "Return the chairs", seq: 7 }]),
  completeTask: vi.fn(async () => ({ ok: true, unblocked: [{ id: "t1", title: "Host dinner" }] })),
}));
vi.mock("../lib/api", async (orig) => ({ ...(await orig<object>()), api }));

import { LinksEditor } from "../components/LinksEditor";
import { SubtaskCards } from "../components/SubtaskCards";

const ref = (id: string, seq: number) => ({ id, title: id, seq, status: "todo" as const });
const task = (over: Partial<Task> = {}) =>
  ({ id: "t1", title: "Host dinner", status: "todo", ...over }) as Task;
const open = vi.fn();
const show = (ui: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <TaskUIContext.Provider value={{ open }}>{ui}</TaskUIContext.Provider>
      </ToastProvider>
    </QueryClientProvider>
  );
beforeEach(() => vi.clearAllMocks());

async function pick(kind: string) {
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  fireEvent.change(screen.getByLabelText("Kind of link"), { target: { value: kind } });
  fireEvent.change(screen.getByLabelText("Find a task"), { target: { value: "chairs" } });
  fireEvent.click(await screen.findByText("Return the chairs"));
}

describe("LinksEditor", () => {
  it("is one button on a task with no links", () => {
    show(<LinksEditor task={task()} />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("shows both directions, and a row opens its task", async () => {
    show(
      <LinksEditor task={task({ depends_on: [ref("invite", 2)], blocks: [ref("photos", 3)] })} />
    );
    expect(screen.getByRole("region", { name: "Blocked by" })).toHaveTextContent("CB-2");
    expect(screen.getByRole("region", { name: "Blocks" })).toHaveTextContent("CB-3");
    fireEvent.click(screen.getByText("photos"));
    await waitFor(() => expect(open).toHaveBeenCalledWith({ id: "photos" }));
  });

  it("writes a block the right way round from either side", async () => {
    show(<LinksEditor task={task()} />);
    await pick("blocks");
    await waitFor(() => expect(api.addDependency).toHaveBeenCalledWith("chairs", "t1"));
    await waitFor(() => screen.getByRole("button", { name: "Link" }));
    await pick("blocked_by");
    await waitFor(() => expect(api.addDependency).toHaveBeenCalledWith("t1", "chairs"));
  });

  it("shows the server's reason when a link is refused", async () => {
    api.addDependency.mockRejectedValueOnce(new Error('400 {"error":"They would wait."}'));
    show(<LinksEditor task={task()} />);
    await pick("blocked_by");
    expect(await screen.findByRole("alert")).toHaveTextContent("They would wait.");
  });

  it("opens the date and the person editors from the same control", () => {
    show(<LinksEditor task={task()} />);
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    const kind = screen.getByLabelText("Kind of link");
    fireEvent.change(kind, { target: { value: "date" } });
    expect(screen.getByText("Blocked until")).toBeInTheDocument();
    fireEvent.change(kind, { target: { value: "person" } });
    expect(screen.getByText("Waiting on")).toBeInTheDocument();
    expect(screen.queryByText("Blocked until")).toBeNull();
  });
});

describe("a subtask that comes first", () => {
  const t = task({ children: [ref("book", 4)] });

  it("blocks the main task at one click", async () => {
    show(<SubtaskCards task={t} />);
    fireEvent.click(screen.getByRole("button", { name: "book: do first" }));
    await waitFor(() => expect(api.addDependency).toHaveBeenCalledWith("t1", "book"));
  });

  it("is listed once, and finishing it offers to plan the main task", async () => {
    const blocked = { ...t, depends_on: [ref("book", 4)] };
    show(
      <>
        <SubtaskCards task={blocked} />
        <LinksEditor task={blocked} />
      </>
    );
    expect(screen.getByText("blocks this task")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Blocked by" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Finish book" }));
    expect(await screen.findByText("Plan for today")).toBeInTheDocument();
  });
});
