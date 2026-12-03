import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app";
import { openStore } from "../server/store";
import { createSync } from "./sync.js";
import { createQueue, stackIdFor } from "./queue.js";
import { createNotes } from "./notes.js";
import { reduce } from "./reduce.js";
import { itemRows, noteRows, queueRows } from "./rows.js";

const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

function newServer(now) {
  const store = openStore(":memory:", now ? { now } : {});
  const dir = mkdtempSync(join(tmpdir(), "ist-journal-"));
  writeFileSync(join(dir, "index.html"), "x");
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, app: createApp(store, { webDir: dir }) };
}

function memStorage() {
  const actions = new Map();
  let cursor = 0;
  let epoch = null;
  let device = null;
  return {
    load: async () => ({ actions: [...actions.values()].map((a) => ({ ...a })), cursor, epoch, device }),
    setDevice: async (d) => void (device = d),
    putAction: async (a) => void actions.set(a.id, { ...a }),
    deleteAction: async (id) => void actions.delete(id),
    setCursor: async (n) => void (cursor = n),
    setEpoch: async (e) => void (epoch = e),
    _actions: actions,
  };
}

// A shared "network": every client talks to server.current.app; an offline client throws like a device with no signal.
function world(serverNow) {
  const server = { current: newServer(serverNow) };
  const mkClient = (opts = {}) => {
    const ctl = { online: true, loseReply: false, calls: 0 };
    const storage = opts.storage ?? memStorage();
    const statuses = [];
    const fetch = async (path, init = {}) => {
      ctl.calls++;
      if (!ctl.online) throw new TypeError("network down");
      const res = await server.current.app.fetch(new Request("http://t" + path, init));
      if (ctl.loseReply) {
        ctl.loseReply = false;
        throw new TypeError("reply lost");
      }
      return res;
    };
    const sync = createSync({ storage, fetch, now: opts.now, onChange: opts.onChange, onStatus: (s) => statuses.push(s) });
    const queue = createQueue({ stack: sync, now: opts.now });
    const notes = createNotes({ stack: sync, now: opts.now });
    return { sync, queue, notes, ctl, storage, statuses };
  };
  return { server, mkClient };
}

const served = (w) => Object.values(w.server.current.store.state().items).map((i) => ({ text: i.text, live: i.live, deleted: i.deleted, first: i.intervals[0] }));
const texts = (c) => c.sync.stack().map((i) => i.text);
const started = async (c) => (await c.sync.start(), c);

