# Glossary

What the words in this project mean: in the code, on the wire (`POST /api/sync`, `/api/state`) and on screen. Each entry says where the term lives. Where the code uses one word for two things, the entry says so and the [Inconsistencies](#inconsistencies) section at the end lists the places, with a recommended single meaning. Nothing in the code has been renamed to match this file yet.

## The stack and what you do with it

**Item.** One task on the stack, identified by an `s-` id. It keeps its id and text across every stay. The reducer's `state.items` (`web/reduce.js`) holds one entry per item. (The Later metric's help text also calls queue rows "items"; see Inconsistencies.)

**Stack.** The items that are on the stack now (live, not deleted), newest push on top; equal push times break on the push's `n`, pending pushes above acked ones (`byTop`, `web/rows.js`). `currentStack()` in `web/sync.js`; `stack` in `/api/state`.

**Top.** The first item of the stack, shown as the **Working on** card (`web/app.js`). Only the top item can be popped.

**Stay.** One continuous stretch of an item on the stack: from a `push` or `push-again` to the `pop` that ends it (or to now, if it has not ended). An item has one or more stays. The reducer calls a stay an **interval** (`intervals` in `web/reduce.js`); everything from rows onwards calls it a stay (`web/rows.js`, the details card's "All stays"). See Inconsistencies.

**Push.** Put a new item on top of the stack. A `push` action with `data.text` on a new `s-` id (`sync.push`, `web/sync.js`). The default of the **Push / Swap** control; Enter pushes.

**Push again.** Put a finished item back on the stack as a new stay of the same item; its earlier stays are kept. A `push-again` action (`sync.pushAgain`). Offered in the details card of a finished entry only.

**Pop.** End the top item's current stay. A `pop` action (`sync.remove`, the **Pop** button on the Working-on card). Pop is the only way an item leaves the stack.

**Swap.** Pop the top item and push what was typed, as one change (one `append` of a `pop` and a `push` with the same `at`). `sync.swap`. Does nothing with empty text.

**Drop (stack).** Mark a buried item as not needed. A `drop` action flags it (`dropped`, `dropAction` in the reducer); it stays where it is and is popped automatically when it reaches the top. Dropping the top item is just a pop. `sync.drop`; the **Drop** button on each row under the top. "Drop" has two other meanings; see Inconsistencies.

**Auto-pop.** The pop recorded for a dropped item when it reaches the top, with the id `auto-<drop action id>` so two devices that notice it make one action. `settleDropped` in `web/sync.js`.

**Undo.** Cancel the last thing done, from the 15 second toast (`offerUndo`, `web/app.js`). For a pop or drop it is a `void` of that action (`sync.restore`); for a delete, an `undelete`; for a Later Drop, a `requeue`. Start has no undo.

**Restore.** The code's name for undo of a pop, a drop or a Later drop (`restore()` in `web/sync.js`, `web/queue.js`, `web/notes.js`), and a legacy event op that the conversion turns into a `void`. The data-model spec retires the word; see Inconsistencies.

**Void.** An action whose `ref` names an earlier action to cancel. The reducer ignores both the voided action and the void (`prepare` in `web/reduce.js`); both stay in the log.

**Delete / undelete.** Hide an item or note everywhere, as if it never existed, and bring it back. `delete` and `undelete` actions. A deleted item has `deleted: true`; a deleted note has `removed: true` (see Inconsistencies).

**Edit.** A correction. An `edit` action with no `ref` and `data.text` changes the text; one with a `ref` and `data.at` changes the time of the action it names. The original action is never changed; the latest edit wins (`prepare` in `web/reduce.js`). On screen, **Edit** in the details card (`web/edit.js`).

**Edited.** A row has `edited_at` (the `ts` of its latest edit) when its text or one of its stay's times was corrected (`editedTs`, `web/rows.js`). Shown as a small "edited" mark.

**Done today.** The list of stays that ended since local midnight, and the notes of the day, newest first (`completedToday` in `web/today.js` for stays; notes are added in `web/app.js`). One entry per stay.

**Details card.** The dialog that opens from a Done today row or the **Details** button on a stack item (`openDetails`, `renderDetails` in `web/app.js`; DOM ids `details-*`). Shows the item's timeline, all its stays, and the Edit, Push again and Delete buttons.

**Timeline.** The rows of the details card: Pushed, Paused, Back on top, Popped / Ended / Dropped, each with running totals (`timeline`, `detailsTimeline` in `web/times.js`).

**On top / Wall.** The two totals in a timeline. **On top** is how long the item was the top of the stack (`timeOnTop`, `onTop`); **Wall** is plain elapsed time since its push (`wall`, column "Wall"). Both in `web/times.js`.

**Live item.** An item whose last stay has not ended: `item.live` in the reducer (`web/reduce.js`), counted by the `interrupt_stack_items{state="live"}` metric (deleted items excluded). "Live" is also used for two other things; see Inconsistencies.

## Later and notes

**Later (the queue).** A pile of things to do later, in no order, separate from the stack. Shown as **Later** (`QUEUE_LABEL`, `web/queue.js`); called the queue in code (`state.queue`, `createQueue`, the `interrupt_stack_queue_items` metric) and `later` in `/api/state`. Its rows have `q-` ids.

**Later row.** One entry in Later. `removed` is true once it was dropped or started; `started` says which.

**Add (Later).** A `later` action with `data.text` on a new `q-` id (`queue.add`).

**Drop (Later).** Remove a row from Later. A `dequeue` action (`queue.drop`); undone by `requeue`.

**Start.** Move a Later row onto the stack: push under the derived id `s-<x>` (from `q-<x>`, `stackIdFor`), then a `start` action on the row (`queue.promote`). Each step is safe to repeat, and `reconcile` finishes a start that was interrupted.

**Note.** A short text with a time that goes straight into Done today and never touches the stack. A `note` action with `data.text` on an `n-` id (`web/notes.js`). Corrected by `edit`, removed by `delete`.

## The log

**Action.** One thing the person did, recorded once and never changed: `{n, id, ts, at, kind, target, ref?, data?, origin?}`. Stored in the `actions` table (`server/actions.ts`), and in the browser journal. `origin` is the **device id** of the device that sent it; actions sent before devices had ids, or by an older copy of the app, have none.

**Action log (the log).** The append-only `actions` table, the only source of truth. Everything shown is derived from it. Columns in `server/actions.ts`, `CREATE_ACTIONS`.

**`id` (action id).** Made by the device (`a-…`, `auto-a-…` for an auto-pop; `ev-…` and `syn-…` for converted legacy data, `imp-…` for the old rows a device imports into its journal, `web/upgrade.js`). A resend of an id the server already has is ignored.

**`n`.** The action's place in the log: the server's order of receipt, `INTEGER PRIMARY KEY AUTOINCREMENT`. State is always built in `n` order, and rows with equal start times are ordered by it (`startN`). Also the sync cursor. Exposed as the metric `interrupt_stack_seq`.

**Cursor.** The highest `n` a device has received. Sent with each sync; the server answers with every action above it (`syncActions`, `server/store.ts`; called `since` inside the server).

**Device id.** A device's own id (`d-...`), made once and kept in the journal's `meta` store (`web/journal.js`, `web/idb.js`). Sent as `device` with each sync; the server stores it as each new action's `origin`.

**Epoch.** A random id for the server's database (`meta.epoch`). If it changes, or the cursor goes backwards, the device treats the database as replaced and re-sends its whole journal (`web/journal.js`, `pass`).

**`ts` (on an action).** The server's clock when it received the action. Never sent by a client, never changed. Pending actions in the browser carry the device's clock here until acknowledged (see Inconsistencies).

**`at` (on an action).** When the person says it happened. Never later than `ts` (clamped by `put`, `server/actions.ts`), never changed. An edit's `data.at` is a corrected `at` for the action its `ref` names.

**Effective time.** An action's `at` after the latest edit that points at it (`eff` in `prepare`, `web/reduce.js`).

**Kind.** The action's type, a plain string. The full list is `KINDS` in `server/store.ts`: `push`, `push-again`, `pop`, `drop`, `edit`, `void`, `delete`, `undelete` (items), `note` (notes), `later`, `dequeue`, `requeue`, `start` (Later). Each target takes only some kinds (`KINDS_FOR`, `server/store.ts`): items the item kinds, notes `note` with `edit`, `void`, `delete` and `undelete`, Later rows the Later kinds with `edit` and `void`. The server refuses a kind on the wrong target and any `data` key the kind does not allow. The reducer ignores a kind it does not know.

**Target.** The id of what an action acts on. The prefix says what it is: `s-` an item, `q-` a Later row, `n-` a note (`TARGET_RE`, `server/store.ts`; `kindOf`, `web/reduce.js`). Other ids are not targets: `a-` action ids, `auto-` auto-pops, `ev-`/`syn-` converted legacy actions, `imp-` imported old browser rows.

**`ref`.** On an `edit` (time) or a `void`: the id of the earlier action it corrects or cancels.

**`data`.** The action's JSON payload: `text` (push, later, note, text edit), `at` (time edit), `from` (push made from another item; pushes recorded before the rename carry `origin`, which the reducer still reads, and the legacy `items.origin` column means the same), `synth` (converted guess).

**Reducer.** `reduce` and `apply` in `web/reduce.js`: turns the log into state (`{log, seen, items, notes, queue}`). The same file runs on the server and in the browser.

**Projection.** What the reducer derives for one target (`project.items`, `project.notes`, `project.queue` in `web/reduce.js`). An item's projection holds its stays as `raw` (start and end actions), which `project.items` turns into `intervals`. The spec's word for the derived tables; the server does not store them, it re-reduces on demand (`store.state()`).

**Row.** A flat record the screens and `/api/state` read, made from the reducer's state by `web/rows.js`. One item row per stay (`itemRows`, made by `itemStays` for one item), plus `queueRows` (`queueRow`) and `noteRows` (`noteRow`). In rows, `ts` and `at` mean something else; see Inconsistencies.

**Row id.** `<itemId>` for the first stay, `<itemId>~<k>` for later ones (`rowId`, `parseRowId`, `web/rows.js`). `itemId` is the target; `k` is the stay's index.

**`startAction` / `endAction`.** On an item row, the ids of the actions that start and end that stay: what a time edit's `ref` points at.

**`startN`.** On every row, the `n` of the action that started it (the stay's push, the `note`, the `later`); null while that action is pending. The tie-break in `byTop`.

**`synth`.** `data.synth: true` marks an action made up by the conversion for rows older than the event log (`convertLegacy`, `server/actions.ts`); its `ts` is a guess.

## Sync and the device

**Journal.** The browser's copy of the log: every action this device made or received, in IndexedDB `interrupt-stack-journal`, store `actions` (`web/journal.js`, `web/idb.js`).

**Pending.** An action this device made that the server has not yet sent back. Saved with `sent: false`; the status shows it as "N unsent" (`web/status-text.js`). The state is acked actions in `n` order, then pending ones in the order they were made.

**Acked (acknowledged).** An action the server has sent back with its `n` and `ts`. Saved with `sent: true`.

**Append.** Record new actions locally (`journal.append`): stamp them, add them to pending, redraw, then sync.

**Refresh.** After an acknowledgement or a refusal, bring the journal's state up to date for only the targets it touches: a target whose actions only grew at the end has them applied, any other is rebuilt from its own actions with `retarget` (`refresh`, `web/journal.js`). A server replacement drops the state instead (`invalidate`) and it is rebuilt on the next ask.

**Retarget.** Replace one target's actions in a reduced state and project that target again, giving what `reduce` would give for it (`retarget`, `web/reduce.js`).

**Revision.** A number the journal bumps on every change to its state (`journal.revision()`), so views know when to look again.

**Row view.** A cached list of rows over one table of the journal's state (`items`, `notes` or `queue`), derived again only for projection objects that are new since the last look (`rowView`, `web/rows.js`).

**Sync.** One `POST /api/sync` with `{epoch, cursor, device, actions}`; the answer is `{epoch, cursor, actions, more, rejected}` (`pass` in `web/journal.js`, `postSync` in `server/app.ts`). Also the one server-sent event (`event: sync`, data = the latest `n`) that tells devices to run one.

**Rejected / refused.** Actions the server would not store, reported by id in `rejected`. The device drops them and shows "Sync problem" (`refused` in `web/journal.js`).

**Static version / local.** The app with no server (`LOCAL_ONLY` in `web/config.js`; `local` in the journal). Nothing is sent; every action is settled at once.

**Legacy tables.** `items`, `queue`, `notes`, `events` in SQLite: the record from before the log, no longer written, converted once by migration 1 (`server/store.ts`, `server/actions.ts`).

## Inconsistencies

Places where one word means two things, or one thing has two words. Each has a recommended single meaning. No code is changed here.

1. **`ts` and `at` mean different things on actions and on rows.** On an action (`server/actions.ts:5`, `web/reduce.js:3`) `ts` is server receipt and `at` the person's time. On an item row (`web/rows.js:35-36`) `ts` is the stay's start and `at` its end, both the person's (effective) times; `/api/state` and `/api/day` filter and sort on those (`server/app.ts:167-178`). The edit code follows the row meaning (`web/sync.js:128,138-139`, `web/edit.js:15-19,30-31`, `web/notes.js:36,43`), and `web/times.js` reads `x.ts`/`x.at` as start/end throughout. Recommend: keep `ts`/`at` for actions only; rename row fields `startAt`/`endAt` (notes: `at`).
2. **Pending actions carry the device clock in `ts`.** `web/journal.js:7,205` stamps `ts = now` on the device; `web/journal.js:82` sorts pending by it, and `editedTs` (`web/rows.js:17`) reads `a.ts`, so `edited_at` changes value when an edit is acked. Recommend: `ts` is only ever the server's; pending actions have none (order them by when they were appended).
3. **`queueRows` and `noteRows` duplicate or rename times.** `web/rows.js:53` sets `ts: q.at, at: q.at`; `web/rows.js:61` puts the note's person time in `ts`, while the reducer's note has both `at` and a server `ts` (`web/reduce.js:86,94`). Recommend: one field, `at`, for the person's time on both.
4. **`seq: 0` was a dead field.** Resolved (#57): rows carry `startN` instead, and ties in stack, Later and note order break on it.
5. **`n` is exposed as `interrupt_stack_seq`.** `server/app.ts:72-74`. Recommend: call the log's counter `n` (or "cursor") everywhere.
6. **Two kinds of `origin`.** Resolved (#56): `origin` is the device that sent an action; the item a push was made from is `data.from`. Old pushes' `data.origin` and the legacy `items.origin` column are read as `from`.
7. **Interval vs stay.** The reducer and spec say `intervals` (`web/reduce.js:72-78`, spec section 2); rows, the README and the UI say stay (`web/rows.js:3-4`, `web/app.js:522-523`). Recommend: "stay" in prose and UI; it is fine for `intervals` to stay as the reducer's field name if this glossary records that they are the same thing.
8. **"Drop" means three things.** A stack `drop` action that flags a buried item (`web/sync.js:100-110`); the Later **Drop** button, which is a `dequeue` (`web/queue.js:48-51`); and the timeline row kind `dropped`, which is computed from times and means "ended from underneath something still on top", whether or not a `drop` action exists (`web/times.js:52,74-79,171`). The CSS class `drop` is also on the **Details** buttons (`web/app.js:100,146`). Recommend: "drop" for the stack action only; call the Later one "remove" on screen or in code consistently, and rename the timeline kind (for example `ended-under`).
9. **"Restore" was retired but is still the code's word for undo.** Spec decision 5 (`docs/superpowers/specs/2026-11-23-data-model-design.md:327`) retires it; `restore()` remains in `web/sync.js:113`, `web/queue.js:54`, `web/notes.js:56`, and is called from `web/app.js:668-669`. Recommend: "undo" (`void`, `requeue`, `undelete` underneath).
10. **`removed` means four things.** On an item row, the stay has ended (`web/rows.js:37`); on a note, it was deleted (`web/reduce.js:89`); on a Later row, it was dropped or started (`web/reduce.js:104-105`); in the metrics, `state="removed"` is ended items (`server/app.ts:67`, `server/store.ts:43,218`). Items use `deleted` for deletion (`web/reduce.js:51,67`). The undo toast says "Removed:" for a pop or drop (`web/app.js:636`). Recommend: `ended` for stays, `deleted` for deletion on both items and notes, `removed` for Later only.
11. **`remove()` is pop on the stack and delete on notes.** `web/sync.js:95` vs `web/notes.js:50`. Recommend: `pop()` and `delete()`.
12. **"Start" is the Later operation and also every module's initialiser.** The `start` kind and **Start** button vs `queue.promote` (`web/queue.js:64`), while `start()` on the journal, stack, queue and notes means "load and begin" (`web/journal.js:182`, `web/sync.js:54`, `web/queue.js:31`, `web/notes.js:17`). Recommend: rename `promote` to `startRow` (or similar) so the code says start where the UI does; leave the initialisers.
13. **"Live" means three things.** `item.live` (last stay not ended, `web/reduce.js:78`); `live` inside `prepare` (the actions left after voids, `web/reduce.js:39`); and a "live" Later row (not removed, `web/queue.js:77`, README "Queue"). Recommend: "live" only for an item on the stack; call the others "effective actions" and "queued".
14. **Queue vs Later.** Code says queue (`state.queue`, `createQueue`, `queueRows`, `interrupt_stack_queue_items`), the action kind and `/api/state` key say `later` (`server/app.ts:177`), and the screen says Later. The queue metric's help text calls its rows "items" (`server/app.ts:68`). This is deliberate (`QUEUE_LABEL`), but "item" should mean a stack item only. Recommend: "Later" in prose, "queue" in code, and "rows" (not items) for its entries.
15. **`edited_at` holds a `ts`.** `web/rows.js:42,61` name the latest edit's receipt time `edited_at`, though `_at` elsewhere means the person's time. Recommend: `edited_ts`, or document it as receipt time.
16. **`web/edit.js` is labelled PROTOTYPE** (`web/edit.js:1`) but is the details card's live edit logic, imported by `web/app.js:11`. Recommend: drop the label.
17. **Pending vs unsent vs `sent: false`.** The journal says pending (`web/journal.js:34`), storage says `sent: false` (`web/journal.js:79,89`), and the status and README say unsent (`web/status-text.js:15`, README "How it works"). Recommend: "pending" in code and docs; "unsent" is fine as the on-screen word if this glossary records it.
18. **One number, four names: cursor, `since`, "counter", `actionsCursor()`.** A device's highest received `n` is the cursor (`web/journal.js`); inside the server the same number is `since` (`syncActions`, `server/store.ts`, `postSync`, `server/app.ts`); the README and `web/events.js` call the stream's version a "counter"; and `actionsCursor()` (`server/store.ts`) is the server's own highest `n`, which is not a cursor. Recommend: `cursor` for the highest `n` a device has, and `lastN()` for the server's highest.
19. **Static version: `LOCAL_ONLY`, `local`, "static".** The config flag is `LOCAL_ONLY` (`web/config.js`, `web/app.js`), the journal, sync and status code take a `local` option (`web/journal.js`, `web/sync.js`, `web/upgrade.js`, `web/status-text.js`), and the README, `scripts/build-static.ts` and the Debug panel (`mode: "static"`) say static. Recommend: "static" everywhere (`STATIC`, `opts.static`).
20. **Rejected vs refused.** The wire key is `rejected` (`server/store.ts`, `web/journal.js`); the journal's list, the Sync problem status and the README say refused (`refused`, `web/journal.js`; `web/status-text.js`). Recommend: "rejected", since it is already the wire key.
21. **Acked vs acknowledged.** Both spellings are used for the same state (`acked` in `web/journal.js`, `web/rows.js` and the tests; "acknowledged" in `web/journal.js` comments and the README). Recommend: "acked" in code and docs.
22. **Device id, `device` and `origin`.** One thing (which device made an action) has three names: `device` on `POST /api/sync` (`server/app.ts`), `origin` on stored actions (the SQLite column, `/api/sync` answers and the journal), and "device id" here. Recommend: `device` everywhere, which needs a SQLite column rename, a sync answer change and a journal that reads both names for stored actions. Keeping `origin` as the stored name would be documenting the clash, which is what this section is trying to stop.
23. **`edited_at` is the only snake_case row field.** Every other row field is camelCase (`startAt`, `endAt`, `startN`, `madeAt`) and the reducer's helper is `editedAt` (`web/rows.js`; read in `web/times.js` and `web/app.js`). It is a field on `/api/state` rows. Recommend: `editedAt`. The legacy SQLite `edited_at` column is old data and stays.
24. **Details "panel" vs "card".** The glossary, the README and most of `web/times.js` and `style.css` say card; `web/app.js`, `web/edit.js`, `web/times.js` comments and `style.css` say panel. Recommend: "card".
25. **Done today vs `completedToday`; finished vs ended.** `completedToday` (`web/today.js`) builds the Done today list. "Finished" (`web/sync.js`, `web/app.js`, README, the Done today entry above) and "ended" (rows, `web/times.js`, the timeline's Ended) name the same state. Recommend: `doneToday`, and "ended".
26. **Timeline entries are called "rows".** `timeline` returns `rows` and `row()` (`web/times.js`), and the Timeline entry above says "the rows of the details card", which clashes with **Row** (`web/rows.js`). Recommend: "timeline entries".
