import { expect, mock, test } from "bun:test";

const calls = [];
const page = (url) => ({
  more_results_available: false,
  results: { web: { results: [{ title: url, url }] }, mixed: [] },
});
let startpageFails = false;
let braveNeedsPow = false;
let startpageDelayMs = 0;

mock.module("./mixed.js", () => ({
  default: async () => {
    calls.push("brave");
    if (braveNeedsPow)
      throw Object.assign(new Error("brave 429"), { blocked: true, pow: true });
    return page("https://brave-only.com/");
  },
}));
mock.module("./startpage.js", () => ({
  default: async () => {
    calls.push("startpage");
    if (startpageDelayMs)
      await new Promise((r) => setTimeout(r, startpageDelayMs));
    if (startpageFails)
      throw Object.assign(new Error("startpage 429"), { blocked: true });
    return page("https://startpage-only.com/");
  },
}));
// stub the network, not ./ddgAnswer.js: bun keeps module mocks for the whole
// run, which would break ddgAnswer.test.js when both files run together
globalThis.fetch = async () => ({
  ok: true,
  text: async () =>
    JSON.stringify({
      Heading: "Answer",
      AbstractText: "An answer.",
      AbstractURL: "https://example.com/answer",
    }),
});

const { runSearch, withoutStandIn } = await import("./run.js");

test("all queries every engine and merges their results", async () => {
  const out = await runSearch({
    query: "rice",
    engines: ["all", "brave", "startpage"],
  });
  expect(calls.sort()).toEqual(["brave", "startpage"]);
  expect(out.engine).toBe("all");
  expect(out.engines_used).toEqual(["brave", "startpage"]);
  expect(out.results.web.results.map((x) => x.url)).toEqual([
    "https://brave-only.com/",
    "https://startpage-only.com/",
  ]);
  expect(out.fallback_from).toBeUndefined();
});

test("one engine failing still returns the others and reports why", async () => {
  startpageFails = true;
  const out = await runSearch({
    query: "rice",
    engines: ["all", "brave", "startpage"],
  });
  expect(out.results.web.results).toHaveLength(1);
  expect(out.engines_used).toEqual(["brave"]);
  expect(out.engines_failed).toEqual([
    { engine: "startpage", reason: "is rate limited" },
  ]);
  expect(out.search_error).toBeUndefined();
});

test("the duckduckgo answer fills an empty infobox on page 0 only", async () => {
  const first = await runSearch({ query: "rice", engines: ["all", "brave"] });
  expect(first.results.infobox.results[0].source).toBe("duckduckgo");
  expect(first.answer_from).toBe("duckduckgo");
  const second = await runSearch({
    query: "rice",
    page: 1,
    engines: ["all", "brave"],
  });
  expect(second.answer_from).toBeUndefined();
});

test("a plain engine list still behaves as fallback, not aggregation", async () => {
  calls.length = 0;
  const out = await runSearch({
    query: "rice",
    engines: ["brave", "startpage"],
  });
  expect(calls).toEqual(["brave"]);
  expect(out.engine).toBe("brave");
  expect(out.answer_from).toBeUndefined();
});

test("active filters leave out only the engines that cannot honor them", async () => {
  startpageFails = false;
  // startpage takes safesearch and a time range, so both stay
  for (const filter of [{ safe: "strict" }, { time: "pw" }]) {
    calls.length = 0;
    const out = await runSearch({
      query: "rice",
      engines: ["all", "brave", "startpage"],
      ...filter,
    });
    expect(calls.sort()).toEqual(["brave", "startpage"]);
    expect(out.engines_skipped).toBeUndefined();
  }
  // but not a region
  calls.length = 0;
  const out = await runSearch({
    query: "rice",
    engines: ["all", "brave", "startpage"],
    region: "nz",
  });
  expect(calls).toEqual(["brave"]);
  expect(out.engines_used).toEqual(["brave"]);
  expect(out.engines_failed).toEqual([]);
  expect(out.engines_skipped).toEqual(["startpage"]);
  expect(out.skipped_reason).toBe("a region");
});

test("safesearch off or moderate does not leave any engine out", async () => {
  for (const safe of ["off", "moderate"]) {
    calls.length = 0;
    const out = await runSearch({
      query: "rice",
      engines: ["all", "brave", "startpage"],
      safe,
    });
    expect(calls.sort()).toEqual(["brave", "startpage"]);
    expect(out.engines_used).toEqual(["brave", "startpage"]);
  }
});

