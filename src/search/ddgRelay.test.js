import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { hedged, isChallenge, parseDdgHtml } from "./ddgRelay.js";

const fixture = readFileSync(
  new URL("./fixtures/ddg.html", import.meta.url),
  "utf8",
);

test("parses title, direct url and snippet from the html endpoint", () => {
  const results = parseDdgHtml(fixture);
  expect(results.length).toBe(3);
  for (const r of results) {
    expect(r.title.length).toBeGreaterThan(0);
    expect(r.url).toMatch(/^https?:\/\//);
    expect(r.snippet.length).toBeGreaterThan(0);
    expect(r.snippet).not.toContain("<");
  }
  expect(results[0].url).toContain("wikipedia.org");
});

test("skips ads and non-http links", () => {
  const html =
    '<div class="result results_links result--ad"><a class="result__a" href="https://ad.example/">Ad</a></div>' +
    '<div class="result results_links"><a class="result__a" href="javascript:x">Bad</a></div>';
  expect(parseDdgHtml(html)).toEqual([]);
});

test("skips duckduckgo's sponsored-link redirector", () => {
  const html =
    '<div class="result results_links"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x">Sponsored</a></div>';
  expect(parseDdgHtml(html)).toEqual([]);
});

test("recognises the captcha page", () => {
  expect(
    isChallenge(
      '<form id="challenge-form" action="//duckduckgo.com/anomaly.js">',
    ),
  ).toBe(true);
  expect(isChallenge(fixture)).toBe(false);
});

const later = (ms, value, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(value), ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    });
  });

test("hedged returns the first answer and aborts the slower request", async () => {
  const aborted = [];
  let n = 0;
  const out = await hedged((signal) => {
    const id = ++n;
    signal.addEventListener("abort", () => aborted.push(id));
    return later(id === 1 ? 500 : 50, `answer ${id}`, signal);
  }, 100);
  expect(out).toBe("answer 2");
  expect(aborted).toEqual([1]);
});

test("hedged does not start a second request when the first is quick", async () => {
  let n = 0;
  const out = await hedged((signal) => (n++, later(20, "fast", signal)), 100);
  await later(150);
  expect(out).toBe("fast");
  expect(n).toBe(1);
});

test("hedged starts the second at once when the first fails", async () => {
  let n = 0;
  const t0 = Date.now();
  const out = await hedged((signal) => {
    if (++n === 1) return Promise.reject(new Error("502"));
    return later(10, "second", signal);
  }, 5000);
  expect(out).toBe("second");
  expect(Date.now() - t0).toBeLessThan(500);
});

test("hedged gives up after two failures", async () => {
  let n = 0;
  await expect(
    hedged(() => Promise.reject(new Error(`fail ${++n}`)), 50),
  ).rejects.toThrow("fail 2");
});
