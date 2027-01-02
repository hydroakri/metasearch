// Used instead of ./ddg.js (which asks duckduckgo directly) when a relay is set.
import { emptyResults } from "./shape.js";

// DuckDuckGo web results come through a small relay that fetches the
// html.duckduckgo.com page over Tor and hands the HTML back unchanged (see
// relay/ddg-relay.mjs). DuckDuckGo shows an image captcha to datacenter and
// Cloudflare addresses, and does not to Tor exits (12 of 12 sampled exits
// returned results). Parsing stays here, covered by a fixture test, so the
// relay needs no change when the markup does.

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  "#x27": "'",
};

const decode = (s) =>
  s.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e) => ENTITIES[e]);

const text = (html) =>
  decode(html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ")).trim();

export const isChallenge = (html) =>
  /anomaly-modal|challenge-form|anomaly\.js/.test(html);

export function parseDdgHtml(html) {
  const out = [];
  for (const block of html.split('<div class="result results_links').slice(1)) {
    if (/result--ad/.test(block.slice(0, 200))) continue;
    const link = block.match(
      /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/,
    );
    if (!link) continue;
    const url = decode(link[1]);
    if (!/^https?:\/\//.test(url)) continue;
    // sponsored links go through this redirector (ddgs filters it the same way)
    if (url.startsWith("https://duckduckgo.com/y.js?")) continue;
    const title = text(link[2]);
    if (!title) continue;
    const snippet = text(
      block.match(/<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)?.[1] ??
        "",
    );
    out.push({ title, url, snippet });
  }
  return out;
}

const shape = (items) => ({
  more_results_available: false,
  results: {
    ...emptyResults(),
    web: {
      results: items.map((r) => {
        let host = "";
        try {
          host = new URL(r.url).hostname.replace(/^www\./, "");
        } catch {}
        return {
          title: r.title,
          url: r.url,
          snippet: r.snippet,
          description: r.snippet,
          desc_html: false,
          age: null,
          meta_url: host
            ? {
                hostname: host,
                favicon: `https://icons.duckduckgo.com/ip3/${host}.ico`,
              }
            : null,
          profile: host ? { name: host, img: null } : null,
          thumbnail: null,
          deep_results: null,
          cluster: null,
        };
      }),
    },
  },
});

// A Tor circuit is picked at random per request, and the slow ones (3 to 5
// seconds, against about 1.6 for a good one) set how long a search takes. If
// the first request is still out after HEDGE_MS, ask once more on another
// circuit and keep whichever answers first; a failure starts the second at
// once. At most two requests per search.
export const HEDGE_MS = 2000;

export const hedged = (ask, ms = HEDGE_MS) =>
  new Promise((resolve, reject) => {
    const ctrls = [];
    let fails = 0;
    let timer;
    const start = () => {
      clearTimeout(timer);
      if (ctrls.length >= 2) return;
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      ask(ctrl.signal).then(
        (value) => {
          clearTimeout(timer);
          for (const c of ctrls) if (c !== ctrl) c.abort();
          resolve(value);
        },
        (error) => {
          if (++fails >= 2) {
            clearTimeout(timer);
            reject(error);
          } else start();
        },
      );
      if (ctrls.length < 2) timer = setTimeout(start, ms);
    };
    start();
  });

export default async function searchDdgRelay(query, page = 0, relay) {
  if (!relay?.url || !relay?.secret)
    throw new Error("ddg relay not configured");
  if (page > 0)
    return { more_results_available: false, results: emptyResults() };
  const html = await hedged(async (signal) => {
    if (relay.signal?.aborted) throw relay.signal.reason;
    const res = await fetch(relay.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-relay-secret": relay.secret,
      },
      body: JSON.stringify({ query }),
      signal: relay.signal ? AbortSignal.any([signal, relay.signal]) : signal,
    });
    if (!res.ok)
      throw Object.assign(new Error(`ddg relay http ${res.status}`), {
        blocked: res.status === 429,
      });
    return res.text();
  });
  if (isChallenge(html))
    throw Object.assign(new Error("ddg returned a challenge"), {
      blocked: true,
    });
  const items = parseDdgHtml(html);
  if (!items.length) throw new Error("ddg returned no results");
  return shape(items);
}
