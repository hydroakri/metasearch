import {
  assemble,
  decode,
  favicon,
  host,
  pickBrowserHeaders,
  startExtras,
  strongOnly,
  text,
} from "./extras.js";
import { ddgRegion } from "./regions.js";

const TIME = { pd: "d", pw: "w", pm: "m", py: "y" };
const SAFE = { strict: "1", moderate: "-1", off: "-2" };

const realUrl = (href) => {
  const raw = decode(href);
  const full = raw.startsWith("//") ? `https:${raw}` : raw;
  try {
    const u = new URL(full);
    return u.pathname === "/l/" ? u.searchParams.get("uddg") || "" : full;
  } catch {
    return "";
  }
};

export const parseDdg = (html) => {
  const parts = html.split(
    /(?=<a [^>]*class=['"](?:result__a|result-link)['"])/,
  );
  const results = [];
  for (const part of parts) {
    const a = part.match(/^<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const url = realUrl(a[1]);
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url))
      continue;
    const h = host(url);
    const snippet =
      part.match(
        /class=['"](?:result__snippet|result-snippet)['"][^>]*>([\s\S]*?)<\/(?:a|td)>/,
      )?.[1] || "";
    const description = strongOnly(snippet.replace(/<(\/?)b>/g, "<$1strong>"));
    results.push({
      title: text(a[2]) || h,
      url,
      description,
      snippet: description,
      age: null,
      meta_url: { hostname: h, favicon: favicon(h) },
      profile: { name: h, img: null },
      thumbnail: null,
      deep_results: null,
      cluster: null,
    });
  }
  return {
    results,
    more: /value="Next"|class="next_form"|Next Page/.test(html),
  };
};

// A 202 is duckduckgo's captcha page. Asking again at once only prolongs it, so
// leave it alone for a while, twice as long each time it happens again, and let
// the other engines answer.
const COOLDOWN_MS = 90 * 1000;
const COOLDOWN_MAX_MS = 30 * 60 * 1000;
let cooldown = COOLDOWN_MS;
let blockedUntil = 0;

export default async function searchDdg(
  query,
  page = 0,
  { safe, time, region } = {},
) {
  if (Date.now() < blockedUntil)
    throw Object.assign(new Error("duckduckgo is cooling down"), {
      status: 202,
      blocked: true,
    });
  const params = new URLSearchParams({ q: query });
  params.set("kl", ddgRegion(region));
  if (SAFE[safe]) params.set("kp", SAFE[safe]);
  if (TIME[time]) params.set("df", TIME[time]);
  if (page > 0) {
    params.set("s", String(page * 10));
    params.set("dc", String(page * 10 + 1));
  }
  const extras = page === 0 ? startExtras(query) : null;
  const attempts = [
    { base: "https://lite.duckduckgo.com/lite/", method: "GET" },
    { base: "https://html.duckduckgo.com/html/", method: "POST" },
    { base: "https://html.duckduckgo.com/html/", method: "GET" },
    { base: "https://lite.duckduckgo.com/lite/", method: "POST" },
  ];
  let status = 0;
  for (const { base, method } of attempts) {
    const origin = new URL(base).origin;
    const isPost = method === "POST";
    const res = await fetch(isPost ? base : `${base}?${params}`, {
      method,
      headers: pickBrowserHeaders(
        isPost
          ? {
              "content-type": "application/x-www-form-urlencoded",
              origin,
              referer: `${origin}/`,
              "sec-fetch-site": "same-origin",
            }
          : { "sec-fetch-site": "none" },
      ),
      ...(isPost ? { body: params.toString() } : {}),
      signal: AbortSignal.timeout(3500),
    }).catch(() => null);
    status = res?.status || status;
    if (res?.status !== 200) {
      // an unread body holds one of the few connections a Worker may have open
      await res?.body?.cancel();
      if (status === 202) {
        blockedUntil = Date.now() + cooldown;
        cooldown = Math.min(cooldown * 2, COOLDOWN_MAX_MS);
        break;
      }
      continue;
    }
    const { results, more } = parseDdg(await res.text());
    if (results.length) {
      cooldown = COOLDOWN_MS;
      return assemble(query, results, more, extras);
    }
  }
  throw Object.assign(new Error(`duckduckgo refused (${status})`), {
    status,
    blocked: true,
  });
}
