import { describe, it, expect } from "vitest";
import { linesFromText, cleanLine, modeOf, lineToTaskNotes } from "../src/shared/lists";

describe("list rules", () => {
  it("reads bullets, numbers, checkboxes and headings", () => {
    expect(linesFromText("Plain row\n* star\n+ plus\n3) three\n- [X] done\n# Group\n-   spaced")).toEqual([
      { text: "Plain row", done: false },
      { text: "star", done: false },
      { text: "plus", done: false },
      { text: "three", done: false },
      { text: "done", done: true },
      { text: "spaced", done: false, group: "Group" },
    ]);
    expect(linesFromText("\n  \n")).toEqual([]);
  });

  it("keeps a card made before modes the way it was", () => {
    expect(modeOf({ kind: "list" })).toBe("clear");
    expect(modeOf({ kind: "note" })).toBe("plain");
    expect(modeOf({ kind: "list", mode: "keep" })).toBe("keep");
  });

  it("cleans line fields and carries them into a task", () => {
    expect(cleanLine({ text: "  a  ", note: "", price: 12 })).toEqual({ text: "a", note: null, price: "12" });
    expect(lineToTaskNotes({ id: "x", text: "t", done: false, note: "n", link: "https://e.example", price: "5" })).toBe(
      "n\n\nhttps://e.example\n\nPrice: 5"
    );
    expect(lineToTaskNotes({ id: "x", text: "t", done: false })).toBeNull();
  });
});
