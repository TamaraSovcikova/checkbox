# Lists: a home for things that are not tasks

Status: built 2026-12-16. Option A, layout A (index and one open list), text and lines on one page. Fixes 1 to 4 below are live (a09a053). Moving real cards and tasks into Lists waits on approval of the vault migration table.
Task: CB-898. This repo is public, so items are named by code only. The card-by-card migration table with titles is in the vault: `Projects/Checkbox/docs/LISTS_MIGRATION_2026-12.md`.

## Decision

Keep lists in Checkbox, outside the task table. Turn the existing Cards feature into Lists (option A).

Cards already hold notes and checklists that never reach Today, Overdue or any count. Two things stopped them from being the home for lists:

| Gap | Effect |
|---|---|
| The Claude connector has no card tools (marked out of scope in `test/mcp-coverage.test.ts`) | Every wish or idea given to Claude became a task, because a task was the only thing it could create |
| A card is a layout object: page, top or side, width, height, colour, board position | Saving one line starts with deciding where a card sits. 5 cards exist, and none of the CB-898 items are on one |

The second gap is also why the Cards page feels wrong. The September redesign sorted cards by the page they sit on. The useful question is what is on the list.

## What a task can carry today

| Field | App | create_task | update_task |
|---|---|---|---|
| title, notes, priority, area, project, section, column, labels, parent | yes | yes | yes |
| due date and time, planned date, time block, estimate | yes | yes | yes |
| recurrence, mode | yes | yes | yes |
| recurrence end (until, count) | yes | not declared | yes |
| **whenever, optional** | yes | yes | **not declared** |
| snooze, blocked until, waiting on, parked | yes | not declared | yes |
| Gmail link | yes | yes | not declared |
| status | yes | not declared | yes |
| checkpoint | yes | set_task_checkpoint | set_task_checkpoint |
| focus | yes | set_focus | set_focus |
| dependencies, links | yes | own tools | own tools |
| steps (title, done, due date, priority) | yes | create_subtask | update_subtask |
| file attachments, timer, calendar hide | yes | no | no |

"Not declared" means the server accepts the field but the tool description never mentions it, so no agent sends it.

## Premise test

Premise: lists and ideas belong in Checkbox.

| | For Checkbox | For the vault |
|---|---|---|
| Capture | One box, already open all day | A second inbox |
| Reading | Checkbox is the only surface looked at daily | Vault folders are written by Claude and rarely opened by hand |
| Long thinking | Weak: short lines only | Strong |
| Risk | Wishes dilute the task lists | Items are never seen again |
| Build | 2 to 3 sessions | None |

How other apps do it:

| App | Non-task | Kept out of Today |
|---|---|---|
| Things 3 | No separate type. Someday is a state of a to-do | Yes, separate list |
| Todoist | Task that cannot be completed, or a Someday project | Not documented |
| TickTick | Note type: no completion, converts both ways | Not found in the docs |
| Notion | Any database that is not marked as a task database | Yes |

What users report (Mac Power Users, OmniFocus and GTD forums, self-selected, no study compares one app with two):

- One app fails when wishes stay visible beside tasks. One user stopped checking real tasks until the Someday lists were removed.
- One app works for years when non-tasks are hidden and looked at on purpose.
- Lists go stale in both places. One reached 1,800 items outside the task app.
- Being asked to classify at the moment of capture puts people off (study of 27 office workers, 2008).

Result: the vault loses on reading, since a list nobody opens is the failure being fixed. Long documents stay in the vault.

Case against this plan: hiding lists removes the only thing that brought them back. Most wishes will sit untouched. That is acceptable for a wishlist, which costs nothing while it sits, and it is why lists get no reminders, counts or badges.

## Options

| | A. Cards become Lists | B. A "list" type on tasks | C. Vault files and a pointer |
|---|---|---|---|
| Schema | New `list_items` table (text, note, link, done, position). `pins` stays as the list itself | `kind` column on tasks | None |
| UI | Lists page: names on the left, open list on the right. "Show on a page" becomes an option of a list | New view, and every task screen learns to skip the type | None |
| Capture | Same box as tasks: `idea: ...` or an "Add to list" choice. No choice made means Ideas | Same box | Ask Claude, or open Obsidian |
| Connector | list_lists, get_list, add_to_list, update_list_item, list_item_to_task, task_to_list_item | Existing tools and one new field | None |
| Size | 2 to 3 sessions | 2 sessions, plus a permanent rule on every new query | 0 |
| Day to day | One more page, opened on purpose | Lists sit beside tasks in projects and search | Two places to look |
| Main risk | Ideas pile up unread | Items leak into or vanish from views | Never opened |

