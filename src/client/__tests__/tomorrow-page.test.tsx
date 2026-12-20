// @vitest-environment happy-dom
// Tomorrow: the day's own tasks, and the tidy of what is still open today.
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { addDaysIso } from "../../shared/tz";
import type { Task } from "../../shared/types";
import { ToastProvider } from "../lib/toast";
import { TaskUIContext } from "../lib/ui-context";
import { todayStr } from "../lib/utils";

const T = todayStr();
const TMR = addDaysIso(T, 1);
const task = (id: string, over: Partial<Task> = {}) =>
  ({ id, title: id, status: "todo", priority: 2, due_date: null, planned_date: null, ...over }) as Task;
const hall = task("Book the hall", { due_date: addDaysIso(T, -2) });
const invites = task("Send the invitations", {
  planned_date: T,
  depends_on: [{ id: hall.id, title: hall.id, status: "todo", seq: 1 }] as Task["depends_on"],
});
const plants = task("Water the plants", { due_date: T });

const db = vi.hoisted(() => ({ today: [] as unknown[], tomorrow: [] as unknown[], events: [] as unknown[] }));
const api = vi.hoisted(() => ({
  view: vi.fn(async (n: string) => (n === "tomorrow" ? db.tomorrow : db.today)),
  updateTask: vi.fn(async (_id: string, _body: object) => ({})),
  completeTask: vi.fn(async () => ({ ok: true })),
  calendarStatus: vi.fn(async () => ({ connected: true })),
  calendarEvents: vi.fn(async () => db.events),
  listAreas: vi.fn(async () => []),
  listProjects: vi.fn(async () => []),
  listLabels: vi.fn(async () => []),
}));
vi.mock("../lib/api", async (orig) => {
  const real = await orig<{ api: object }>();
  return { ...real, api: { ...real.api, ...api } };
});

import { TomorrowPage } from "../TomorrowPage";

beforeEach(() => {
  vi.clearAllMocks();
  db.today = [hall, invites, plants];
  const ev = (title: string, start: string, end: string, over = {}) =>
    ({ id: title, title, start, end, all_day: false, is_checkbox_owned: false, ...over });
  db.events = [
    ev("Dentist", `${TMR}T09:00:00`, `${TMR}T09:30:00`),
    ev("Holiday", TMR, addDaysIso(T, 2), { all_day: true }),
    ev("Own task entry", TMR, addDaysIso(T, 2), { all_day: true, is_checkbox_owned: true }),
    ev("Tonight", `${T}T20:00:00`, `${T}T21:00:00`),
  ];
  db.tomorrow = [task("Pack the bags", { due_date: TMR })];
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <TaskUIContext.Provider value={{ open: vi.fn() }}>
          <MemoryRouter>
            <TomorrowPage />
          </MemoryRouter>
        </TaskUIContext.Provider>
      </ToastProvider>
    </QueryClientProvider>
  );
});
const tidy = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "3 still open today" }));
  return within(screen.getByRole("list", { name: "Still open today" }));
};
const rowOf = (name: string) => within(screen.getByRole("button", { name }).closest("li")!);

describe("TomorrowPage", () => {
  it("links back to Today and pulls a task forward", async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Do today" }));
    expect(screen.getByRole("link", { name: "Today" })).toHaveAttribute("href", "/today");
    await waitFor(() =>
      expect(api.updateTask).toHaveBeenCalledWith("Pack the bags", { planned_date: T })
    );
  });

  it("moves the waiting task along with the one it waits for, and undoes both", async () => {
    const list = await tidy();
    expect(list.queryByRole("button", { name: "Send the invitations" })).toBeNull();
    fireEvent.click(rowOf("Book the hall").getByRole("button", { name: "Tomorrow" }));
    expect(await list.findByText("Moved to tomorrow")).toBeInTheDocument();
    expect(api.updateTask.mock.calls).toEqual([
      ["Book the hall", { planned_date: TMR, snoozed_until: TMR }],
      ["Send the invitations", { planned_date: TMR }],
    ]);
    expect(screen.getByRole("button", { name: "1 still open today" })).toBeInTheDocument();
    api.updateTask.mockClear();
    fireEvent.click(list.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: "3 still open today" })).toBeInTheDocument();
    expect(api.updateTask.mock.calls).toEqual([
      ["Book the hall", { planned_date: null, snoozed_until: null }],
      ["Send the invitations", { planned_date: T }],
    ]);
  });

  it("lists that day's events and leaves out the app's own", async () => {
    expect(await screen.findByText("09:00 to 09:30")).toBeInTheDocument();
    expect(screen.getByText("Holiday")).toBeInTheDocument();
    expect(screen.queryByText("Own task entry")).toBeNull();
    expect(screen.queryByText("Tonight")).toBeNull();
  });

  it("offers other days, and parks", async () => {
    const list = await tidy();
    fireEvent.click(rowOf("Water the plants").getByRole("button", { name: "Another day" }));
    fireEvent.change(list.getByLabelText("Any date"), { target: { value: addDaysIso(T, 30) } });
    fireEvent.click(list.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(api.updateTask).toHaveBeenCalledWith("Water the plants", {
        planned_date: addDaysIso(T, 30),
        snoozed_until: addDaysIso(T, 30),
      })
    );
    fireEvent.click(rowOf("Book the hall").getByRole("button", { name: "Park" }));
    expect(await list.findByText("Parked")).toBeInTheDocument();
  });

  it("says so when a move could not be saved, and keeps the task to decide", async () => {
    api.updateTask.mockRejectedValueOnce(new Error("offline"));
    await tidy();
    fireEvent.click(rowOf("Water the plants").getByRole("button", { name: "Tomorrow" }));
    expect(await screen.findByText(/Could not save all of that/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "3 still open today" })).toBeInTheDocument();
  });
});
