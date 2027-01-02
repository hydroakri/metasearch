import { afterEach, expect, test } from "bun:test";

// other test files replace ./startpage.js with a mock for the whole run; the
// query string loads the real module as a separate instance
const { default: searchStartpage } = await import("./startpage.js?real");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// an unsolvable-in-time challenge (difficulty 6) vs an easy one (difficulty 4)
const challengePage = (difficulty) =>
  `<script id="anubis_challenge" type="application/json">${JSON.stringify({
    challenge: { id: `c${difficulty}`, randomData: "ab".repeat(64) },
    rules: { algorithm: "fast", difficulty },
  })}</script>`;
const resultsPage = `<div class="result css-x"><a class="result-title result-link css-y" href="https://example.com/a"><h2>Example A</h2></a><p class="description css-z">about a</p></div>`;

const fakeStartpage = (log) => async (url, init = {}) => {
  const u = new URL(url);
  const cookie = init.headers?.cookie || "";
  log.push(`${u.pathname}${cookie.includes("pass=") ? " +pass" : ""}`);
  if (u.pathname.includes("pass-challenge"))
    return new Response(null, {
      status: 302,
      headers: { "set-cookie": "pass=ok; Path=/" },
    });
  if (u.pathname === "/") return new Response(challengePage(4));
  // searches without a pass get the hard challenge
  if (!cookie.includes("pass="))
    return new Response(challengePage(6), {
      headers: { "set-cookie": "seed=1; Path=/" },
    });
  return new Response(resultsPage);
};

test("a search that meets the hard challenge gets its pass from the home page instead", async () => {
  const log = [];
  globalThis.fetch = fakeStartpage(log);
  const out = await searchStartpage("rust");
  expect(out.results.web.results[0].url).toBe("https://example.com/a");
  // search -> home page -> its pass -> search again with the pass; the
  // difficulty-6 challenge from the search is never solved
  expect(log.filter((l) => l.startsWith("/.within")).length).toBe(1);
  expect(log.at(-1)).toContain("+pass");
});

test("with a relay, every request of one pass goes through it under one session", async () => {
  const sessions = [];
  globalThis.fetch = async (url, init = {}) => {
    expect(String(url)).toBe("http://relay.test/sp");
    const body = JSON.parse(init.body);
    sessions.push(body.session);
    return Response.json({
      status: 200,
      cookies: [],
      body: resultsPage,
    });
  };
  const relay = { url: "http://relay.test/ddg", secret: "s" };
  const first = await searchStartpage("one", 0, {}, relay);
  const second = await searchStartpage("two", 0, {}, relay);
  expect(first.startpage_transport).toBe("relay");
  expect(second.startpage_transport).toBe("relay");
  expect(sessions.length).toBe(2);
  expect(sessions[0]).toBe(sessions[1]);
  expect(sessions[0]).toMatch(/^[0-9a-f]{16}$/);
});

test("when the relay fails the search goes out directly", async () => {
  const log = [];
  const direct = fakeStartpage(log);
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://relay.test")) return new Response("", { status: 404 });
    return direct(url, init);
  };
  const out = await searchStartpage("x", 0, {}, { url: "http://relay.test/ddg", secret: "s" });
  expect(out.results.web.results[0].url).toBe("https://example.com/a");
  expect(out.startpage_transport).toBe("direct");
  expect(log.length).toBeGreaterThan(0);
});

test("an address that is turned away is not asked again at once", async () => {
  const fresh = (await import("./startpage.js?blocked")).default;
  let asked = 0;
  globalThis.fetch = async () => {
    asked++;
    return new Response("307 Temporary Redirect", {
      status: 307,
      headers: { location: "http://localhost/" },
    });
  };
  const first = await fresh("one").catch((e) => e);
  expect(first.blocked).toBe(true);
  const second = await fresh("two").catch((e) => e);
  expect(second.blocked).toBe(true);
  expect(second.message).toContain("cooling down");
  expect(asked).toBe(1);
});

test("cancelled relay searches do not fall back to direct traffic", async () => {
  const controller = new AbortController();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    controller.abort();
    init.signal.throwIfAborted();
  };
  await expect(searchStartpage("cancel", 0, {}, {
    url: "http://relay.test/ddg", secret: "s", signal: controller.signal,
  })).rejects.toThrow();
  expect(calls).toEqual(["http://relay.test/sp"]);
});
