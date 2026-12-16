// Lines on a list (a card): the shape stored in pins.items, and the small
// pure rules the server, the connector and the Lists page share.

export interface Line {
  id: string;
  text: string;
  done: boolean;
  // Set when this line IS a task (see PinItem in shared/types).
  task_id?: string;
  note?: string;
  price?: string;
  link?: string;
  group?: string;
  // Set aside with the list's got_label button ("Got it"): kept, out of the way.
  got?: boolean;
}

export type ListMode = "plain" | "clear" | "keep";

// The mode a list behaves in. A card made before modes existed keeps what it
// did then: a checklist folds its ticked lines away, a text card has no ticks.
export function modeOf(pin: { mode?: string | null; kind?: string }): ListMode {
  if (pin.mode === "plain" || pin.mode === "clear" || pin.mode === "keep") return pin.mode;
  return pin.kind === "list" ? "clear" : "plain";
}

const FIELDS = ["text", "note", "price", "link", "group"] as const;
const MAX = { text: 500, note: 2000, price: 40, link: 1000, group: 60 } as const;

// The string fields of a line, trimmed and capped. An empty value comes back as
// null, which the caller reads as "remove this field".
export function cleanLine(b: Record<string, unknown>): Partial<Record<(typeof FIELDS)[number], string | null>> {
  const out: Partial<Record<(typeof FIELDS)[number], string | null>> = {};
  for (const k of FIELDS) {
    if (!(k in b)) continue;
    const v = b[k] == null ? "" : String(b[k]).trim().slice(0, MAX[k]);
    out[k] = v || null;
  }
  return out;
}

// Text to lines: one line per non-empty row. "- x", "* x", "1. x" and "- [ ] x"
// lose their marks ("- [x] x" comes in ticked); a heading names the group of
// the rows under it.
export function linesFromText(text: string): Omit<Line, "id">[] {
  const out: Omit<Line, "id">[] = [];
  let group = "";
  for (const raw of text.split(/\r?\n/)) {
    const row = raw.trim();
    if (!row) continue;
    const h = row.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      group = h[1].trim();
      continue;
    }
    const box = row.match(/^(?:[-*+]|\d+[.)])?\s*\[( |x|X)\]\s+(.*)$/);
    const text = (box ? box[2] : row.replace(/^(?:[-*+]|\d+[.)])\s+/, "")).trim();
    if (!text) continue;
    out.push({ text, done: !!box && box[1] !== " ", ...(group ? { group } : {}) });
  }
  return out;
}

// What a line carries into the task it becomes.
export function lineToTaskNotes(l: Line): string | null {
  const parts = [l.note, l.link, l.price ? `Price: ${l.price}` : null].filter(Boolean);
  return parts.length ? parts.join("\n\n") : null;
}