B is ruled out by evidence in this codebase. Child cards are already a special kind of task that every query has to remember, and all 22 of them are invisible (fix 1).

## Recommendation: A

- Lists are plain by default. Ticking is per list: on for tricks and shopping, off for ideas and notes.
- A line becomes a task in one click, and a task becomes a line in one click, with undo.
- Claude's rule, written into the tool descriptions: no date and no commitment means a list line.
- Separate rows per line, because two sessions editing one list would otherwise overwrite each other. Today a card saves all its lines as one block.
- `whenever` stays for real tasks with no date. `whenever` with `optional` (the Someday tab) is replaced by lists.

Wrong if any of these holds by the end of January:

| Sign | Means |
|---|---|
| Fewer than 5 lines added without Claude | Capture is the problem, and a list page does not fix it |
| New wishes still arrive as tasks | The connector rule is not working |
| The Lists page is not opened in a month | The vault would have been enough |

## Fixes, ranked by damage to the audit

| # | Problem | Verified | Fix | Size |
|---|---|---|---|---|
| 1 | NEW: child cards are invisible. Claude can create a card under a card (`parent_task_id`), and no view, search, filter, plan or task sheet shows it | 22 exist, all open, all past or at their due date. The audit saw none of them | Stop the connector creating them. Show existing ones on the parent. Promote them to the top level when the parent closes | Small |
| 2 | Finding 1: `whenever` and `optional` cannot be set by update_task | True. Accepted by the server, missing from the tool description. The coverage test checks other fields for this and not these two | Declare both, and make the test check every field | Tiny |
| 3 | Finding 3: parked cards never return | True, by design. The weekly review shows only a count. 8 of the 10 parked cards say "never reopens", so parking is being used as a bin | Require a reason and a look-again date. On that date the card shows in the weekly review | Small |
| 4 | Finding 4: completing a task plans its dependents for today | True, and it was asked for in August. It also plans parked cards without showing it | Offer "Plan for today" in the message. The connector names the freed cards and changes nothing | Small |
| 5 | Finding 5: two sessions overwrite each other | True. No check exists, and notes are replaced whole | update_task reports when a card changed in the last 10 minutes. Add an append-notes option | Small |
| 6 | Finding 2: `whenever` view returns only cards with no area | Not a bug. The query ignores area. The audit table lists 85 whenever cards, all with an area, and exactly 14 cards that have no area and are not whenever. That is the backlog, so the two counts were swapped | Return the view name with the results | Tiny |

## Migration

Nothing moves without approval of the table in the vault file. A JSON copy of every affected card is saved first.

| Group | Codes | To |
|---|---|---|
| Wishlist | 16 open cards in the project (9 whenever, 7 plain) | List, then archive the project |
| Ideas | CB-683, CB-502 | Ideas |
| Trips | CB-132, CB-133, CB-153 | Trips list. CB-131 stays a task because it has steps |
| Personal note | CB-767 | Its own list, or the vault |
| Hobby checklists | CB-904 (13 steps), CB-905 (6 steps) | Two lists, ticks kept |
| Pointer card | CB-901 | No longer in the database. Nothing to move |

## As built (2026-12-16)

| Part | What shipped |
|---|---|
| Page | `/lists` (old `/pins` links redirect), under Plan in the sidebar. Index of names with a count; one list open beside it |
| Text and lines | Any list has optional markdown text on top and lines below. "Turn each row into a line" splits the text; headings become groups |
| Modes | `pins.mode`: plain (no ticks), clear (ticked lines fold away), keep (ticks stay, progress shows). NULL keeps each old card's behaviour |
| Set aside | `pins.got_label` ("Got it", "Read" and so on) puts a button on each line that moves it to a section of its own |
| Line details | note, price, link, group, stored as optional keys on the line |
| Line to task | One click; the note, link and price go into the task's notes; the line leaves the list |
| Shows on | Only on Lists, or Today or an area page, top strip or side column |
| Connector | `cards` tool: line actions run one line per request, plus line_to_task and text_to_lines, and the rule that a wish with no date goes on a list |

One change from the plan above: lines stay in the JSON `items` column rather than a new `list_items` table. The reason for the table was two sessions overwriting each other. Each line route now writes only if the list is unchanged since it read it, and retries otherwise (`editLines` in `routes/pins.ts`), which removes the overwrite without moving any stored card. A test runs two edits at once and checks both survive.
