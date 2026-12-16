import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { Area, Pin, PinItem } from "../../shared/types";
import { modeOf, type ListMode } from "../../shared/lists";
import { taskCode } from "../../shared/taskCode";
import { api } from "../lib/api";
import {
  usePins,
  useCreatePin,
  useUpdatePin,
  useDeletePin,
  useAreas,
  useTasksByIds,
  useTaskInvalidate,
} from "../lib/queries";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "../lib/toast";
import { Markdown } from "../lib/markdown";
import { areaColorVar } from "../lib/colors";
import { isLoose, spotOptions, spotValueOf, spotLabel, decodeSpot } from "../lib/pinScope";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu";
import { AddIcon, ChevronDownIcon, ChevronRightIcon, MoreIcon, SearchIcon, ListIcon, ExternalLinkIcon, TrashIcon } from "../lib/icons";
import { CheckDot, ColorPicker, LinkedTaskLine } from "./Pins";
import { PageIntro } from "./PageIntro";

// The Lists page (docs/LISTS_DESIGN.md, layout A): the names of every list on
// the left, one list open on the right. A list is a card: optional text on top
// and lines below, on one page. Nothing here has a date or shows as overdue.

const MODES: { key: ListMode; label: string; hint: string }[] = [
  { key: "plain", label: "Plain lines", hint: "No ticks. For wants, ideas and notes." },
  { key: "clear", label: "Clears when ticked", hint: "A ticked line folds away. For shopping." },
  { key: "keep", label: "Keeps progress", hint: "Ticks stay and the list shows how far along it is." },
];

const isList = (p: Pin) => p.kind !== "tracker";
const lineDone = (i: PinItem) => i.done;

// What the index shows beside a list's name: what is left, or progress.
function countOf(p: Pin): string {
  const items = p.items ?? [];
  if (!items.length) return p.body ? "Text" : "";
  const mode = modeOf(p);
  if (mode === "keep") return `${items.filter(lineDone).length}/${items.length}`;
  return String(items.filter((i) => !i.got && (mode === "plain" || !i.done)).length);
}

export function ListsPage() {
  const { data: pins = [] } = usePins();
  const create = useCreatePin();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  const lists = pins.filter(isList);
  const live = lists.filter((p) => !p.archived_at);
  const archived = lists.filter((p) => !!p.archived_at);
  const match = (p: Pin) =>
    !q ||
    [p.title ?? "", p.body ?? "", ...(p.items ?? []).map((i) => `${i.text} ${i.note ?? ""}`)]
      .join(" ")
      .toLowerCase()
      .includes(q.toLowerCase());
  const shown = (showArchived ? archived : live).filter(match);
  const openId = params.get("l");
  const open = lists.find((p) => p.id === openId) ?? shown[0] ?? live[0];
  const select = (id: string) => setParams({ l: id }, { replace: true });

  function newList() {
    create.mutate(
      { kind: "list", mode: "plain", placement: "unpinned", title: "New list" },
      { onSuccess: (p) => select(p.id) }
    );
  }

  return (
    <div className="pt-4 md:pt-6">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <ListIcon className="h-5 w-5 text-primary" />
        <h1 className="text-xl font-bold tracking-tight text-foreground">Lists</h1>
        <span className="text-xs text-subtle">
          {live.length} list{live.length === 1 ? "" : "s"}
        </span>
      </div>
      <div className="max-w-3xl">
        <PageIntro id="lists">
          Things to keep that are not tasks: wants, ideas, packing and shopping lists, notes. Nothing here has a
          date or shows as overdue. A list can show on Today or on an area's page, and a line can become a task
          when it turns into something to do.
        </PageIntro>
      </div>

      <div className="mt-3 flex items-start gap-4 max-md:flex-col">
        <nav aria-label="Lists" className="w-60 shrink-0 max-md:w-full">
          <div className="relative mb-2">
            <SearchIcon className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search lists"
              aria-label="Search lists"
              className="h-8 w-full rounded-md border border-input bg-surface pl-7 pr-2 text-xs text-foreground outline-none placeholder:text-subtle focus:border-primary"
            />
          </div>
          <div className="space-y-0.5">
            {shown.map((p) => (
              <button
                key={p.id}
                onClick={() => select(p.id)}
                aria-current={open?.id === p.id ? "page" : undefined}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                  open?.id === p.id ? "bg-surface-2 text-foreground" : "text-muted hover:bg-surface-2/60 hover:text-foreground"
                )}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: p.color ? areaColorVar(p.color) : "var(--subtle)" }}
                />
                <span className="min-w-0 flex-1 truncate">{p.title || "Untitled"}</span>
                <span className="shrink-0 text-[11px] tabular-nums text-subtle">{countOf(p)}</span>
              </button>
            ))}
            {shown.length === 0 && (
              <p className="px-2 py-3 text-xs text-subtle">{q ? "No list matches." : showArchived ? "Nothing archived." : "No lists yet."}</p>
            )}
          </div>
          {!showArchived && (
            <button
              onClick={newList}
              className="mt-1 flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-sm text-subtle transition-colors hover:text-foreground"
            >
              <AddIcon className="h-3.5 w-3.5" /> New list
            </button>
          )}
          {(archived.length > 0 || showArchived) && (
            <button
              onClick={() => setShowArchived((s) => !s)}
              className="mt-2 px-2 text-xs text-subtle transition-colors hover:text-foreground"
            >
              {showArchived ? "Back to lists" : `Archived ${archived.length}`}
            </button>
          )}
        </nav>

        {open ? (
          <ListPanel key={open.id} pin={open} />
        ) : (
          <p className="text-sm text-subtle">Make a list to start.</p>
        )}
      </div>
    </div>
  );
}

