// The client's journal: every action this device made or received, the state the shared reducer (reduce.js) derives from
// them, and the sync of that journal with the server over the actions wire (POST /api/sync with `actions`).
//
// Nothing here knows about the stack, the queue or notes: sync.js, queue.js and notes.js are views over this state. No
// browser globals: storage and fetch are injected, so it runs under `bun test`.
//
// A local action gets `at` = now from this device's clock and is *pending* until the server answers with it again,
// carrying the server's `ts` (receipt time) and its place in the log (`n`). A pending action has no `ts`; its `madeAt`
// (this device's clock when it was made) only keeps pending actions in order across a reload.
// The state is always the reduction of the acknowledged actions in `n` order followed by the pending ones in the order
// they were made, so another device's action that arrives later but sits earlier in the log slots into its place. The
// state is advanced in place: an append is applied onto it, and an acknowledgement rebuilds only the targets it touches
// (see `refresh`).
import { apply, reduce, retarget } from "./reduce.js";
import { BATCH, SYNC_URL, SyncFailure, assertUsable, describeResponse } from "./net.js";

async function readJson(res) {
  let text = null;
  try {
    text = await res.text();
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || typeof data.cursor !== "number" || !Array.isArray(data.actions)) throw new Error("not a sync reply");
    return data;
  } catch {
    throw new SyncFailure({ kind: "bad-reply" }, res, text);
  }
}

const newDevice = () => `d-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const newId = () => `a-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;

/**
 * `storage`: `{ load() -> {actions, cursor, epoch, device}, putAction(a), deleteAction(id), setCursor(n), setEpoch(e), setDevice(d) }`.
 * `device` is this device's own id, made once and kept; the server records it as the origin of each action sent.
 * `local` is the static version: nothing is sent anywhere, so every action stays pending-free and there is no network use.
 */
