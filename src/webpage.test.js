import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const src = readFileSync(
  new URL("../public/web/index.js", import.meta.url),
  "utf8",
);

test("re-rendering the sidebar clears the entity box it put outside the sidebar", () => {
  expect(src).toMatch(
    /querySelectorAll\("\.entity-wrap"\)\) old\.remove\(\);\s*const infobox = renderInfobox/,
  );
});

test("the finished list is not swapped in once the reader has touched the page", () => {
  expect(src).toMatch(/if \(!touched && scrollY < 120/);
  expect(src).toMatch(/\["pointerdown", "keydown", "wheel", "touchstart"\]/);
});