function ListPanel({ pin }: { pin: Pin }) {
  const update = useUpdatePin();
  const del = useDeletePin();
  const qc = useQueryClient();
  const invalidateTasks = useTaskInvalidate();
  const { toast } = useToast();
  const { data: areas = [] } = useAreas();
  const [title, setTitle] = useState(pin.title ?? "");
  const [newLine, setNewLine] = useState("");
  const [openLine, setOpenLine] = useState<string | null>(null);
  const [showTicked, setShowTicked] = useState(false);
  const mode = modeOf(pin);
  const accent = areaColorVar(pin.color);
  const items = pin.items ?? [];
  useEffect(() => setTitle(pin.title ?? ""), [pin.title]);

  const refresh = () => qc.invalidateQueries({ queryKey: ["pins"] });
  const patch = (body: Partial<Pin>) => update.mutate({ id: pin.id, body });

  // Lines that ARE tasks read their live title and status from the task.
  const linkedIds = items.map((i) => i.task_id).filter((x): x is string => !!x);
  const { data: linkedTasks = [] } = useTasksByIds(linkedIds);
  const taskById = new Map(linkedTasks.map((t) => [t.id, t]));

  async function addLine() {
    const text = newLine.trim();
    if (!text) return;
    setNewLine("");
    await api.addPinLine(pin.id, { text });
    refresh();
  }
  async function setLine(id: string, body: Record<string, unknown>) {
    await api.updatePinLine(pin.id, id, body);
    refresh();
  }
  async function removeLine(id: string) {
    await api.deletePinLine(pin.id, id);
    refresh();
  }
  async function toTask(line: PinItem) {
    const r = await api.pinLineToTask(pin.id, line.id);
    refresh();
    invalidateTasks();
    toast(`Now a task: ${r.task.seq != null ? taskCode(r.task.seq) : r.task.title}`);
  }

  const groups = useMemo(() => [...new Set(items.map((i) => i.group ?? ""))].filter(Boolean), [items]);
  const isTicked = (i: PinItem) => (i.task_id ? taskById.get(i.task_id)?.status === "done" : i.done);
  const live = items.filter((i) => !i.got && (mode !== "clear" || !isTicked(i)));
  const ticked = mode === "clear" ? items.filter((i) => !i.got && isTicked(i)) : [];
  const setAside = items.filter((i) => i.got);
  const asideHeading = pin.got_label ? pin.got_label.replace(/\s+it$/i, "") : "Set aside";
  const byGroup = [...new Set(live.map((i) => i.group ?? ""))];
  const doneCount = items.filter(isTicked).length;

  const row = (it: PinItem) =>
    it.task_id ? (
      <div key={it.id} className="py-1.5">
        <LinkedTaskLine item={it} task={taskById.get(it.task_id)} onUnlink={() => removeLine(it.id)} accent={accent} />
      </div>
    ) : (
      <LineRow
        key={it.id}
        it={it}
        mode={mode}
        gotLabel={pin.got_label}
        accent={accent}
        groups={groups}
        open={openLine === it.id}
        onOpen={() => setOpenLine((o) => (o === it.id ? null : it.id))}
        onSet={(b) => setLine(it.id, b)}
        onRemove={() => removeLine(it.id)}
        onTask={() => toTask(it)}
      />
    );

  return (
    <section
      aria-label={pin.title || "List"}
      className="min-w-0 flex-1 rounded-xl border border-border bg-surface p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ColorPicker color={pin.color} onPick={(c) => patch({ color: c })} />
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title !== (pin.title ?? "") && patch({ title })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          aria-label="List name"
          placeholder="Name"
          className="min-w-0 flex-1 bg-transparent text-lg font-semibold text-foreground outline-none placeholder:text-subtle"
        />
        <ShowsOn pin={pin} areas={areas} onPick={(scope, placement) => patch({ scope, placement })} />
        <select
          value={mode}
          onChange={(e) => patch({ mode: e.target.value as ListMode })}
          aria-label="How lines behave"
          title={MODES.find((m) => m.key === mode)?.hint}
          className="h-7 rounded-md border border-border bg-surface px-1.5 text-xs text-foreground outline-none"
        >
          {MODES.map((m) => (
            <option key={m.key} value={m.key}>
              {m.label}
            </option>
          ))}
        </select>
        <ListMenu pin={pin} onPatch={patch} onDelete={() => del.mutate(pin.id)} />
      </div>

      <TextBlock pin={pin} onSave={(body) => patch({ body })} onRefresh={refresh} />

      {mode === "keep" && items.length > 0 && (
        <div className="mb-3 flex items-center gap-2">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-surface-2">
            <div className="h-full rounded-full transition-[width]" style={{ width: `${(doneCount / items.length) * 100}%`, background: accent }} />
          </div>
          <span className="text-[11px] tabular-nums text-subtle">
            {doneCount}/{items.length}
          </span>
        </div>
      )}

      <input
        value={newLine}
        onChange={(e) => setNewLine(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && addLine()}
        placeholder="Add a line and press Enter"
        aria-label="Add a line"
        className="mb-2 h-9 w-full rounded-md border border-input bg-surface px-3 text-sm text-foreground outline-none placeholder:text-subtle focus:border-primary"
      />

      {byGroup.map((g) => (
        <div key={g || "none"}>
          {g && (
            <div className="mt-3 flex items-center gap-2 border-b border-border pb-1 text-xs font-medium text-muted">
              {g} <span className="font-normal text-subtle">{live.filter((i) => (i.group ?? "") === g).length}</span>
            </div>
          )}
          <div className="divide-y divide-border/60">{live.filter((i) => (i.group ?? "") === g).map(row)}</div>
        </div>
      ))}
      {live.length === 0 && !pin.body && <p className="py-3 text-sm text-subtle">Empty. Add the first line above.</p>}

      {setAside.length > 0 && (
        <div className="mt-4">
          <div className="flex items-center gap-2 border-b border-border pb-1 text-xs font-medium text-muted">
            {asideHeading} <span className="font-normal text-subtle">{setAside.length}</span>
          </div>
          <div className="divide-y divide-border/60 opacity-75">{setAside.map(row)}</div>
        </div>
      )}

      {ticked.length > 0 && (
        <div className="mt-3">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowTicked((s) => !s)}
              aria-expanded={showTicked}
              className="flex items-center gap-1 text-xs text-subtle transition-colors hover:text-foreground"
            >
              <ChevronRightIcon className={cn("h-3.5 w-3.5 transition-transform", showTicked && "rotate-90")} />
              {ticked.length} ticked
            </button>
            <button
              onClick={async () => {
                for (const t of ticked.filter((x) => !x.task_id)) await api.deletePinLine(pin.id, t.id);
                refresh();
              }}
              className="ml-auto text-xs text-subtle transition-colors hover:text-danger"
            >
              Clear ticked
            </button>
          </div>
          {showTicked && <div className="divide-y divide-border/60">{ticked.map(row)}</div>}
        </div>
      )}
    </section>
  );
}

