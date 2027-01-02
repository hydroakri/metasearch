import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createJobs } from "./jobs.js";

const makeDb = () => {
  const sql = new Database(":memory:");
  sql.run(
    "CREATE TABLE search_jobs (id TEXT PRIMARY KEY, partial TEXT, final TEXT, expires_at INTEGER NOT NULL)",
  );
  const stmt = (query, args = []) => ({
    bind: (...a) => stmt(query, a),
    first: async () => sql.query(query).get(...args) ?? null,
    run: async () => sql.query(query).run(...args),
  });
  return { prepare: (q) => stmt(q), rows: () => sql.query("SELECT id FROM search_jobs").all().length };
};
const later = (ms) => new Promise((r) => setTimeout(r, ms));

// a search that has early results after 30ms and finishes after 150ms
const search = (early, done) => async (onPartial) => {
  await later(30);
  onPartial(early);
  await later(120);
  return done;
};

test("the instance that runs a job answers from memory, first then final", async () => {
  const jobs = createJobs();
  const db = makeDb();
  await jobs.start({ id: "a", db, run: search({ n: 1 }, { n: 2 }) });
  expect(await jobs.first("a", db)).toEqual({ kind: "partial", data: { n: 1 } });
  expect(await jobs.final("a", db)).toEqual({ n: 2 });
});

test("another instance gets the same answers from the database", async () => {
  const runner = createJobs();
  const other = createJobs({ pollMs: 10 });
  const db = makeDb();
  await runner.start({ id: "b", db, run: search({ n: 1 }, { n: 2 }) });
  expect(await other.first("b", db)).toEqual({ kind: "partial", data: { n: 1 } });
  expect(await other.final("b", db)).toEqual({ n: 2 });
});

test("a job that finishes in one step has only a final answer", async () => {
  const runner = createJobs();
  const other = createJobs({ pollMs: 10 });
  const db = makeDb();
  await runner.start({ id: "c", db, run: async () => ({ n: 3 }) });
  expect(await other.first("c", db)).toEqual({ kind: "final", data: { n: 3 } });
});

test("a job that throws leaves an error marker instead of hanging readers", async () => {
  const runner = createJobs();
  const other = createJobs({ pollMs: 10 });
  const db = makeDb();
  await runner.start({
    id: "d",
    db,
    run: async () => {
      throw new Error("boom");
    },
  });
  expect((await other.final("d", db)).__error).toBe("boom");
  expect((await runner.final("d", db)).__error).toBe("boom");
});

test("an id that was never started is null at once, not after waiting", async () => {
  const jobs = createJobs({ pollMs: 10 });
  const db = makeDb();
  const t0 = Date.now();
  expect(await jobs.first("nope", db, 5000)).toBeNull();
  expect(await jobs.final("nope", db, 5000)).toBeNull();
  expect(Date.now() - t0).toBeLessThan(200);
});

test("the search is kept alive and expired rows are swept", async () => {
  const jobs = createJobs({ ttlMs: 30 });
  const db = makeDb();
  const kept = [];
  await jobs.start({ id: "e", db, run: async () => ({ ok: 1 }), keepAlive: (p) => kept.push(p) });
  expect(kept).toHaveLength(1);
  await later(80);
  await jobs.start({ id: "f", db, run: async () => ({ ok: 2 }) });
  await later(20);
  expect(db.rows()).toBe(1); // "e" expired and was removed when "f" started
});

test("without a database it still works inside one instance", async () => {
  const jobs = createJobs();
  await jobs.start({ id: "g", run: search({ n: 1 }, { n: 2 }) });
  expect((await jobs.first("g")).kind).toBe("partial");
  expect(await jobs.final("g")).toEqual({ n: 2 });
  expect(await jobs.first("elsewhere")).toBeNull();
});

test("readers see increasing revisions and can skip stale signed snapshots", async () => {
  const db = makeDb();
  const runner = createJobs();
  const other = createJobs({ pollMs: 2 });
  let publish, finish;
  await runner.start({
    id: "updates", db,
    run: (emit) => new Promise((resolve) => {
      publish = emit;
      finish = resolve;
    }),
  });
  publish({ revision: 1 });
  expect((await runner.first("updates", db)).data.revision).toBe(1);
  const pending = runner.next("updates", db, 1);
  publish({ revision: 2 });
  publish({ revision: 1 });
  expect(await pending).toEqual({ revision: 2 });
  expect(await other.next("updates", db, 1)).toEqual({ revision: 2 });
  const last = runner.next("updates", db, 2);
  finish({ complete: true });
  expect(await last).toEqual({ complete: true });
  publish({ revision: 3 });
  expect(await other.next("updates", db, 2)).toEqual({ complete: true });
  expect(await runner.next("updates", db, 1)).toEqual({ complete: true });
});