describe("the journal and the stack over it", () => {
  test("a push shows at once, even offline, and syncs when there is a connection", async () => {
    const w = world();
    const a = w.mkClient();
    a.ctl.online = false;
    await a.sync.start();
    await a.sync.push("first");
    expect(texts(a)).toEqual(["first"]);
    expect(a.sync.status().pending).toBe(1);
    expect(served(w)).toEqual([]);
    a.ctl.online = true;
    await a.sync.syncNow();
    expect(a.sync.status().pending).toBe(0);
    expect(served(w).map((i) => i.text)).toEqual(["first"]);
  });

  test("each device sends its own id, kept in its storage, and the server records it as origin", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const b = await started(w.mkClient());
    await a.sync.push("from a");
    await b.sync.push("from b");
    await a.sync.syncNow();
    await b.sync.syncNow();
    const origins = () => w.server.current.store.actions().map((x) => x.origin);
    const [da, db] = origins();
    expect(da).toMatch(/^d-[a-z0-9]+$/);
    expect(db).toMatch(/^d-[a-z0-9]+$/);
    expect(da).not.toBe(db);
    const again = await started(w.mkClient({ storage: a.storage })); // the same device, reopened
    await again.sync.push("again");
    await again.sync.syncNow();
    expect(origins()[2]).toBe(da);
  });

  test("two devices converge, and each sees what the other did", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const b = await started(w.mkClient());
    await a.sync.push("from a");
    await b.sync.syncNow();
    expect(texts(b)).toEqual(["from a"]);
    await b.sync.push("from b");
    await a.sync.syncNow();
    expect(texts(a).sort()).toEqual(["from a", "from b"]);
    await b.sync.remove(b.sync.stack().find((r) => r.text === "from a").id);
    await a.sync.syncNow();
    expect(texts(a)).toEqual(["from b"]);
    expect(a.sync.allItems().find((r) => r.text === "from a").removed).toBe(true);
  });

  test("several offline changes reach the server one by one, not as one net change", async () => {
    const w = world();
    const a = await started(w.mkClient());
    a.ctl.online = false;
    const p = await a.sync.push("task");
    await a.sync.remove(p.id);
    await a.sync.restore(p.id);
    await a.sync.remove(p.id);
    a.ctl.online = true;
    await a.sync.syncNow();
    expect(w.server.current.store.actions().map((x) => x.kind)).toEqual(["push", "pop", "void", "pop"]);
  });

  test("a reply that was lost is resent and does not make a second copy", async () => {
    const w = world();
    const a = await started(w.mkClient());
    a.ctl.loseReply = true;
    await a.sync.push("once");
    await a.sync.syncNow();
    expect(w.server.current.store.actions()).toHaveLength(1);
    expect(a.sync.status().pending).toBe(0);
    expect(texts(a)).toEqual(["once"]);
  });

  test("the stream's counter: a sync is skipped only when it equals the cursor and nothing is waiting to be sent", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const b = await started(w.mkClient());
    await a.sync.push("from a");
    await a.sync.syncNow();
    const calls = () => a.ctl.calls;
    let before = calls();
    await a.sync.journal.syncIfBehind(1); // a's own change coming back
    expect(calls()).toBe(before);
    await b.sync.push("from b");
    await b.sync.syncNow();
    await a.sync.journal.syncIfBehind(2);
    expect(calls()).toBe(before + 1);
    expect(texts(a).sort()).toEqual(["from a", "from b"]);
    before = calls();
    await a.sync.journal.syncIfBehind(1); // lower than the cursor: the database may have been replaced
    expect(calls()).toBe(before + 1);
    a.ctl.online = false;
    await a.sync.push("waiting");
    await a.sync.syncNow();
    a.ctl.online = true;
    before = calls();
    await a.sync.journal.syncIfBehind(2); // equal, but something is waiting
    expect(calls()).toBe(before + 1);
    expect(a.sync.status().pending).toBe(0);
    before = calls();
    await a.sync.journal.syncIfBehind("x"); // not a number: sync
    expect(calls()).toBe(before + 1);
  });

  test("swap pops the top and pushes the new one as one change", async () => {
    const w = world();
    const a = await started(w.mkClient());
    await a.sync.push("old");
    const r = await a.sync.swap("new");
    expect(r.removed.text).toBe("old");
    expect(texts(a)).toEqual(["new"]);
  });

  test("undo of a pop is a void: the item never left, with one stay", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const p = await a.sync.push("x");
    await a.sync.remove(p.id);
    expect(texts(a)).toEqual([]);
    await a.sync.restore(p.id);
    expect(texts(a)).toEqual(["x"]);
    expect(a.sync.allItems()).toHaveLength(1);
  });

  test("push again adds a stay to the same item and keeps the earlier one", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const p = await a.sync.push("x");
    await a.sync.remove(p.id);
    const again = await a.sync.pushAgain(p.id);
    expect(again.itemId).toBe(p.id);
    await a.sync.remove(again.id);
    const stays = a.sync.allItems();
    expect(stays.map((r) => r.id)).toEqual([p.id, `${p.id}~1`]);
    expect(stays.every((r) => r.removed)).toBe(true);
    expect(await a.sync.pushAgain(p.id).then((r) => r.id)).toBe(`${p.id}~2`);
    expect(await a.sync.pushAgain(p.id)).toBeNull(); // on the stack already
  });

  test("dropping a buried item flags it; it is popped by itself when it reaches the top, once, even with two devices", async () => {
    let t = 10_000_000;
    const tick = () => (t += 10); // pushes made in the same millisecond have no order, so give each its own
    const w = world(tick);
    const a = await started(w.mkClient({ now: tick }));
    const b = await started(w.mkClient({ now: tick }));
    const one = await a.sync.push("one");
    await a.sync.push("two");
    await a.sync.push("three");
    await a.sync.drop(one.id);
    await a.sync.syncNow();
    expect(texts(a)).toEqual(["three", "two", "one"]); // still on the stack, flagged
    expect(a.sync.stack().find((r) => r.id === one.id).dropped).toBe(true);
    await b.sync.syncNow();
    await a.sync.remove(a.sync.stack()[0].id); // pop three
    await a.sync.remove(a.sync.stack()[0].id); // pop two: "one" reaches the top
    expect(texts(a)).toEqual([]); // and is popped by itself
    await a.sync.syncNow();
    await b.sync.syncNow(); // b notices it too, and makes the same pop
    expect(texts(b)).toEqual([]);
    expect(w.server.current.store.actions().filter((x) => x.kind === "pop" && x.target === one.id)).toHaveLength(1);
  });

  test("undoing the automatic pop of a dropped item brings it back for good", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const one = await a.sync.push("one");
    await a.sync.push("two");
    await a.sync.drop(one.id);
    await a.sync.remove(a.sync.stack()[0].id);
    expect(texts(a)).toEqual([]);
    await a.sync.restore(one.id);
    expect(texts(a)).toEqual(["one"]);
    expect(a.sync.stack()[0].dropped).toBeUndefined();
  });

  test("dropping the top item just pops it", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const p = await a.sync.push("x");
    await a.sync.drop(p.id);
    expect(texts(a)).toEqual([]);
  });

  test("a correction is an action that points at the one it corrects, and the first report stays in the log", async () => {
    let t = 10_000_000;
    const w = world(() => t);
    const a = await started(w.mkClient({ now: () => t }));
    const p = await a.sync.push("old");
    t += 60_000;
    await a.sync.remove(p.id);
    t += 60_000;
    const done = a.sync.allItems()[0];
    const edited = await a.sync.edit(p.id, { text: "new", startAt: done.startAt - 1000, endAt: done.endAt + 5000 });
    expect(edited).toMatchObject({ text: "new", startAt: done.startAt - 1000, endAt: done.endAt + 5000 });
    expect(edited.edited_at).toBeDefined();
    await a.sync.syncNow();
    const log = w.server.current.store.actions();
    expect(log.find((x) => x.kind === "push").at).toBe(done.startAt); // never rewritten
    expect(log.filter((x) => x.kind === "edit")).toHaveLength(3);
    expect(served(w)[0]).toMatchObject({ text: "new", first: { start: { at: done.startAt - 1000 } } });
  });

  test("edit on an item on the stack changes its title and push time, and ignores an end time", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const p = await a.sync.push("old");
    expect(await a.sync.edit(p.id, { endAt: 5 })).toBeNull();
    expect((await a.sync.edit(p.id, { startAt: p.startAt - 60_000 })).startAt).toBe(p.startAt - 60_000);
    expect((await a.sync.edit(p.id, { text: "new" })).text).toBe("new");
  });

  test("edit refuses a time in the future, so the pending time is the time the server stores", async () => {
    let t = 10_000_000;
    const w = world(() => t);
    const a = await started(w.mkClient({ now: () => t }));
    const p = await a.sync.push("x");
    t += 60_000;
    expect(await a.sync.edit(p.id, { startAt: t + 60_000 })).toBeNull(); // within the server's skew allowance, still refused here
    const done = await a.sync.edit(p.id, { startAt: t });
    expect(done.startAt).toBe(t);
    await a.sync.syncNow();
    expect(a.sync.stack()[0].startAt).toBe(t);
    expect(served(w)[0].first.start.at).toBe(t);
    await a.sync.remove(p.id);
    expect(await a.sync.edit(p.id, { endAt: t + 1000 })).toBeNull();
  });

  test("edit refuses a time that would put a pop before its push, and keeps the rest of the edit", async () => {
    let t = 10_000_000;
    const w = world(() => t);
    const a = await started(w.mkClient({ now: () => t }));
    const p = await a.sync.push("x");
    t += 60_000;
    await a.sync.remove(p.id);
    t += 60_000;
    const r = a.sync.allItems()[0];
    expect(await a.sync.edit(p.id, { startAt: r.endAt + 1000 })).toBeNull();
    expect(await a.sync.edit(p.id, { endAt: r.startAt - 1000 })).toBeNull();
    expect(await a.sync.edit(p.id, { endAt: r.startAt - 1000, startAt: r.endAt + 1000 })).toBeNull(); // swapped
    const renamed = await a.sync.edit(p.id, { text: "y", startAt: r.endAt + 1000 });
    expect(renamed).toMatchObject({ text: "y", startAt: r.startAt });
    // both times moved later than the old end: sent end first, so each lands
    const moved = await a.sync.edit(p.id, { startAt: r.endAt + 10_000, endAt: r.endAt + 20_000 });
    expect(moved).toMatchObject({ startAt: r.endAt + 10_000, endAt: r.endAt + 20_000 });
    await a.sync.syncNow();
    expect(a.sync.journal.refused()).toHaveLength(0);
    expect(served(w)[0].first).toMatchObject({ start: { at: r.endAt + 10_000 }, end: { at: r.endAt + 20_000 } });
  });

  test("delete hides an item everywhere and undelete brings it back", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const b = await started(w.mkClient());
    const p = await a.sync.push("x");
    await a.sync.delete(p.id);
    await a.sync.syncNow();
    await b.sync.syncNow();
    expect(b.sync.allItems()).toEqual([]);
    expect(b.sync.stack()).toEqual([]);
    expect(b.sync.has(p.id)).toBe(true);
    await a.sync.undelete(p.id);
    await a.sync.syncNow();
    await b.sync.syncNow();
    expect(texts(b)).toEqual(["x"]);
  });

  test("an action the server refuses is dropped and reported, and the rest still land", async () => {
    let t = 10_000_000;
    const w = world(() => t);
    const a = await started(w.mkClient({ now: () => t }));
    const p = await a.sync.push("x");
    t += 1000;
    await a.sync.remove(p.id);
    const pop = a.sync.allItems()[0].endAction;
    await a.sync.journal.append([{ kind: "edit", target: p.itemId, ref: pop, data: { at: t + 3_600_000 } }]); // an hour ahead: refused
    await a.sync.push("fine");
    await a.sync.syncNow();
    expect(a.statuses.some((s) => s.state === "error")).toBe(true);
    expect(a.sync.status().pending).toBe(0);
    expect(a.sync.journal.refused()).toHaveLength(1);
    expect(texts(a)).toEqual(["fine"]);
  });

  test("when the server's database is replaced, the device sends everything it holds so the server is rebuilt", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const p = await a.sync.push("keep");
    await a.sync.push("this too");
    await a.sync.remove(p.id);
    await a.sync.syncNow();
    w.server.current = newServer();
    await a.sync.syncNow();
    await a.sync.syncNow();
    const s = w.server.current.store;
    expect(s.actions().map((x) => x.kind)).toEqual(["push", "push", "pop"]);
    expect(texts(a)).toEqual(["this too"]);
  });

  test("edited_at does not change when a pending edit is acked, though the server's clock differs", async () => {
    const t = 10_000_000;
    const w = world(() => t + 7_000);
    const a = await started(w.mkClient({ now: () => t }));
    const p = await a.sync.push("old");
    a.ctl.online = false;
    await a.sync.edit(p.id, { text: "new" });
    const pending = a.sync.journal.actions().find((x) => x.kind === "edit");
    expect(pending.ts).toBeUndefined();
    const before = a.sync.allItems()[0].edited_at;
    expect(before).toBe(t);
    a.ctl.online = true;
    await a.sync.syncNow();
    expect(a.sync.journal.actions().find((x) => x.kind === "edit").ts).toBe(t + 7_000);
    expect(a.sync.allItems()[0].edited_at).toBe(before);
  });

  test("a pending action saved by an older copy (device clock in ts, no madeAt) still loads in order and is sent", async () => {
    const w = world();
    const storage = memStorage();
    await storage.putAction({ id: "a-aaa2", ts: 2000, at: 2000, kind: "push", target: "s-bbbb", data: { text: "second" }, sent: false });
    await storage.putAction({ id: "a-zzz1", ts: 1000, at: 1000, kind: "push", target: "s-aaaa", data: { text: "first" }, sent: false });
    const a = w.mkClient({ storage });
    a.ctl.online = false;
    await a.sync.start();
    expect(a.sync.journal.actions().map((x) => x.id)).toEqual(["a-zzz1", "a-aaa2"]);
    a.ctl.online = true;
    await a.sync.syncNow();
    expect(served(w).map((i) => i.text)).toEqual(["first", "second"]);
  });

  test("a device that restarts keeps its pending actions and sends them", async () => {
    const w = world();
    const storage = memStorage();
    const a = w.mkClient({ storage });
    a.ctl.online = false;
    await a.sync.start();
    await a.sync.push("unsent");
    const b = w.mkClient({ storage }); // the app is closed and opened again
    await b.sync.start();
    expect(texts(b)).toEqual(["unsent"]);
    await b.sync.syncNow();
    expect(served(w).map((i) => i.text)).toEqual(["unsent"]);
  });

  test("a fresh device downloads everything", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const p = await a.sync.push("x");
    await a.sync.remove(p.id);
    await a.notes.add("hello");
    const b = await started(w.mkClient());
    expect(b.sync.allItems().map((r) => r.text)).toEqual(["x"]);
    expect(b.notes.notes().map((n) => n.text)).toEqual(["hello"]);
  });
});