// Optional text on top of a list. Markdown, shown rendered; click to edit.
function TextBlock({ pin, onSave, onRefresh }: { pin: Pin; onSave: (body: string) => void; onRefresh: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(pin.body ?? "");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editing) setText(pin.body ?? "");
  }, [pin.body, editing]);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  const save = () => {
    if (text !== (pin.body ?? "")) onSave(text);
  };

  if (editing)
    return (
      <div className="my-3">
        <textarea
          ref={ref}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={Math.min(16, Math.max(4, text.split("\n").length + 1))}
          aria-label="Text"
          placeholder="Write anything. Markdown works: # headings, - bullets, **bold**."
          className="w-full resize-y rounded-md border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-primary"
        />
        <div className="mt-1.5 flex flex-wrap gap-2">
          <button
            onClick={() => {
              save();
              setEditing(false);
            }}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-[var(--primary-foreground)]"
          >
            Done
          </button>
          {text.trim() && (
            <button
              onClick={async () => {
                await api.updatePin(pin.id, { body: text });
                await api.pinTextToLines(pin.id);
                setEditing(false);
                onRefresh();
              }}
              title="Each row of the text becomes a line. Headings become groups."
              className="rounded-md border border-border px-3 py-1 text-xs text-foreground transition-colors hover:bg-surface-2"
            >
              Turn each row into a line
            </button>
          )}
        </div>
      </div>
    );
  if (pin.body?.trim())
    return (
      <button
        onClick={() => setEditing(true)}
        title="Click to edit"
        className="my-3 block w-full rounded-md border border-transparent px-1 py-1 text-left text-sm text-foreground transition-colors hover:border-border"
      >
        <Markdown text={pin.body} className="space-y-1" />
      </button>
    );
  return (
    <button
      onClick={() => setEditing(true)}
      className="my-2 inline-flex items-center gap-1 text-xs text-subtle transition-colors hover:text-foreground"
    >
      <AddIcon className="h-3 w-3" /> Add text
    </button>
  );
}