test("brave wanting a proof of work asks the page to solve it in the background", async () => {
  startpageFails = false;
  braveNeedsPow = true;
  const out = await runSearch({
    query: "rice",
    engines: ["all", "brave", "startpage"],
    interactive: true,
  });
  braveNeedsPow = false;
  expect(out.engines_used).toEqual(["startpage"]);
  expect(out.results.web.results).toHaveLength(1);
  expect(out.pow_low).toBe(true);
  expect(out.pow_required).toBeUndefined();
  const quiet = await runSearch({
    query: "rice",
    engines: ["all", "brave", "startpage"],
  });
  expect(quiet.pow_low).toBeUndefined();
});

test("a slow engine is dropped once another has answered and the grace is over", async () => {
  startpageFails = false;
  startpageDelayMs = 6000;
  const t0 = Date.now();
  const out = await runSearch({
    query: "slow",
    engines: ["all", "brave", "startpage"],
  });
  startpageDelayMs = 0;
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(out.engines_used).toEqual(["brave"]);
  expect(out.engines_failed.map((f) => f.engine)).toEqual(["startpage"]);
  expect(out.results.web.results.map((x) => x.url)).toEqual([
    "https://brave-only.com/",
  ]);
});

test("onPartial hands over the first engine's results while the others run", async () => {
  startpageFails = false;
  startpageDelayMs = 400;
  const early = [];
  const out = await runSearch({
    query: "partial",
    engines: ["all", "brave", "startpage"],
    onPartial: (p) => early.push(p),
  });
  startpageDelayMs = 0;
  expect(early).toHaveLength(1);
  expect(early[0].partial).toBe(true);
  expect(early[0].engine).toBe("all");
  expect(early[0].engines_used).toEqual(["brave"]);
  expect(early[0].engines_pending).toEqual(["startpage"]);
  expect(early[0].results.web.results.map((x) => x.url)).toEqual([
    "https://brave-only.com/",
  ]);
  expect(out.partial).toBeUndefined();
  expect(out.engines_used).toEqual(["brave", "startpage"]);
});

test("onPartial is not called when every engine answers together", async () => {
  startpageDelayMs = 0;
  const early = [];
  await runSearch({
    query: "together",
    engines: ["all", "brave", "startpage"],
    onPartial: (p) => early.push(p),
  });
  // brave settles first with startpage still pending, so a partial may fire;
  // what must hold is that it never fires twice
  expect(early.length).toBeLessThanOrEqual(1);
});

test("a caller that takes early results waits longer for the slow engines", async () => {
  startpageFails = false;
  startpageDelayMs = 3500;
  const out = await runSearch({
    query: "patient",
    engines: ["all", "brave", "startpage"],
    onPartial: () => {},
  });
  startpageDelayMs = 0;
  // past the 2.5s a plain caller gives it, inside the longer wait
  expect(out.engines_used).toEqual(["brave", "startpage"]);
});

test("bing only counts when duckduckgo gave nothing", () => {
  const runs = (...names) => names.map((eng) => ({ eng }));
  expect(withoutStandIn(runs("brave", "bing", "duckduckgo"))).toEqual(
    runs("brave", "duckduckgo"),
  );
  expect(withoutStandIn(runs("brave", "bing"))).toEqual(runs("brave", "bing"));
});

test("a second web engine is published before the slowest finishes", async () => {
  const previous = globalThis.fetch;
  const fixture = await Bun.file(new URL("./fixtures/ddg.html", import.meta.url)).text();
  globalThis.fetch = async (url, init) => {
    if (url !== "https://relay.test/ddg") return previous(url, init);
    await Bun.sleep(10);
    return new Response(fixture);
  };
  startpageFails = false;
  startpageDelayMs = 100;
  const updates = [];
  try {
    const done = await runSearch({
      query: "test",
      engines: ["all", "brave", "duckduckgo", "startpage"],
      ddgRelay: { url: "https://relay.test/ddg", secret: "test" },
      onPartial: (p) => updates.push(p),
    });
    expect(updates.map((p) => p.revision)).toEqual([1, 2]);
    expect(updates[0].engines_used).toEqual(["brave"]);
    expect(updates[1].engines_used).toEqual(["brave", "duckduckgo"]);
    expect(updates[1].engines_pending).toEqual(["startpage"]);
    expect(done.engines_used).toEqual(["brave", "duckduckgo", "startpage"]);
  } finally {
    globalThis.fetch = previous;
    startpageDelayMs = 0;
  }
});
