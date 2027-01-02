import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const src = readFileSync(
  new URL("../public/web/index.js", import.meta.url),
  "utf8",
);

test("re-rendering the sidebar clears the entity box it put outside the sidebar", () => {
  expect(src).toMatch(
    /querySelectorAll\("\.entity-wrap"\)\) old\.remove\(\);\s*let infobox = renderInfobox/,
  );
});

const mergeUpdates = src.slice(
  src.indexOf("  let touched = false;"),
  src.indexOf("  let pk = self.__ms.pk;"),
);

test.each([
  "untouched",
  "scroll",
  "pointerdown",
])("progressive results preserve the list only after interaction (%s)", async (interaction) => {
  const results = ["a", "b"];
  const requests = [];
  const releases = [];
  const events = new Map();
  const { promise: finished, resolve: remove } = Promise.withResolvers();
  const waiting = { lastElementChild: {}, remove };
  const update = (urls, revision, partial) => ({
    results: { web: { results: urls.map((url) => ({ url })) } },
    revision,
    partial,
    engines_pending: partial ? ["slow"] : [],
  });
  const data = update(results, 1, true);
  const box = {
    querySelectorAll: () => results.map((url) => ({ getAttribute: () => url })),
    contains: () => false,
    replaceChildren: (urls) => results.splice(0, results.length, ...urls),
    append: (urls) => results.push(...urls),
  };
  runInNewContext(mergeUpdates, {
    data,
    self: { __ms: { upgrade: "job" } },
    scrollY: interaction === "scroll" ? 40 : 0,
    document: {
      getElementById: (id) =>
        id === "results-all" ? box : { replaceChildren() {} },
      createDocumentFragment: () =>
        Object.assign([], {
          append(url) {
            this.push(url);
          },
        }),
    },
    tool: {},
    addEventListener: (type, callback) => events.set(type, callback),
    hasMoreResults: true,
    normalize() {},
    refillWhenLow() {},
    renderAllTab: () => data.results.web.results.map(({ url }) => url),
    renderSidebar() {},
    showGeniusInstantAnswer() {},
    showQuoteInstantAnswer() {},
    renderWebResult: ({ url }) => url,
    safeUrl: (url) => url,
    skippedChip() {},
    engineChip: () => waiting,
    fetch: (url) => {
      requests.push(url);
      return new Promise((release) => releases.push(release));
    },
  });
  const respond = (payload) =>
    releases.shift()({ ok: true, json: async () => ({ data: payload }) });
  expect(results).toEqual(["a", "b"]);
  expect(requests).toEqual(["/pu/job?after=1"]);
  events.get(interaction)?.();
  respond(update(["b", "c", "a"], 2, true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(results).toEqual(
    interaction === "untouched" ? ["b", "c", "a"] : ["a", "b", "c"],
  );
  expect(requests).toEqual(["/pu/job?after=1", "/pu/job?after=2"]);
  respond(update(["d", "b", "a", "c"], 3, false));
  await finished;
  expect(results).toEqual(
    interaction === "untouched" ? ["d", "b", "a", "c"] : ["a", "b", "c", "d"],
  );
});

test("the early results are signed before they are handed out", () => {
  const server = readFileSync(new URL("./index.js", import.meta.url), "utf8");
  expect(server).toMatch(
    /await signCloaked\(early, env\.JWT_SECRET\);\s*onPartial\(early\)/,
  );
});