function LineRow({
  it,
  mode,
  gotLabel,
  accent,
  groups,
  open,
  onOpen,
  onSet,
  onRemove,
  onTask,
}: {
  it: PinItem;
  mode: ListMode;
  gotLabel: string | null | undefined;
  accent: string;
  groups: string[];
  open: boolean;
  onOpen: () => void;
  onSet: (b: Record<string, unknown>) => void;
  onRemove: () => void;
  onTask: () => void;
}) {
  return (
    <div className="py-1.5">
      <div className="group/line flex items-start gap-2">
        {mode !== "plain" && <CheckDot checked={it.done} onToggle={() => onSet({ done: !it.done })} label={it.text} accent={accent} />}
        <button onClick={onOpen} aria-expanded={open} className="min-w-0 flex-1 text-left" title="Details">
          <div className={cn("whitespace-pre-wrap break-words text-sm text-foreground", it.done && mode !== "plain" && "text-subtle line-through")}>
            {it.text}
          </div>
          {it.note && !open && <div className="mt-0.5 line-clamp-2 text-xs text-subtle">{it.note}</div>}
        </button>
        {it.price && <span className="shrink-0 rounded border border-border px-1.5 text-[11px] text-muted">{it.price}</span>}
        {it.link && (
          <a
            href={/^https?:\/\//i.test(it.link) ? it.link : `https://${it.link}`}
            target="_blank"
            rel="noreferrer noopener"
            title={it.link}
            className="shrink-0 text-subtle hover:text-primary"
          >
            <ExternalLinkIcon className="h-3.5 w-3.5" />
          </a>
        )}
        {gotLabel && (
          <button
            onClick={() => onSet({ got: !it.got })}
            className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:text-foreground"
          >
            {it.got ? "Put back" : gotLabel}
          </button>
        )}
        {/* Fades in on hover rather than appearing: a button that appears pushes
            the ones beside it sideways, under the pointer heading for them. */}
        {!it.got && (
          <button
            onClick={onTask}
            title="Make it a task: it leaves the list and goes to the backlog"
            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-subtle opacity-0 transition-[color,opacity] hover:text-primary focus-visible:opacity-100 group-hover/line:opacity-100 max-md:opacity-100"
          >
            Make it a task
          </button>
        )}
      </div>
      {open && <LineDetails it={it} groups={groups} onSet={onSet} onRemove={onRemove} />}
    </div>
  );
}

// A line's details: its text, note, price, link and group. Each saves when the
// field is left.
function LineDetails({
  it,
  groups,
  onSet,
  onRemove,
}: {
  it: PinItem;
  groups: string[];
  onSet: (b: Record<string, unknown>) => void;
  onRemove: () => void;
}) {
  const field = (key: "text" | "note" | "price" | "link" | "group", label: string, wide?: boolean) => (
    <label className={cn("flex flex-col gap-0.5 text-[11px] text-subtle", wide && "col-span-2")}>
      {label}
      <input
        defaultValue={(it[key] as string | undefined) ?? ""}
        list={key === "group" ? `groups-${it.id}` : undefined}
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v !== ((it[key] as string | undefined) ?? "") && (key !== "text" || v)) onSet({ [key]: v });
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        className="h-8 rounded-md border border-input bg-surface px-2 text-sm text-foreground outline-none focus:border-primary"
      />
    </label>
  );
  return (
    <div className="mb-1 ml-6 mt-2 grid grid-cols-2 gap-2 rounded-md bg-surface-2/50 p-2 max-sm:grid-cols-1">
      {field("text", "Line", true)}
      {field("note", "Note", true)}
      {field("price", "Price")}
      {field("link", "Link")}
      {field("group", "Group")}
      <datalist id={`groups-${it.id}`}>
        {groups.map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>
      <div className="flex items-end justify-end">
        <button onClick={onRemove} className="inline-flex items-center gap-1 text-xs text-subtle transition-colors hover:text-danger">
          <TrashIcon className="h-3.5 w-3.5" /> Delete line
        </button>
      </div>
    </div>
  );
}

// Where the list also shows: nowhere (only here), or Today or an area page, in
// its top strip or side column.
function ShowsOn({
  pin,
  areas,
  onPick,
}: {
  pin: Pin;
  areas: Area[];
  onPick: (scope: string, placement: Pin["placement"]) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className={cn(
            "inline-flex h-7 max-w-[14rem] items-center gap-1 truncate rounded-md border px-2 text-xs transition-colors",
            isLoose(pin) ? "border-dashed border-border text-subtle hover:text-foreground" : "border-border bg-surface-2 text-foreground"
          )}
        >
          <span className="truncate">{isLoose(pin) ? "Show on a page" : `On ${spotLabel(pin, areas)}`}</span>
          <ChevronDownIcon className="h-3 w-3 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 overflow-y-auto">
        {spotOptions(areas).map((grp, i) => (
          <div key={grp.group || "nowhere"}>
            {i > 0 && <DropdownMenuSeparator />}
            {grp.group && <DropdownMenuLabel>{grp.group}</DropdownMenuLabel>}
            {grp.options.map((o) => (
              <DropdownMenuCheckboxItem
                key={o.value}
                checked={spotValueOf(pin) === o.value}
                onCheckedChange={() => {
                  const { scope, placement } = decodeSpot(o.value);
                  onPick(scope, placement);
                }}
              >
                {o.value === "nowhere" ? "Only on Lists" : o.label}
              </DropdownMenuCheckboxItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const GOT_LABELS = ["Got it", "Done", "Read", "Watched", "Tried"];

function ListMenu({ pin, onPatch, onDelete }: { pin: Pin; onPatch: (b: Partial<Pin>) => void; onDelete: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button aria-label="List options" className="grid h-7 w-7 place-items-center rounded-md text-subtle hover:bg-surface-2 hover:text-foreground">
          <MoreIcon className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Button to set a line aside</DropdownMenuLabel>
        <DropdownMenuCheckboxItem checked={!pin.got_label} onCheckedChange={() => onPatch({ got_label: null })}>
          None
        </DropdownMenuCheckboxItem>
        {GOT_LABELS.map((l) => (
          <DropdownMenuCheckboxItem key={l} checked={pin.got_label === l} onCheckedChange={() => onPatch({ got_label: l })}>
            {l}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onPatch({ archived_at: (pin.archived_at ? null : "now") as Pin["archived_at"] })}>
          {pin.archived_at ? "Restore" : "Archive"}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            if (confirm(`Delete "${pin.title || "this list"}" and all its lines? This cannot be undone. Archive keeps it.`)) onDelete();
          }}
          className="text-danger"
        >
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
