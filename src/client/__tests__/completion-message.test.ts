// What the toast says. Completing a blocker names what it freed; planning it for
// today is the toast's button, so the words must not claim it already happened.

import { describe, it, expect } from "vitest";
import { completedMessage } from "../lib/completion";

describe("completedMessage", () => {
  it("is plain when nothing was unblocked", () => {
    expect(completedMessage({ recurrence: null })).toBe("Completed");
  });

  it("explains a recurring task's calm rather than looking broken", () => {
    expect(completedMessage({ recurrence: "daily" })).toBe(
      "Done for today · repeats tomorrow morning"
    );
  });

  it("NAMES the single task it freed", () => {
    expect(
      completedMessage(
        { recurrence: null },
        { unblocked: [{ id: "a", title: "Send the invoice" }] }
      )
    ).toBe('Completed · "Send the invoice" is now unblocked');
  });

  it("counts rather than listing, past one: a toast is not a list", () => {
    expect(
      completedMessage(
        { recurrence: null },
        {
          unblocked: [
            { id: "a", title: "A" },
            { id: "b", title: "B" },
            { id: "c", title: "C" },
          ],
        }
      )
    ).toBe("Completed · 3 tasks are now unblocked");
  });

  it("stacks with the recurring wording rather than replacing it", () => {
    expect(
      completedMessage(
        { recurrence: "weekly" },
        { unblocked: [{ id: "a", title: "A" }] }
      )
    ).toBe(
      'Done for today · repeats tomorrow morning · "A" is now unblocked'
    );
  });

  it("treats an empty list as nothing happened", () => {
    expect(completedMessage({ recurrence: null }, { unblocked: [] })).toBe(
      "Completed"
    );
  });
});