describe("the Later queue and notes over the journal", () => {
  test("add, drop, restore and start", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const q = await a.queue.add("someday");
    expect(a.queue.queue().map((r) => r.text)).toEqual(["someday"]);
    await a.queue.drop(q.id);
    expect(a.queue.queue()).toEqual([]);
    await a.queue.restore(q.id);
    expect(a.queue.queue()).toHaveLength(1);
    const pushed = await a.queue.promote(q.id);
    expect(pushed.id).toBe(stackIdFor(q.id));
    expect(a.queue.queue()).toEqual([]);
    expect(texts(a)).toEqual(["someday"]);
    expect(await a.queue.restore(q.id)).toBeUndefined(); // a started row is not restorable
  });

  test("starting the same row twice is one push", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const q = await a.queue.add("x");
    await a.queue.promote(q.id);
    await a.queue.promote(q.id);
    expect(a.sync.allItems()).toHaveLength(1);
  });

  test("reconcile finishes a start that was interrupted", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const q = await a.queue.add("x");
    await a.sync.push("x", { id: stackIdFor(q.id) }); // the first half happened, the app died
    expect(a.queue.queue()).toHaveLength(1);
    await a.queue.reconcile();
    expect(a.queue.queue()).toEqual([]);
  });

  test("notes: add, edit text and time, remove, restore", async () => {
    let t = 10_000_000;
    const w = world(() => t);
    const a = await started(w.mkClient({ now: () => t }));
    const n = await a.notes.add("hello");
    t += 1000;
    const e = await a.notes.edit(n.id, { text: "hi", at: n.at - 5000 });
    expect(e).toMatchObject({ text: "hi", at: n.at - 5000 });
    expect(await a.notes.edit(n.id, { at: t + 10_000 })).toBeNull(); // not in the future
    await a.notes.remove(n.id);
    expect(a.notes.notes()).toEqual([]);
    await a.notes.restore(n.id);
    expect(a.notes.notes().map((x) => x.text)).toEqual(["hi"]);
    await a.sync.syncNow();
    expect((w.server.current.store.state().notes)[n.id]).toMatchObject({ text: "hi", removed: false, at: n.at - 5000 });
  });
});