export function createJournal({ storage, fetch, now = () => Date.now(), online = () => true, onChange = () => {}, onStatus = () => {}, local = false, makeId = newId }) {
  const acked = new Map(); // id -> action with `n`
  let pending = []; // local actions the server has not acknowledged, in the order they were made
  let cursor = 0;
  let epoch = null;
  let device = null;
  let state = local ? "local" : "syncing";
  let lastFailure = null;
  let lastError = null;
  let storageFailed = false;
  let running = null;
  let rerun = false;
  let loaded = null;
  let view = null; // the reduced state, advanced as the journal changes; null until first asked for
  let revision = 0; // bumped on every change to the state, so views know when to look again
  const refused = []; // actions the server refused: { id, kind, target, error }, for the Debug panel; they are dropped

  const status = () => ({ state, pending: pending.length, ...(!local && epoch === null ? { neverSynced: true } : {}), ...(lastError && state !== "syncing" ? { error: lastError } : {}), ...(storageFailed ? { storageFailed: true } : {}) });
  const setState = (s, error = null) => {
    state = s;
    lastError = error;
    if (!error) lastFailure = null;
    onStatus(status());
  };
  async function safe(fn) {
    try {
      await fn();
    } catch {
      storageFailed = true;
    }
  }

  const ordered = () => [...[...acked.values()].sort((a, b) => a.n - b.n), ...pending];
  const invalidate = () => ((view = null), revision++);
  /** The state the reducer derives from everything this device knows. */
  const stateNow = () => (view ??= reduce(ordered()));

  // Bring the state up to date for the targets in `touched` (target -> ids newly acknowledged or dropped there), once
  // `acked` and `pending` hold the change. A target whose actions only grew at the end has them applied; any other
  // (a pending action acknowledged, so it gains `n` and `ts` and its place changes) is rebuilt from its own actions alone.
  function refresh(touched) {
    revision++;
    if (!view) return;
    const pendingAt = new Map(pending.map((p, i) => [p.id, i]));
    const place = (a) => (pendingAt.has(a.id) ? [1, pendingAt.get(a.id)] : [0, a.n]);
    for (const [t, ids] of touched) {
      const old = view.log[t] ?? [];
      const all = new Set([...old.map((a) => a.id), ...ids]);
      const acts = [];
      for (const id of all) {
        const a = acked.get(id) ?? (pendingAt.has(id) ? pending[pendingAt.get(id)] : null);
        if (a && a.target === t) acts.push(a);
      }
      acts.sort((a, b) => {
        const [x, i] = place(a);
        const [y, j] = place(b);
        return x - y || i - j;
      });
      if (old.length <= acts.length && old.every((a, i) => a === acts[i])) for (const a of acts.slice(old.length)) apply(view, a);
      else retarget(view, t, acts);
    }
  }

  /** Loads what is saved, once; anything that syncs waits for it. */
  function load() {
    loaded ??= (async () => {
      let saved = null;
      try {
        saved = await storage.load();
      } catch {
        storageFailed = true;
      }
      cursor = saved?.cursor ?? 0;
      epoch = saved?.epoch ?? null;
      device = saved?.device ?? null;
      if (!device) {
        device = newDevice();
        await safe(() => storage.setDevice?.(device));
      }
      for (const a of saved?.actions ?? []) {
        if (a.sent === false) pending.push(a);
        else acked.set(a.id, a);
      }
      // `ts` on a pending action saved by an older copy of the app was the device clock, the same as `madeAt`.
      const made = (a) => a.madeAt ?? a.ts;
      pending.sort((a, b) => made(a) - made(b) || (a.id < b.id ? -1 : 1));
      invalidate();
    })();
    return loaded;
  }

  async function putSaved(a, sent) {
    await safe(() => storage.putAction({ ...a, sent }));
  }

  async function pass() {
    setState("syncing");
    await load();
    const req = { method: "POST", url: SYNC_URL };
    try {
      const batch = pending.slice(0, BATCH);
      const wire = batch.map(({ id, at, kind, target, ref, data }) => ({ id, at, kind, target, ...(ref ? { ref } : {}), ...(data ? { data } : {}) }));
      const res = await fetch(SYNC_URL, { redirect: "manual", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ epoch, cursor, device, actions: wire }) });
      assertUsable(res);
      const data = await readJson(res);

      const replaced = data.cursor < cursor || (epoch && data.epoch && data.epoch !== epoch);
      if (replaced) {
        // The server's database was replaced (its epoch changed, or its numbering went backwards). Start over: everything
        // this device holds becomes pending again and is sent in order, so the server is rebuilt from the journal.
        cursor = 0;
        epoch = data.epoch ?? null;
        const all = ordered();
        acked.clear();
        pending = all.map((a) => ({ id: a.id, madeAt: a.ts ?? a.madeAt, at: a.at, kind: a.kind, target: a.target, ...(a.ref ? { ref: a.ref } : {}), ...(a.data ? { data: a.data } : {}) }));
        invalidate();
        for (const a of pending) await putSaved(a, false);
        await safe(() => storage.setCursor(0));
        await safe(() => storage.setEpoch?.(epoch));
        rerun = true;
        onChange();
        return;
      }
      if (data.epoch && data.epoch !== epoch) {
        epoch = data.epoch;
        await safe(() => storage.setEpoch?.(epoch));
      }

      // What the server did with each action: stored (it comes back below, stamped) or refused (dropped, and reported).
      // The journal and the state change together, before anything is saved, so they never disagree in between.
      const rejected = data.rejected ?? {};
      const refusedNow = [];
      const touched = new Map();
      const touch = (t, id) => (touched.get(t) ?? touched.set(t, new Set()).get(t)).add(id);
      const pendingById = new Map(pending.map((p) => [p.id, p]));
      const gone = new Set();
      for (const [id, why] of Object.entries(rejected)) {
        const a = pendingById.get(id);
        if (!a || gone.has(id)) continue;
        gone.add(id);
        touch(a.target, id);
        refused.push({ id, kind: a.kind, target: a.target, error: why?.error ?? "refused" });
        refusedNow.push({ id, error: why?.error ?? "refused" });
      }
      for (const a of data.actions) {
        const was = pendingById.get(a.id) ?? acked.get(a.id);
        if (was) touch(was.target, a.id);
        touch(a.target, a.id);
        gone.add(a.id);
        acked.set(a.id, a);
      }
      pending = pending.filter((p) => !gone.has(p.id));
      refresh(touched);
      cursor = data.cursor;
      for (const { id } of refusedNow) await safe(() => storage.deleteAction?.(id));
      for (const a of data.actions) await putSaved(a, true);
      await safe(() => storage.setCursor(cursor));
      if (refusedNow.length) {
        lastFailure = { at: now(), request: req, online: online(), response: { status: 400, statusText: "change refused", type: res.type ?? "", redirected: false, url: res.url ?? "", headers: [["content-type", "application/json"]], body: JSON.stringify(refusedNow) } };
      }
      onChange();
      if (refusedNow.length) setState("error", { kind: "client-error", status: 400 });
      else setState(pending.length ? "syncing" : "synced");
      if (data.more || pending.length) rerun = true;
    } catch (e) {
      const detail = { at: now(), request: req, online: online() };
      if (e instanceof SyncFailure && e.res) detail.response = await describeResponse(e.res, e.body);
      else if (!(e instanceof SyncFailure)) detail.error = { name: e?.name ?? "Error", message: String(e?.message ?? e) };
      lastFailure = detail;
      setState("offline", e instanceof SyncFailure ? e.error : { kind: online() ? "unreachable" : "no-network" });
    }
  }

  function syncNow() {
    if (local) return Promise.resolve();
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          await pass();
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  /**
   * The live stream's `sync` event carries the server's counter. Equal to the cursor with nothing to send means this device
   * already has everything (often its own change coming back), so no request is made. Anything else syncs: a higher counter,
   * a lower one (the database may have been replaced), or none.
   */
  function syncIfBehind(n) {
    if (local) return Promise.resolve();
    if (!running && Number(n) === cursor && Number.isSafeInteger(cursor) && !pending.length) return Promise.resolve();
    return syncNow();
  }

  return {
    load,
    /** Reads what is saved and syncs once. */
    async start() {
      await load();
      onChange();
      if (local) return onStatus(status());
      await syncNow();
    },
    /** The state derived from every action this device knows (see reduce.js). */
    state: stateNow,
    /** A number that changes whenever the state does. */
    revision: () => revision,
    /** Every action, acknowledged ones in log order, then pending ones. */
    actions: ordered,
    has: (id) => acked.has(id) || pending.some((p) => p.id === id),
    /**
     * Records one or more actions made now, together: one redraw, one status update, one sync. Each is
     * `{ kind, target, ref?, data?, at?, id? }`. An id already known is not recorded again (so a retried action is one action).
     */
    async append(list) {
      await load();
      storageFailed = false;
      const t = now();
      const made = [];
      for (const x of list) {
        const id = x.id ?? makeId();
        if (acked.has(id) || pending.some((p) => p.id === id)) continue;
        const a = { id, madeAt: t, at: Math.min(x.at ?? t, t), kind: x.kind, target: x.target, ...(x.ref ? { ref: x.ref } : {}), ...(x.data ? { data: x.data } : {}) };
        made.push(a);
        // Local: nothing to send, so the action is as settled as it will ever be.
        if (local) acked.set(id, { ...a, n: acked.size + 1 });
        else pending.push(a);
        // Appended after everything known, so it applies onto the state as it stands.
        if (view) apply(view, local ? acked.get(id) : a);
      }
      if (!made.length) return [];
      revision++;
      for (const a of made) await putSaved(a, local ? true : false);
      onChange();
      onStatus(status());
      syncNow().catch(() => {});
      return made;
    },
    syncNow,
    syncIfBehind,
    status,
    lastFailure: () => lastFailure,
    /** Actions the server refused (and so were dropped), newest last. */
    refused: () => [...refused],
    onStatus: () => onStatus(status()),
    local,
  };
}
