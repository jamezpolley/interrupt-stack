// Views over the reducer's state (reduce.js) in the shape the screens read: plain rows with ts, at and removed.
//
// An item can have several stays on the stack (push, pop, push again, pop ...), and the times, Done today and the details
// all think in "a push and a pop". So each STAY is one row: the first keeps the item's id, later ones are `<id>~<k>`.
// A row has `itemId` (what an action targets), `k` (which stay), and the ids of the actions that start and end the stay,
// which is what a time correction points at.

export const rowId = (itemId, k) => (k === 0 ? itemId : `${itemId}~${k}`);
export function parseRowId(id) {
  const i = id.indexOf("~");
  return i < 0 ? { itemId: id, k: 0 } : { itemId: id.slice(0, i), k: Number(id.slice(i + 1)) };
}

// When the person last corrected this item: an edit of its text, or of a time of one of the stay's actions.
function editedTs(acts, ids) {
  let t = null;
  for (const a of acts) if (a.kind === "edit" && (a.ref ? ids.has(a.ref) : typeof a.data?.text === "string")) t = a.ts;
  return t;
}

/**
 * Newest first, for the stack, Later and notes: by start time (`ts`), then by `startN`, the `n` of the action that started
 * the row, so every device agrees. A pending action has no `n` yet (null): it goes after every acked one. Then by id.
 */
export function byTop(a, b) {
  if (a.ts !== b.ts) return b.ts - a.ts;
  const an = a.startN ?? Infinity;
  const bn = b.startN ?? Infinity;
  if (an !== bn) return an < bn ? 1 : -1;
  return a.id < b.id ? 1 : -1;
}

/** One row per stay of every item. */
export const itemRows = (state) => Object.values(state.items).flatMap((it) => itemStays(state, it));

/** One row per stay of one item. */
export function itemStays(state, it) {
  const out = [];
  const acts = state.log[it.id] ?? [];
  it.intervals.forEach((iv, k) => {
    const ended = !!iv.end;
    const edited = editedTs(acts, new Set([iv.start.action, iv.end?.action]));
    out.push({
      id: rowId(it.id, k),
      itemId: it.id,
      k,
      stays: it.intervals.length,
      text: it.text,
      ts: iv.start.at,
      at: ended ? iv.end.at : iv.start.at,
      removed: ended,
      startAction: iv.start.action,
      startN: iv.start.n,
      ...(ended ? { endAction: iv.end.action } : {}),
      ...(it.from && k === 0 ? { from: it.from } : {}),
      ...(edited !== null ? { edited_at: edited } : {}),
      ...(it.deleted ? { deleted: true } : {}),
      ...(!ended && it.dropped ? { dropped: true, dropAction: it.dropAction } : {}),
    });
  });
  return out;
}

/** The Later queue's rows. */
export const queueRows = (state) => Object.values(state.queue).map(queueRow);
export const queueRow = (q) => ({ id: q.id, text: q.text, ts: q.at, at: q.at, removed: q.removed, started: q.started, startN: q.n });

/** The notes' rows. */
export const noteRows = (state) => Object.values(state.notes).map((n) => noteRow(state, n));
export function noteRow(state, n) {
  const acts = state.log[n.id] ?? [];
  const edited = editedTs(acts, new Set([n.action]));
  return { id: n.id, text: n.text, ts: n.at, removed: n.removed, action: n.action, startN: n.n, ...(edited !== null ? { edited_at: edited } : {}) };
}

/**
 * The rows of one table of the journal's state (`items`, `notes` or `queue`), indexed by id. `rowsOf(state, x)` gives the
 * rows of one entry; they are derived again only for entries the reducer has projected anew since.
 */
export function rowView(journal, table, rowsOf) {
  const derived = new WeakMap(); // projected entry -> its rows
  let cache = null;
  const current = () => {
    const rev = journal.revision();
    if (cache?.rev !== rev) {
      const st = journal.state();
      const rows = [];
      for (const x of Object.values(st[table])) {
        let r = derived.get(x);
        if (!r) derived.set(x, (r = rowsOf(st, x)));
        rows.push(...r);
      }
      cache = { rev, rows, byId: new Map(rows.map((r) => [r.id, r])) };
    }
    return cache;
  };
  return { rows: () => current().rows, row: (id) => current().byId.get(id) ?? null };
}