describe("the static version", () => {
  test("nothing is sent, and every action is settled at once", async () => {
    let calls = 0;
    const sync = createSync({ storage: memStorage(), fetch: async () => (calls++, new Response("{}")), local: true });
    await sync.start();
    const p = await sync.push("x");
    await sync.remove(p.id);
    await sync.restore(p.id);
    expect(calls).toBe(0);
    expect(sync.stack().map((r) => r.text)).toEqual(["x"]);
    expect(sync.status()).toMatchObject({ state: "local", pending: 0 });
  });
});

describe("the journal keeps its state up to date without rebuilding it", () => {
  // What a full rebuild from the journal's actions gives, which the incremental state must always equal.
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  function expectRebuilt(c) {
    const j = c.sync.journal;
    const full = reduce(j.actions());
    expect(j.state()).toEqual(full);
    expect([...c.sync.allItems()].sort(byId)).toEqual(itemRows(full).filter((r) => !r.deleted).sort(byId));
    expect(c.queue.queue().map((r) => r.id).sort()).toEqual(queueRows(full).filter((r) => !r.removed).map((r) => r.id).sort());
    expect([...c.notes.notes()].sort(byId)).toEqual(noteRows(full).filter((n) => !n.removed).sort(byId));
    for (const r of itemRows(full)) expect(c.sync.journal.state().items[r.itemId]).toBeDefined();
  }

  test("an append advances the state in place and leaves other items' rows alone", async () => {
    const w = world();
    const a = await started(w.mkClient());
    await a.sync.push("one");
    await a.sync.syncNow();
    const st = a.sync.journal.state();
    const before = a.sync.allItems()[0];
    a.ctl.online = false;
    await a.sync.push("two");
    expect(a.sync.journal.state()).toBe(st); // not re-reduced
    expect(a.sync.allItems().find((r) => r.id === before.id)).toBe(before); // not re-derived
    a.ctl.online = true;
    await a.sync.syncNow(); // the ack of "two"
    expect(a.sync.journal.state()).toBe(st);
    expect(a.sync.allItems().find((r) => r.id === before.id)).toBe(before);
    expectRebuilt(a);
  });

  test("an action from another device that sorts before this device's pending ones lands in its place", async () => {
    const w = world();
    const a = await started(w.mkClient());
    const b = await started(w.mkClient());
    const p = await a.sync.push("shared");
    await b.sync.syncNow();
    a.ctl.online = false;
    await a.sync.edit(p.id, { text: "from a" });
    await b.sync.edit(p.id, { text: "from b" });
    a.ctl.online = true;
    await a.sync.syncNow();
    await b.sync.syncNow();
    expectRebuilt(a);
    expectRebuilt(b);
    expect(a.sync.allItems()[0].text).toBe("from a");
  });

  test("random mixes of actions on two devices always equal a full rebuild", async () => {
    let seed = 55;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pick = (xs) => xs[Math.floor(rand() * xs.length)];
    let refusals = 0;
    for (let round = 0; round < 8; round++) {
      const w = world();
      const cs = [await started(w.mkClient()), await started(w.mkClient())];
      for (let step = 0; step < 60; step++) {
        const c = pick(cs);
        const items = c.sync.allItems();
        const it = items.length ? pick(items) : null;
        const q = c.queue.queue();
        const ns = c.notes.notes();
        const r = rand();
        if (r < 0.15) await c.sync.push(`t${step}`);
        else if (r < 0.2) await c.sync.swap(`w${step}`);
        else if (r < 0.27 && it) await c.sync.remove(it.id);
        else if (r < 0.32 && it) await c.sync.drop(it.id);
        else if (r < 0.39 && it) await c.sync.restore(it.id);
        else if (r < 0.45 && it) await c.sync.edit(it.id, { text: `e${step}` });
        else if (r < 0.5 && it && rand() < 0.3) await c.sync.journal.append([{ kind: "edit", target: it.itemId, ref: it.startAction, data: { at: Date.now() + 3_600_000 } }]); // sync.edit would not send it; the server refuses it
        else if (r < 0.5 && it) await c.sync.edit(it.id, { startAt: Date.now() - Math.floor(rand() * 600000), endAt: Date.now() - Math.floor(rand() * 60000) });
        else if (r < 0.54 && it) await c.sync.delete(it.id);
        else if (r < 0.57 && it) await c.sync.undelete(it.id);
        else if (r < 0.61 && it) await c.sync.pushAgain(it.id);
        else if (r < 0.65) await c.queue.add(`q${step}`);
        else if (r < 0.68 && q.length) await c.queue.promote(pick(q).id);
        else if (r < 0.7 && q.length) await c.queue.drop(pick(q).id);
        else if (r < 0.74) await c.notes.add(`n${step}`);
        else if (r < 0.76 && ns.length) await c.notes.edit(pick(ns).id, { text: `ne${step}` });
        else if (r < 0.78 && ns.length) await c.notes.remove(pick(ns).id);
        else if (r < 0.88) c.ctl.online = !c.ctl.online;
        else if (r < 0.98) await c.sync.syncNow();
        else w.server.current = newServer();
        for (const x of cs) expectRebuilt(x);
      }
      for (const x of cs) (x.ctl.online = true), await x.sync.syncNow();
      for (const x of cs) await x.sync.syncNow();
      for (const x of cs) expectRebuilt(x);
      refusals += cs[0].sync.journal.refused().length + cs[1].sync.journal.refused().length;
    }
    expect(refusals).toBeGreaterThan(0); // the refused path was exercised
  });
});

