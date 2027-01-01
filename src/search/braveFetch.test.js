import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  claimToken,
  clearSession,
  getSession,
  stashSession,
  takeChallenge,
} from "./braveClearance.js";
import braveFetch from "./braveFetch.js";

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  takeChallenge(60_000);
  clearSession();
});

// the slice of D1 that the clearance code uses, on an in-memory sqlite
const makeDb = (tokens) => {
  const sql = new Database(":memory:");
  sql.run(
    "CREATE TABLE brave_clearance (kind TEXT, value TEXT, expires_at INTEGER, UNIQUE(kind, value))",
  );
  for (const t of tokens)
    sql.run("INSERT INTO brave_clearance VALUES ('token', ?, ?)", [
      t,
      Date.now() + 3600_000,
    ]);
  const stmt = (query, args = []) => ({
    bind: (...a) => stmt(query, a),
    first: async () => sql.query(query).get(...args) ?? null,
    run: async () => sql.query(query).run(...args),
    all: async () => ({ results: sql.query(query).all(...args) }),
  });
  return {
    prepare: (q) => stmt(q),
    left: () =>
      sql
        .query("SELECT count(*) n FROM brave_clearance WHERE kind='token'")
        .get().n,
  };
};

const withBrave = (handler) => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const cookie = init?.headers?.Cookie || "";
    calls.push({ url: String(url), cookie });
    return handler(String(url), cookie, calls.length);
  };
  return calls;
};
const page = () => new Response("<html>results</html>", { status: 200 });
// brave's 429 carries a proof-of-work challenge when a token would help
const refused = () =>
  new Response(
    JSON.stringify({
      type: "data",
      nodes: [
        { type: "data", data: [{ challengeSet: 1 }, { set_token: 2 }, "s"] },
      ],
    }),
    { status: 429 },
  );
const tokenOf = (cookie) => /captcha=([^;]+)/.exec(cookie)?.[1];

test("claimToken hands out each token once and then runs dry", async () => {
  const db = makeDb(["a", "b"]);
  const got = [(await claimToken(db)).token, (await claimToken(db)).token];
  expect(got.sort()).toEqual(["a", "b"]);
  expect(await claimToken(db)).toBeNull();
  expect(db.left()).toBe(0);
});

test("a web search spends one request and one token", async () => {
  const db = makeDb(["t1", "t2", "t3"]);
  const calls = withBrave((url, cookie) =>
    tokenOf(cookie) ? page() : refused(),
  );
  const resp = await braveFetch("https://search.brave.com/search?q=x", {
    clearance: { db },
    sniffBlockPage: true,
  });
  expect(resp.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(db.left()).toBe(2);
});

test("the next search uses a different token, never the spent one", async () => {
  const db = makeDb(["t1", "t2", "t3"]);
  const spent = new Set();
  const calls = withBrave((url, cookie) => {
    const t = tokenOf(cookie);
    if (!t || spent.has(t)) return refused();
    spent.add(t);
    return page();
  });
  for (const q of ["one", "two", "three"])
    await braveFetch(`https://search.brave.com/search?q=${q}`, {
      clearance: { db },
      sniffBlockPage: true,
    });
  expect(calls).toHaveLength(3);
  expect(new Set(calls.map((c) => tokenOf(c.cookie))).size).toBe(3);
});

test("a refused token is replaced by the next one in the pool", async () => {
  const db = makeDb(["bad", "good"]);
  const calls = withBrave((url, cookie) =>
    tokenOf(cookie) === "good" ? page() : refused(),
  );
  // which one is drawn first is random, so allow either order
  const resp = await braveFetch("https://search.brave.com/search?q=x", {
    clearance: { db },
    sniffBlockPage: true,
  });
  expect(resp.status).toBe(200);
  expect(calls.length).toBeLessThanOrEqual(2);
});

test("images keep the shared token: no claim, same cookie on later calls", async () => {
  const db = makeDb(["only"]);
  const calls = withBrave((url, cookie) =>
    tokenOf(cookie) ? page() : refused(),
  );
  for (const q of ["a", "b"])
    await braveFetch(`https://search.brave.com/images?q=${q}`, {
      clearance: { db },
      sniffBlockPage: true,
    });
  // the first call has nothing cached yet (as before); the second reuses it
  expect(tokenOf(calls.at(-1).cookie)).toBe("only");
  expect(db.left()).toBe(1);
});

// what brave sends for the html page when a token would help
const challengeHtml = `<html><script>kit.start(app, el, { data: [{ type: "data", data: { challengeSet: { set_token: "abcdef12", tokens: ["01234567"], zero_count: 1, solution_limit: 100, hash_function_params: { iterations: 2, memory_size: 512, hash_length: 32, parallelism: 1 } } } }] })</script></html>`;
const SERP = "https://search.brave.com/search?q=test&source=web";
const isData = (url) => url.includes("__data.json");
const granted = () =>
  new Response("<html>ok serp</html>", {
    headers: {
      "set-cookie":
        "__Secure-token#brave-search-captcha=; Max-Age=0, __Secure-session#brave-search-captcha=sess123; Max-Age=60",
    },
  });

test("probes the html page on a data 429 and reports the PoW wall when no tokens remain", async () => {
  const calls = withBrave((url) =>
    isData(url)
      ? new Response("<html>Request refused</html>", { status: 429 })
      : new Response(challengeHtml, { status: 429 }),
  );
  const caught = await braveFetch(SERP, {
    data: true,
    clearance: { db: makeDb([]) },
  }).catch((e) => e);
  expect(caught).toMatchObject({ status: 429, blocked: true, pow: true });
  expect(calls.map((c) => isData(c.url))).toEqual([true, false]);
  expect(takeChallenge(60_000)?.set_token).toBe("abcdef12");
});

test("returns the html page when only the data one is refused", async () => {
  withBrave((url) =>
    isData(url)
      ? new Response("<html>Request refused</html>", { status: 429 })
      : page(),
  );
  const resp = await braveFetch(SERP, { data: true, attempts: 1 });
  expect(await resp.text()).toBe("<html>results</html>");
});

test("redeems a token on the html page at once, then rides the session for free", async () => {
  const db = makeDb(["t1", "t2"]);
  const calls = withBrave((url, cookie) => {
    if (cookie.includes("session#")) return page();
    return cookie.includes("token#") && !isData(url) ? granted() : refused();
  });
  const ask = () => braveFetch(SERP, { data: true, clearance: { db } });
  await ask();
  expect(getSession()).toBe("__Secure-session#brave-search-captcha=sess123");
  await ask();
  await ask();
  expect(calls.map((c) => isData(c.url))).toEqual([false, true, true]);
  expect(calls[1].cookie).not.toContain("token#");
  expect(db.left()).toBe(1);
});

test("a session brave no longer takes is dropped for a token", async () => {
  const db = makeDb(["t1"]);
  stashSession("old");
  const calls = withBrave((url, cookie) =>
    cookie.includes("token#") ? granted() : refused(),
  );
  const resp = await braveFetch(SERP, { data: true, clearance: { db } });
  expect(resp.status).toBe(200);
  expect(calls).toHaveLength(2);
  expect(getSession()).toContain("sess123");
});

test("a refusal a token can't lift doesn't drain the pool", async () => {
  const db = makeDb(["t1", "t2", "t3", "t4"]);
  withBrave(() => new Response("<html>go away</html>", { status: 429 }));
  const caught = await braveFetch(SERP, {
    data: true,
    attempts: 1,
    clearance: { db },
  }).catch((e) => e);
  expect(caught.blocked).toBe(true);
  expect(db.left()).toBe(3);
});
