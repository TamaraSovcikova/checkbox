import { Hono } from "hono";
import { type Bindings, getUserId, uuid, now } from "../db";
import { cleanLine, linesFromText, lineToTaskNotes, type Line } from "../../shared/lists";

export const pins = new Hono<{ Bindings: Bindings }>();

type PinRow = {
  id: string;
  user_id: string;
  kind: string;
  title: string | null;
  body: string | null;
  items: string | null;
  pinned_today: number;
  placement: string;
  color: string | null;
  position: number;
  span: number;
  height: number | null;
  mode: string | null;
  got_label: string | null;
  created_at: string;
  updated_at: string;
};

// Parse the JSON items blob back into an array for the client.
function hydrate(r: PinRow) {
  let items: unknown = [];
  if (r.items) {
    try {
      items = JSON.parse(r.items);
    } catch {
      items = [];
    }
  }
  return { ...r, items: Array.isArray(items) ? items : [] };
}

pins.get("/", async (c) => {
  const userId = await getUserId(c);
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM pins WHERE user_id = ? ORDER BY position, created_at"
  )
    .bind(userId)
    .all<PinRow>();
  return c.json((results as PinRow[]).map(hydrate));
});

pins.post("/", async (c) => {
  const userId = await getUserId(c);
  const b = await c.req.json<{
    kind?: "note" | "list" | "tracker";
    title?: string | null;
    body?: string | null;
    items?: unknown[];
    placement?: string;
    color?: string | null;
    scope?: string;
    mode?: string | null;
    got_label?: string | null;
  }>();
  const id = uuid();
  // New pins go to the top (lowest position).
  const min = await c.env.DB.prepare(
    "SELECT MIN(position) AS m FROM pins WHERE user_id = ?"
  )
    .bind(userId)
    .first<{ m: number | null }>();
  const position = (min?.m ?? 0) - 1;
  const placement =
    b.placement === "top" || b.placement === "side" ? b.placement : "unpinned";
  await c.env.DB.prepare(
    `INSERT INTO pins (id, user_id, kind, title, body, items, placement, color, pinned_today, position, scope, mode, got_label)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      userId,
      // Whitelisted, so an unknown kind can never reach the column. Any NEW kind
      // has to be added here as well or it is silently stored as a note.
      b.kind === "list" || b.kind === "tracker" ? b.kind : "note",
      b.title ?? null,
      b.body ?? null,
      b.items ? JSON.stringify(b.items) : null,
      placement,
      b.color ?? null,
      placement === "top" ? 1 : 0,
      position,
      // Created from whichever page you were on; Today when unspecified.
      typeof b.scope === "string" && b.scope ? b.scope : "today",
      modeOf(b.mode),
      labelOf(b.got_label)
    )
    .run();
  const row = await c.env.DB.prepare("SELECT * FROM pins WHERE id = ?")
    .bind(id)
    .first<PinRow>();
  return c.json(hydrate(row as PinRow), 201);
});

const WRITABLE = [
  "kind",
  "title",
  "body",
  "placement",
  "color",
  "position",
  "scope",
  "span",
  "height",
  "archived_at",
  "mode",
  "got_label",
] as const;

const MODES = ["plain", "clear", "keep"];
const modeOf = (m: unknown) => (typeof m === "string" && MODES.includes(m) ? m : null);
const labelOf = (l: unknown) => (typeof l === "string" && l.trim() ? l.trim().slice(0, 40) : null);

pins.patch("/:id", async (c) => {
  const userId = await getUserId(c);
  const id = c.req.param("id");
  const owns = await c.env.DB.prepare(
    "SELECT 1 FROM pins WHERE id = ? AND user_id = ?"
  )
    .bind(id, userId)
    .first();
  if (!owns) return c.json({ error: "not found" }, 404);

  const b = await c.req.json<Record<string, unknown>>();
  // Size comes from a drag, so clamp it rather than trust it: a bad span would
  // break the grid, and a bad height could make a pin unclickably small or huge.
  if ("span" in b)
    b.span = Math.max(1, Math.min(4, Math.round(Number(b.span) || 2)));
  // Archive is a flag from the client's point of view; the server owns the time.
  if ("archived_at" in b) b.archived_at = b.archived_at ? now() : null;
  if ("mode" in b) b.mode = modeOf(b.mode);
  if ("got_label" in b) b.got_label = labelOf(b.got_label);
  if ("height" in b)
    b.height =
      b.height == null
        ? null
        : Math.max(60, Math.min(800, Math.round(Number(b.height) || 0)));

  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const f of WRITABLE) {
    if (f in b) {
      sets.push(`${f} = ?`);
      binds.push(b[f]);
    }
  }
  // Keep the legacy pinned_today boolean in step with placement.
  if ("placement" in b) {
    sets.push("pinned_today = ?");
    binds.push(b.placement === "top" ? 1 : 0);
  }
  // items is stored as JSON text.
  if ("items" in b) {
    sets.push("items = ?");
    binds.push(Array.isArray(b.items) ? JSON.stringify(b.items) : null);
  }
  if (sets.length) {
    sets.push("updated_at = ?");
    binds.push(now(), id, userId);
    await c.env.DB.prepare(
      `UPDATE pins SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`
    )
      .bind(...binds)
      .run();
  }
  const row = await c.env.DB.prepare(
    "SELECT * FROM pins WHERE id = ? AND user_id = ?"
  )
    .bind(id, userId)
    .first<PinRow>();
  return c.json(hydrate(row as PinRow));
});

pins.delete("/:id", async (c) => {
  const userId = await getUserId(c);
  await c.env.DB.prepare("DELETE FROM pins WHERE id = ? AND user_id = ?")
    .bind(c.req.param("id"), userId)
    .run();
  return c.json({ ok: true });
});

// ── Lines, one at a time ───────────────────────────────────────────────────────
// Each route changes one line. The write only lands if the list is still what
// was read (compare and swap on the stored text), and otherwise reads again and
// retries, so two sessions editing different lines of one list both keep their
// change. The PATCH above still takes a whole `items` array, for the app's own
// card editor.

type Stored = { items: Line[]; body: string | null; raw: string | null };
type Edit<T> = (cur: Stored) => { items: Line[]; clearBody?: boolean; result: T } | { error: string; status: 400 | 404 };

async function editLines<T>(
  db: D1Database,
  userId: string,
  id: string,
  edit: Edit<T>
): Promise<{ result: T } | { error: string; status: 400 | 404 | 409 }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await db
      .prepare("SELECT items, body FROM pins WHERE id = ? AND user_id = ?")
      .bind(id, userId)
      .first<{ items: string | null; body: string | null }>();
    if (!row) return { error: "not found", status: 404 };
    let items: Line[] = [];
    try {
      const parsed = JSON.parse(row.items ?? "[]");
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = [];
    }
    const out = edit({ items, body: row.body, raw: row.items });
    if ("error" in out) return out;
    const res = await db
      .prepare(
        `UPDATE pins SET items = ?${out.clearBody ? ", body = NULL" : ""}, updated_at = ?
         WHERE id = ? AND user_id = ? AND items IS ? AND body IS ?`
      )
      .bind(JSON.stringify(out.items), now(), id, userId, row.items, row.body)
      .run();
    if ((res.meta.changes ?? 0) > 0) return { result: out.result };
  }
  return { error: "the list kept changing; try again", status: 409 };
}

async function fresh(db: D1Database, userId: string, id: string) {
  const row = await db
    .prepare("SELECT * FROM pins WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<PinRow>();
  return hydrate(row as PinRow);
}

const fail = (c: any, r: { error: string; status: number }) => c.json({ error: r.error }, r.status);

// Add one line, or several with `lines`. New lines go first unless `at: "end"`:
// on a long list the thing just added is the thing you want to see.
pins.post("/:id/items", async (c) => {
  const userId = await getUserId(c);
  const id = c.req.param("id");
  const b = await c.req.json<Record<string, unknown>>();
  const texts = Array.isArray(b.lines) ? b.lines.map(String) : [String(b.text ?? "")];
  // Only the details that were given: an empty one is simply not stored.
  const { text: _t, ...given } = cleanLine(b);
  const extra = Object.fromEntries(Object.entries(given).filter(([, v]) => v != null)) as Partial<Line>;
  const added: Line[] = texts
    .map((t) => t.trim().slice(0, 500))
    .filter(Boolean)
    .map((text) => ({ id: uuid(), text, done: false, ...extra }));
  if (!added.length) return c.json({ error: "text required" }, 400);
  const r = await editLines(c.env.DB, userId, id, (cur) => ({
    items: b.at === "end" ? [...cur.items, ...added] : [...added, ...cur.items],
    result: added,
  }));
  if ("error" in r) return fail(c, r);
  return c.json({ added, card: await fresh(c.env.DB, userId, id) }, 201);
});

pins.patch("/:id/items/:itemId", async (c) => {
  const userId = await getUserId(c);
  const itemId = c.req.param("itemId");
  const b = await c.req.json<Record<string, unknown>>();
  const patch = cleanLine(b);
  if ("text" in b && !patch.text) return c.json({ error: "text cannot be empty" }, 400);
  const r = await editLines(c.env.DB, userId, c.req.param("id"), (cur) => {
    const at = cur.items.findIndex((i) => i.id === itemId);
    if (at < 0) return { error: "no such line", status: 404 };
    const next: Line = { ...cur.items[at] };
    for (const k of ["text", "note", "price", "link", "group"] as const) {
      if (!(k in b)) continue;
      if (patch[k] != null) next[k] = patch[k] as string;
      else if (k !== "text") delete next[k];
    }
    if ("done" in b) next.done = !!b.done;
    if ("got" in b) {
      if (b.got) next.got = true;
      else delete next.got;
    }
    const items = [...cur.items];
    items[at] = next;
    return { items, result: next };
  });
  return "error" in r ? fail(c, r) : c.json(r.result);
});

pins.delete("/:id/items/:itemId", async (c) => {
  const userId = await getUserId(c);
  const itemId = c.req.param("itemId");
  const r = await editLines(c.env.DB, userId, c.req.param("id"), (cur) => {
    const items = cur.items.filter((i) => i.id !== itemId);
    if (items.length === cur.items.length) return { error: "no such line", status: 404 };
    return { items, result: true };
  });
  return "error" in r ? fail(c, r) : c.json({ ok: true });
});

// A line that has grown into something to do becomes a task, and leaves the
// list. The note, link and price go into the task's notes so nothing is lost.
// Optional area_id or project_id files it; otherwise it lands in the backlog.
pins.post("/:id/items/:itemId/task", async (c) => {
  const userId = await getUserId(c);
  const itemId = c.req.param("itemId");
  const b = await c.req
    .json<{ area_id?: string | null; project_id?: string | null }>()
    .catch(() => ({}) as { area_id?: string | null; project_id?: string | null });
  let area = b.area_id ?? null;
  const project = b.project_id ?? null;
  if (project) {
    const p = await c.env.DB.prepare("SELECT area_id FROM projects WHERE id = ? AND user_id = ?")
      .bind(project, userId)
      .first<{ area_id: string | null }>();
    if (!p) return c.json({ error: "project_id not found" }, 400);
    area = p.area_id;
  } else if (area) {
    const a = await c.env.DB.prepare("SELECT 1 FROM areas WHERE id = ? AND user_id = ?")
      .bind(area, userId)
      .first();
    if (!a) return c.json({ error: "area_id not found" }, 400);
  }
  // The line leaves the list first, so a retry can never make two tasks of it.
  const r = await editLines(c.env.DB, userId, c.req.param("id"), (cur) => {
    const line = cur.items.find((i) => i.id === itemId);
    if (!line) return { error: "no such line", status: 404 };
    if (line.task_id) return { error: "this line is already a task", status: 400 };
    return { items: cur.items.filter((i) => i.id !== itemId), result: line };
  });
  if ("error" in r) return fail(c, r);
  const line = r.result as Line;
  const taskId = uuid();
  await c.env.DB.prepare(
    "INSERT INTO tasks (id, user_id, title, notes, area_id, project_id) VALUES (?, ?, ?, ?, ?, ?)"
  )
    .bind(taskId, userId, line.text, lineToTaskNotes(line), area, project)
    .run();
  const task = await c.env.DB.prepare("SELECT id, seq, title FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ id: string; seq: number; title: string }>();
  return c.json({ task, removed: line }, 201);
});

// The list's text, one line per row, becomes lines. Bullets and checkbox marks
// are stripped; headings ("## Shoes") become the group of the rows under them.
// The text is cleared, since every row of it is now a line.
pins.post("/:id/text-to-lines", async (c) => {
  const userId = await getUserId(c);
  const id = c.req.param("id");
  const r = await editLines(c.env.DB, userId, id, (cur) => {
    const made = linesFromText(cur.body ?? "").map((l) => ({ id: uuid(), ...l }));
    if (!made.length) return { error: "no text to turn into lines", status: 400 };
    return { items: [...cur.items, ...made], clearBody: true, result: made };
  });
  if ("error" in r) return fail(c, r);
  return c.json(await fresh(c.env.DB, userId, id));
});
