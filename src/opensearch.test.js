import { expect, test } from "bun:test";
import { opensearchXml, siteOrigin } from "./opensearch.js";

test("the site origin is https on a public host even when the worker saw http", () => {
  expect(siteOrigin("http://search.hydroakri.cc/s/opensearch.xml")).toBe(
    "https://search.hydroakri.cc",
  );
});

test("a local dev server keeps its own scheme and port", () => {
  expect(siteOrigin("http://127.0.0.1:8801/s/opensearch.xml")).toBe(
    "http://127.0.0.1:8801",
  );
});

test("the description names the visitor's host and searches with GET", () => {
  const xml = opensearchXml("https://search.hydroakri.cc");
  expect(xml).toContain("<ShortName>search.hydroakri.cc</ShortName>");
  expect(xml).toContain(
    'method="GET" template="https://search.hydroakri.cc/?q={searchTerms}"',
  );
  expect(xml).toContain(
    'template="https://search.hydroakri.cc/suggest?q={searchTerms}&amp;format=opensearch"',
  );
  expect(xml).not.toContain("tiago.zip");
});
