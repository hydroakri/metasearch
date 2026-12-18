// A search running in the background that more than one request wants to read:
// the page's HTML starts it, /p/:q takes the first results, /pu/:id the final
// ones. The instance that runs it answers from memory; any other instance
// (Cloudflare may route the three requests to different ones) reads what the
// job wrote to D1. Rows expire; a missing row means the job never started
// here, so the caller runs its own search.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

export const createJobs = ({ ttlMs = 120_000, pollMs = 120 } = {}) => {
  const memory = new Map();

  const read = (db, id) =>
    db
      .prepare("SELECT partial, final FROM search_jobs WHERE id = ?")
      .bind(id)
      .first();

  // resolves once the job is registered; the search itself keeps running
  const start = async ({ id, db, run, keepAlive = () => {} }) => {
    const partial = deferred();
    const final = deferred();
    memory.set(id, { partial: partial.promise, final: final.promise });
    const save = (column, value) =>
      db
        ?.prepare(`UPDATE search_jobs SET ${column} = ? WHERE id = ?`)
        .bind(JSON.stringify(value), id)
        .run()
        .catch(() => {});
    const registered = db
      ?.prepare(
        "INSERT OR REPLACE INTO search_jobs (id, partial, final, expires_at) VALUES (?, NULL, NULL, ?)",
      )
      .bind(id, Date.now() + ttlMs)
      .run();
    const work = (async () => {
      await registered?.catch(() => {});
      let saved = Promise.resolve();
      try {
        const done = await run((early) => {
          partial.resolve(early);
          saved = saved.then(() => save("partial", early));
        });
        final.resolve(done);
        await saved;
        await save("final", done);
      } catch (e) {
        const failed = { __error: String(e?.message || e) };
        final.resolve(failed);
        await saved;
        await save("final", failed);
      } finally {
        setTimeout(() => memory.delete(id), ttlMs);
      }
    })();
    keepAlive(work);
    db
      ?.prepare("DELETE FROM search_jobs WHERE expires_at < ?")
      .bind(Date.now())
      .run()
      .catch(() => {});
    await registered?.catch(() => {});
  };

  // the first results of a job: { kind: "partial" | "final", data }, or null
  // when there is no such job (or it gave nothing in waitMs)
  const first = async (id, db, waitMs = 20_000) => {
    const job = memory.get(id);
    if (job)
      return Promise.race([
        job.partial.then((data) => ({ kind: "partial", data })),
        job.final.then((data) => ({ kind: "final", data })),
      ]);
    if (!db) return null;
    const until = Date.now() + waitMs;
    let row = await read(db, id);
    while (row && Date.now() < until) {
      if (row.final) return { kind: "final", data: JSON.parse(row.final) };
      if (row.partial) return { kind: "partial", data: JSON.parse(row.partial) };
      await sleep(pollMs);
      row = await read(db, id);
    }
    return null;
  };

  // the finished results, or null
  const final = async (id, db, waitMs = 20_000) => {
    const job = memory.get(id);
    if (job) return job.final;
    if (!db) return null;
    const until = Date.now() + waitMs;
    let row = await read(db, id);
    while (row && Date.now() < until) {
      if (row.final) return JSON.parse(row.final);
      await sleep(pollMs);
      row = await read(db, id);
    }
    return null;
  };

  return { start, first, final };
};
