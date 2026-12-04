import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reduce } from "../web/reduce.js";
import { openStore, type Store } from "./store";

const open: Store[] = [];
const dirs: string[] = [];
const mem = (now?: () => number) => {
  const s = openStore(":memory:", now ? { now } : {});
  open.push(s);
  return s;
};
afterEach(() => {
  while (open.length) open.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** The reducer's view must agree with the old row tables the database was converted from. */
function expectAgrees(path: string, s: Store) {
  const d = new Database(path, { readonly: true });
  const rows = d.query("SELECT id, text, ts, at, removed, deleted FROM items").all() as { id: string; text: string; ts: number; at: number | null; removed: number; deleted: number }[];
  d.close();
  const st = s.state() as any;
  for (const row of rows) {
    const it = st.items[row.id];
    expect(it, row.id).toBeDefined();
    expect(it.live).toBe(row.removed === 0);
    expect(it.deleted).toBe(row.deleted === 1);
  }
  expect(Object.keys(st.items).sort()).toEqual(rows.map((r) => r.id).sort());
}

describe("migration 1: the existing database becomes an actions log", () => {
  function legacy(path: string) {
    const d = new Database(path, { create: true });
    d.run("CREATE TABLE items (id TEXT PRIMARY KEY, text TEXT NOT NULL, ts INTEGER NOT NULL, at INTEGER, removed INTEGER NOT NULL, seq INTEGER NOT NULL)");
    d.run("ALTER TABLE items ADD COLUMN origin TEXT");
    d.run("ALTER TABLE items ADD COLUMN edited_at INTEGER");
    d.run("ALTER TABLE items ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
    d.run("CREATE TABLE events (n INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, at INTEGER NOT NULL, op TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, detail TEXT)");
    d.run("CREATE TABLE queue (id TEXT PRIMARY KEY, text TEXT NOT NULL, ts INTEGER NOT NULL, at INTEGER NOT NULL, removed INTEGER NOT NULL, started INTEGER NOT NULL, seq INTEGER NOT NULL)");
    d.run("CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL, ts INTEGER NOT NULL, removed INTEGER NOT NULL, seq INTEGER NOT NULL, edited_at INTEGER)");
    const item = (id: string, text: string, ts: number, at: number | null, removed: number, seq: number, origin: string | null = null, deleted = 0) =>
      d.run("INSERT INTO items (id, text, ts, at, removed, seq, origin, deleted) VALUES (?,?,?,?,?,?,?,?)", [id, text, ts, at, removed, seq, origin, deleted]);
    const ev = (ts: number, at: number, op: string, id: string, text: string, detail: string | null = null) =>
      d.run("INSERT INTO events (ts, at, op, id, text, detail) VALUES (?,?,?,?,?,?)", [ts, at, op, id, text, detail]);
    item("s-aaaa", "done", 1000, 2000, 1, 1);
    ev(1000, 1000, "push", "s-aaaa", "done");
    ev(2000, 2000, "pop", "s-aaaa", "done");
    item("s-bbbb", "again", 3000, 3000, 0, 2, "s-aaaa");
    ev(3000, 3000, "push", "s-bbbb", "again");
    item("s-cccc", "ancient", 500, null, 1, 3); // older than the event log: no events, no end time
    item("s-dddd", "undone", 4000, 4500, 0, 4);
    ev(4000, 4000, "push", "s-dddd", "undone");
    ev(4400, 4400, "pop", "s-dddd", "undone");
    ev(4500, 4500, "restore", "s-dddd", "undone");
    item("s-eeee", "renamed", 900, 2100, 1, 5);
    ev(1000, 1000, "push", "s-eeee", "old name");
    ev(2000, 2000, "pop", "s-eeee", "old name");
    ev(3000, 3000, "edit", "s-eeee", "renamed", JSON.stringify({ text: { from: "old name", to: "renamed" }, ts: { from: 1000, to: 900 }, at: { from: 2000, to: 2100 } }));
    item("s-ffff", "gone", 6000, 6000, 0, 6, null, 1);
    ev(6000, 6000, "push", "s-ffff", "gone");
    ev(6100, 6100, "delete", "s-ffff", "gone");
    d.run("INSERT INTO notes (id, text, ts, removed, seq) VALUES ('n-aaaa', 'a note', 7000, 0, 7)");
    ev(7000, 7000, "note", "n-aaaa", "a note");
    d.run("INSERT INTO notes (id, text, ts, removed, seq) VALUES ('n-bbbb', 'old note', 100, 1, 8)");
    d.run("INSERT INTO queue (id, text, ts, at, removed, started, seq) VALUES ('q-aaaa', 'later', 8000, 8100, 1, 1, 9)");
    ev(8000, 8000, "queue", "q-aaaa", "later");
    ev(8100, 8100, "start", "q-aaaa", "later");
    d.run("INSERT INTO queue (id, text, ts, at, removed, started, seq) VALUES ('q-bbbb', 'older', 50, 50, 0, 0, 10)");
    d.close();
  }

  const fixture = () => {
    const dir = mkdtempSync(join(tmpdir(), "actions-"));
    dirs.push(dir);
    const path = join(dir, "stack.db");
    legacy(path);
    return path;
  };

  test("every row ends up explained by actions, and the reducer agrees with the old tables", () => {
    const path = fixture();
    const s = openStore(path);
    open.push(s);
    const st = s.state() as any;
    expectAgrees(path, s);
    expect(st.items["s-aaaa"].intervals[0]).toMatchObject({ start: { at: 1000 }, end: { at: 2000, kind: "pop" } });
    expect(st.items["s-bbbb"]).toMatchObject({ live: true, from: "s-aaaa" }); // the legacy items.origin column
    expect(st.items["s-cccc"].live).toBe(false); // synthesised
    expect(st.items["s-dddd"]).toMatchObject({ live: true }); // the old restore is an undo: a void of the pop
    expect(st.items["s-dddd"].intervals).toHaveLength(1);
    expect(st.items["s-eeee"].text).toBe("renamed");
    expect(st.items["s-eeee"].intervals[0]).toMatchObject({ start: { at: 900 }, end: { at: 2100 } });
    expect(st.items["s-ffff"].deleted).toBe(true);
    expect(st.notes["n-aaaa"].text).toBe("a note");
    expect(st.notes["n-bbbb"].removed).toBe(true);
    expect(st.queue["q-aaaa"]).toMatchObject({ removed: true, started: true });
    expect(st.queue["q-bbbb"]).toMatchObject({ removed: false });
  });

  test("rows older than the event log are marked as guesses", () => {
    const s = openStore(fixture());
    open.push(s);
    const synth = s.actions().filter((a) => a.data?.synth);
    expect(synth.map((a) => a.id)).toContain("syn-s-cccc-push");
    expect(synth.every((a) => a.ts === a.at)).toBe(true);
  });

  test("the original edit times are still in the log; the edit is a later action", () => {
    const s = openStore(fixture());
    open.push(s);
    const acts = s.actions().filter((a) => a.target === "s-eeee");
    expect(acts.find((a) => a.kind === "push")!.at).toBe(1000);
    expect(acts.find((a) => a.kind === "pop")!.at).toBe(2000);
    expect(acts.filter((a) => a.kind === "edit")).toHaveLength(3);
  });

  test("a copy is taken first, and reopening neither converts again nor changes anything", () => {
    const path = fixture();
    const first = openStore(path);
    const actions = first.actions();
    first.close();
    expect(existsSync(`${path}.pre-actions`)).toBe(true);
    expect(new Database(path).query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    const second = openStore(path);
    open.push(second);
    expect(second.actions()).toEqual(actions);
  });

  test("a new empty database starts at version 1 with no copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "actions-"));
    dirs.push(dir);
    const path = join(dir, "stack.db");
    const s = openStore(path);
    open.push(s);
    expect(s.actions()).toEqual([]);
    expect(existsSync(`${path}.pre-actions`)).toBe(false);
  });
});

describe("the actions wire (syncActions)", () => {
  const act = (id: string, kind: string, target: string, at: number, extra: Record<string, unknown> = {}) => ({ id, kind, target, at, ...extra });

  test("stores what a device sends, stamps ts, clamps at, and answers with every action above the cursor", () => {
    const s = mem(() => 5000);
    const r = s.syncActions(0, [act("a-one1", "push", "s-aaaa", 4000, { data: { text: "write" } }), act("a-two2", "pop", "s-aaaa", 9000)]);
    expect(r.rejected).toEqual({});
    expect(r.actions.map((a) => [a.id, a.ts, a.at])).toEqual([["a-one1", 5000, 4000], ["a-two2", 5000, 5000]]); // the second at was ahead of the server
    expect(r.cursor).toBe(2);
    expect(r.more).toBe(false);
    expect(s.syncActions(2, []).actions).toEqual([]);
  });

  test("each new action records the device that sent it as origin", () => {
    const s = mem(() => 5000);
    const r = s.syncActions(0, [act("a-one1", "push", "s-aaaa", 4000, { data: { text: "write" } })], "d-phone01");
    expect(r.actions[0].origin).toBe("d-phone01");
    expect(s.syncActions(0, [act("a-two2", "pop", "s-aaaa", 4000)]).actions[1].origin).toBeUndefined();
  });

  test("a push made from another item is stored as data.from, also when an older client calls it data.origin", () => {
    const s = mem(() => 5000);
    const r = s.syncActions(0, [
      act("a-one1", "push", "s-aaaa", 4000, { data: { text: "x", from: "s-zzzz" } }),
      act("a-two2", "push", "s-bbbb", 4000, { data: { text: "y", origin: "s-zzzz" } }),
    ]);
    expect(r.rejected).toEqual({});
    expect(r.actions.map((a) => a.data)).toEqual([{ text: "x", from: "s-zzzz" }, { text: "y", from: "s-zzzz" }]);
  });

  test("a resend of the same ids changes nothing", () => {
    const s = mem(() => 5000);
    const batch = [act("a-one1", "push", "s-aaaa", 4000, { data: { text: "write" } })];
    s.syncActions(0, batch);
    const again = s.syncActions(0, batch);
    expect(again.actions).toHaveLength(1);
    expect(s.actions()).toHaveLength(1);
  });

  test("edits point at the action they correct, and the original stays", () => {
    const s = mem(() => 9000);
    s.syncActions(0, [act("a-one1", "push", "s-aaaa", 1000, { data: { text: "x" } }), act("a-two2", "pop", "s-aaaa", 2000), act("a-ed13", "edit", "s-aaaa", 8000, { ref: "a-two2", data: { at: 2500 } })]);
    expect((s.state() as any).items["s-aaaa"].intervals[0]).toMatchObject({ start: { at: 1000 }, end: { at: 2500 } });
    expect(s.actions().find((a) => a.id === "a-two2")!.at).toBe(2000);
  });

  test("a time edit that would put a pop before its push is refused by id, and the rest of the batch lands", () => {
    const s = mem(() => 9000);
    s.syncActions(0, [act("a-one1", "push", "s-aaaa", 1000, { data: { text: "x" } }), act("a-two2", "pop", "s-aaaa", 2000)]);
    const r = s.syncActions(0, [
      act("a-bp1x", "edit", "s-aaaa", 8000, { ref: "a-one1", data: { at: 3000 } }), // push after the pop
      act("a-bp2x", "edit", "s-aaaa", 8000, { ref: "a-two2", data: { at: 500 } }), // pop before the push
      act("a-ok1x", "edit", "s-aaaa", 8000, { ref: "a-two2", data: { at: 4000 } }),
      act("a-ok2x", "edit", "s-aaaa", 8000, { ref: "a-one1", data: { at: 3500 } }), // fine after the end edit before it
      act("a-ok3x", "edit", "s-aaaa", 8000, { ref: "a-two2", data: { at: 3500 } }), // zero length is allowed
    ]);
    expect(r.rejected).toEqual({ "a-bp1x": { error: "a stay cannot end before it started" }, "a-bp2x": { error: "a stay cannot end before it started" } });
    expect((s.state() as any).items["s-aaaa"].intervals[0]).toMatchObject({ start: { at: 3500 }, end: { at: 3500 } });
  });

  test("a time edit up to 5 minutes ahead (clock skew) is stored as the server's now; further ahead is refused", () => {
    const s = mem(() => 9000);
    s.syncActions(0, [act("a-one1", "push", "s-aaaa", 1000, { data: { text: "x" } })]);
    const r = s.syncActions(0, [act("a-sk1x", "edit", "s-aaaa", 8000, { ref: "a-one1", data: { at: 9000 + 60_000 } }), act("a-sk2x", "edit", "s-aaaa", 8000, { ref: "a-one1", data: { at: 9000 + 6 * 60_000 } })]);
    expect(r.rejected).toEqual({ "a-sk2x": { error: "a time cannot be in the future" } });
    expect(r.actions.find((a) => a.id === "a-sk1x")!.data).toEqual({ at: 9000 });
  });

  test("a malformed action is refused by id and the rest of the batch still lands", () => {
    const s = mem(() => 5000);
    const r = s.syncActions(0, [act("a-bad1", "wobble", "s-aaaa", 1), act("a-bad2", "push", "s-aaaa", 1, { data: { text: "" } }), act("a-ok13", "push", "s-bbbb", 1, { data: { text: "fine" } }), act("a-bad4", "edit", "s-bbbb", 1, { data: { at: 99999999 }, ref: "a-ok13" })]);
    expect(Object.keys(r.rejected).sort()).toEqual(["a-bad1", "a-bad2", "a-bad4"]);
    expect(r.actions.map((a) => a.id)).toEqual(["a-ok13"]);
  });

  test("a resend of an id below the cursor is echoed back, so a second tab's pending copy is acknowledged", () => {
    const s = mem(() => 5000);
    const x = act("a-tabx", "push", "s-aaaa", 1000, { data: { text: "x" } });
    s.syncActions(0, [x]); // tab A
    s.syncActions(1, [act("a-more", "push", "s-bbbb", 1000, { data: { text: "y" } })]);
    const b = s.syncActions(2, [x]); // tab B: cursor already past x, x still pending there
    expect(b.actions.map((a) => a.id)).toEqual(["a-tabx"]);
    expect(b.actions[0].n).toBe(1);
    expect(b.cursor).toBe(2);
    expect(b.changed).toBe(false);
  });

  test("a kind that does not fit the target is refused", () => {
    const s = mem(() => 5000);
    const r = s.syncActions(0, [
      act("a-k1q", "push", "q-aaaa", 1, { data: { text: "x" } }),
      act("a-k2n", "push", "n-aaaa", 1, { data: { text: "x" } }),
      act("a-k3s", "note", "s-aaaa", 1, { data: { text: "x" } }),
      act("a-k4n", "pop", "n-aaaa", 1),
      act("a-k5n", "start", "n-aaaa", 1),
      act("a-k6s", "later", "s-aaaa", 1, { data: { text: "x" } }),
      act("a-k7q", "drop", "q-aaaa", 1),
      act("a-ok1", "push", "s-bbbb", 1, { data: { text: "fine" } }),
    ]);
    expect(Object.keys(r.rejected).sort()).toEqual(["a-k1q", "a-k2n", "a-k3s", "a-k4n", "a-k5n", "a-k6s", "a-k7q"]);
    expect(r.actions.map((a) => a.id)).toEqual(["a-ok1"]);
  });

  test("data is checked per kind", () => {
    const s = mem(() => 5000);
    const r = s.syncActions(0, [
      act("a-d1p", "push", "s-aaaa", 1, { data: { text: "x", origin: 5 } }),
      act("a-d2p", "push", "s-aaab", 1, { data: { text: "x", extra: 1 } }),
      act("a-d3p", "pop", "s-aaab", 1, { data: { anything: "goes" } }),
      act("a-ok1", "push", "s-bbbb", 1, { data: { text: "fine", origin: "s-aaaa" } }),
      act("a-ok2", "pop", "s-bbbb", 1, { data: { synth: true } }), // a migrated action, resent after the server was replaced
    ]);
    expect(Object.keys(r.rejected).sort()).toEqual(["a-d1p", "a-d2p", "a-d3p"]);
    expect(r.actions.map((a) => a.id)).toEqual(["a-ok1", "a-ok2"]);
  });

  test("a void or a time edit must point at an action this server holds, on the same target", () => {
    const s = mem(() => 5000);
    s.syncActions(0, [act("a-pa1", "push", "s-aaaa", 1, { data: { text: "a" } }), act("a-pb1", "push", "s-bbbb", 1, { data: { text: "b" } })]);
    const r = s.syncActions(0, [
      act("a-v1x", "void", "s-aaaa", 2, { ref: "a-nope" }),
      act("a-v2x", "void", "s-aaaa", 2, { ref: "a-pb1" }),
      act("a-v3x", "void", "s-aaaa", 2),
      act("a-e1x", "edit", "s-aaaa", 2, { ref: "a-pb1", data: { at: 1 } }),
      act("a-r1x", "pop", "s-aaaa", 2, { ref: "a-pa1" }),
      act("a-po1", "pop", "s-aaaa", 2),
      act("a-v4k", "void", "s-aaaa", 3, { ref: "a-po1" }), // an earlier action in the same batch counts
      act("a-e2k", "edit", "s-bbbb", 3, { ref: "a-pb1", data: { at: 1 } }),
    ]);
    expect(Object.keys(r.rejected).sort()).toEqual(["a-e1x", "a-r1x", "a-v1x", "a-v2x", "a-v3x"]);
    expect(r.actions.map((a) => a.id)).toEqual(["a-pa1", "a-pb1", "a-po1", "a-v4k", "a-e2k"]);
  });

  test("the state is kept, not replayed per request, and agrees with a replay of the log", () => {
    const s = mem(() => 5000);
    s.syncActions(0, [act("a-one1", "push", "s-aaaa", 1000, { data: { text: "x" } })]);
    const first = s.state();
    expect(s.state()).toBe(first);
    s.syncActions(0, [act("a-two2", "pop", "s-aaaa", 2000), act("a-bad3", "pop", "q-aaaa", 2000)]);
    expect(s.state()).toBe(first);
    expect((s.state() as any).items["s-aaaa"].live).toBe(false);
    expect(JSON.stringify(s.state())).toBe(JSON.stringify(reduce(s.actions())));
    expect(s.counts()).toEqual({ live: 0, removed: 1 });
  });

  test("history reads one target's actions", () => {
    const s = mem(() => 5000);
    s.syncActions(0, [act("a-one1", "push", "s-aaaa", 1000, { data: { text: "x" } }), act("a-two2", "push", "s-bbbb", 1000, { data: { text: "y" } }), act("a-thr3", "pop", "s-aaaa", 2000)]);
    expect(s.history("s-aaaa").map((a) => a.id)).toEqual(["a-one1", "a-thr3"]);
    expect(s.history("s-cccc")).toEqual([]);
  });

  test("every device gets the others' actions back, in order", () => {
    const s = mem(() => 5000);
    s.syncActions(0, [act("a-dev11", "push", "s-aaaa", 1000, { data: { text: "from one" } })]);
    const two = s.syncActions(0, [act("a-dev21", "push", "s-bbbb", 1100, { data: { text: "from two" } })]);
    expect(two.actions.map((a) => a.id)).toEqual(["a-dev11", "a-dev21"]);
  });
});
