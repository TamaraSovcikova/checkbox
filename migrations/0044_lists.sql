-- Cards become Lists (docs/LISTS_DESIGN.md, option A).
--
-- mode: how ticking works on a list. NULL keeps what every card did before
-- this column existed (a ticked line folds under "N done"), so no existing
-- card changes.
--   plain  lines have no tick: ideas, wants, notes to self
--   clear  a ticked line folds away under "Ticked"
--   keep   ticked lines stay in place and the list shows its progress
--
-- got_label: the words on a button that sets a line aside without deleting
-- it, such as "Got it" on a wishlist. NULL means the list has no such button.
--
-- Lines stay in the JSON `items` column. Their new fields (note, price, link,
-- group, got) are optional keys there, and a line is now changed through its
-- own route, one line per request, so two sessions editing different lines of
-- one list no longer overwrite each other.
ALTER TABLE pins ADD COLUMN mode TEXT;
ALTER TABLE pins ADD COLUMN got_label TEXT;
