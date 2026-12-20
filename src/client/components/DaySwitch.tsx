// Today's title, which doubles as the switch to Tomorrow.

import { Link } from "react-router-dom";

const DAYS = [
  { id: "today", label: "Today" },
  { id: "tomorrow", label: "Tomorrow" },
] as const;

export function DaySwitch({ day }: { day: (typeof DAYS)[number]["id"] }) {
  return (
    <div className="flex gap-4 text-xl font-bold tracking-tight">
      {DAYS.map((d) =>
        d.id === day ? (
          <h1 key={d.id} className="text-foreground shadow-[0_2px_0_var(--primary)]">
            {d.label}
          </h1>
        ) : (
          <Link
            key={d.id}
            to={`/${d.id}`}
            className="text-subtle transition-colors hover:text-foreground"
          >
            {d.label}
          </Link>
        )
      )}
    </div>
  );
}