describe("order on equal times: the start action's n, not the id", () => {
  // The server clamps a time ahead of its clock to its clock, so offline actions from fast-clock devices tie on `at`.
  // Each fast device's ids sort after the slower one's, so ordering by id would put the first action on top.
  const T = 1_800_000_000_000;
  const H = 3_600_000;
  const atTop = (rows) => rows.map((r) => r.text);

  test("two pushes that tie on their time: the one the server got later is on top, on every device and in /api/state", async () => {
    const w = world(() => T);
    const fast = await started(w.mkClient({ now: () => T + 2 * H }));
    const faster = await started(w.mkClient({ now: () => T + 3 * H }));
    const other = await started(w.mkClient({ now: () => T }));
    fast.ctl.online = false;
    await fast.sync.push("second");
    await faster.sync.push("first"); // reaches the server first
    fast.ctl.online = true;
    await fast.sync.syncNow();
    await faster.sync.syncNow();
    await other.sync.syncNow();
    for (const c of [fast, faster, other]) {
      expect(c.sync.stack().map((r) => r.startAt)).toEqual([T, T]);
      expect(atTop(c.sync.stack())).toEqual(["second", "first"]);
    }
    const st = await (await w.server.current.app.fetch(new Request("http://t/api/state"))).json();
    expect(atTop(st.stack)).toEqual(["second", "first"]);
  });

  test("Later rows and notes that tie on their time are ordered by n too", async () => {
    const w = world(() => T);
    const a = await started(w.mkClient({ now: () => T + 3 * H }));
    const b = await started(w.mkClient({ now: () => T + 2 * H }));
    await a.queue.add("q1");
    await a.notes.add("n1");
    await b.queue.add("q2");
    await b.notes.add("n2");
    await a.sync.syncNow();
    for (const c of [a, b]) {
      expect(atTop(c.queue.queue())).toEqual(["q2", "q1"]);
      expect(atTop(c.notes.notes())).toEqual(["n2", "n1"]);
    }
    const st = await (await w.server.current.app.fetch(new Request("http://t/api/state"))).json();
    expect(atTop(st.later)).toEqual(["q2", "q1"]);
    expect(atTop(st.notes)).toEqual(["n2", "n1"]);
  });

  test("a pending push that ties with an acked one goes on top of it", async () => {
    const w = world(() => T);
    const fast = await started(w.mkClient({ now: () => T + H }));
    const here = await started(w.mkClient({ now: () => T }));
    await fast.sync.push("acked");
    await here.sync.syncNow();
    here.ctl.online = false;
    await here.sync.push("pending");
    expect(here.sync.stack().map((r) => r.startAt)).toEqual([T, T]);
    expect(atTop(here.sync.stack())).toEqual(["pending", "acked"]);
    here.ctl.online = true;
    await here.sync.syncNow();
    expect(atTop(here.sync.stack())).toEqual(["pending", "acked"]);
  });
});
