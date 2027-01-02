import { solveAnubis } from "./anubisSolve.js";
import { emptyResults } from "./shape.js";

const BASE = "https://www.startpage.com";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
const TIMEOUT_MS = 8000;
// the pass is a JWT that lives 300s; keep ours a little shorter so a stale one
// is never sent, which cost a wasted round trip and a second solve
const PASS_TTL_MS = 270 * 1000;
const CHALLENGE_RE =
  /id="anubis_challenge" type="application\/json">([\s\S]*?)<\/script>/;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

// The pass is bound to the egress IP, so it is kept per isolate only,
// never in D1 where another colo's isolate would pick it up.
let pass = null;

// The pass only lasts five minutes and getting one costs three requests, so a
// search after a quiet spell took 2 to 3 seconds instead of half a second.
// While searches keep coming, fetch a fresh pass from the home page shortly
// before the old one dies; after IDLE_MS without a search, stop. A Worker on
// Cloudflare may drop the timer, which only brings the old behaviour back.
const IDLE_MS = 15 * 60 * 1000;
let lastSearch = 0;
let refresher = null;

const decode = (s) =>
  s
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ENTITIES[e])
    .replaceAll("&nbsp;", " ");

const text = (html) =>
  decode(
    html
      .replace(/<!--.*?-->/gs, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " "),
  ).trim();

const cookiesOf = (resp) =>
  resp.headers.getSetCookie().map((c) => c.split(";")[0]);

// Searches can go out through the same relay as duckduckgo's (over Tor, from an
// address Startpage does not treat as a datacenter one). The pass is bound to
// the egress address, so every request of one pass goes through one Tor
// circuit, named by a session id the relay turns into its SOCKS login.
let session = null;
const SESSION_MS = PASS_TTL_MS;

const relaySession = () => {
  if (!session || session.until < Date.now())
    session = {
      id: [...crypto.getRandomValues(new Uint8Array(8))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
      until: Date.now() + SESSION_MS,
    };
  return session.id;
};

async function viaRelay(relay, path, cookie) {
  const res = await fetch(relay.url.replace(/\/ddg$/, "/sp"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-relay-secret": relay.secret,
    },
    body: JSON.stringify({ session: relaySession(), path, cookie: cookie || "" }),
    signal: relay.signal
      ? AbortSignal.any([relay.signal, AbortSignal.timeout(TIMEOUT_MS)])
      : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    session = null;
    throw new Error(`startpage relay http ${res.status}`);
  }
  const { status, cookies = [], location, body = "" } = await res.json();
  const headers = new Headers();
  for (const c of cookies) headers.append("set-cookie", c);
  if (location) headers.set("location", location);
  return new Response(status === 302 ? null : body, { status, headers });
}

async function get(path, cookie, options = {}, relay = null) {
  if (relay) return viaRelay(relay, path, cookie);
  return fetch(BASE + path, {
    headers: { "user-agent": UA, ...(cookie && { cookie }) },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...options,
  });
}

async function clear(html, seed, target, relay = null) {
  const parsed = JSON.parse(html.match(CHALLENGE_RE)?.[1] ?? "null");
  if (!parsed?.challenge || parsed.rules?.algorithm !== "fast")
    throw Object.assign(new Error("startpage challenge not supported"), {
      blocked: true,
    });
  const started = Date.now();
  const { hash, nonce } = await solveAnubis(
    parsed.challenge.randomData,
    parsed.rules.difficulty,
  );
  const qs = new URLSearchParams({
    id: parsed.challenge.id,
    response: hash,
    nonce: String(nonce),
    redir: target,
    elapsedTime: String(Date.now() - started),
  });
  const resp = await get(
    `/.within.website/x/cmd/anubis/api/pass-challenge?${qs}`,
    seed.join("; "),
    {},
    relay,
  );
  const cookies = [...seed, ...cookiesOf(resp)];
  if (resp.status !== 302 || cookies.length <= seed.length)
    throw Object.assign(new Error(`startpage pass ${resp.status}`), {
      blocked: true,
    });
  return cookies.join("; ");
}

export async function warmStartpage(relay = null) {
  const resp = await get("/", null, {}, relay);
  const html = await resp.text();
  if (!CHALLENGE_RE.test(html)) return;
  pass = {
    cookie: await clear(html, cookiesOf(resp), "/", relay),
    until: Date.now() + PASS_TTL_MS,
    via: relay ? "relay" : "direct",
  };
}

function keepWarm() {
  lastSearch = Date.now();
  if (refresher) return;
  refresher = setTimeout(async () => {
    refresher = null;
    if (Date.now() - lastSearch > IDLE_MS) return;
    await warmStartpage().catch(() => {});
    keepWarm();
  }, PASS_TTL_MS - 30 * 1000);
}

export function parseStartpageHtml(html) {
  const out = [];
  for (const block of html.split('<div class="result css-').slice(1)) {
    const link = block.match(
      /class="result-title result-link[^"]*"\s+href="([^"]+)"[^>]*>\s*<h2[^>]*>([\s\S]*?)<\/h2>/,
    );
    if (!link) continue;
    const url = decode(link[1]);
    if (!/^https?:\/\//.test(url)) continue;
    const title = text(link[2]);
    if (!title) continue;
    const snippet = text(
      block.match(/<p class="description[^"]*"[^>]*>([\s\S]*?)<\/p>/)?.[1] ??
        "",
    );
    out.push({ title, url, snippet });
  }
  return out;
}

const shape = (items, more) => ({
  more_results_available: more,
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

// startpage's own values for our safesearch and time filters
const SAFE = { off: "none", moderate: "moderate", strict: "heavy" };
const TIME = { pd: "d", pw: "w", pm: "m", py: "y" };

export default async function searchStartpage(
  query,
  page = 0,
  filters = {},
  relay = null,
) {
  if (relay?.url && relay?.secret) {
    try {
      return await searchOnce(query, page, filters, relay);
    } catch {
      if (relay.signal?.aborted) throw relay.signal.reason;
      // the relay is down, too slow or not updated yet: go out directly
    }
  }
  return searchOnce(query, page, filters, null);
}

// Startpage answers an address it has had enough of with a redirect instead of
// results (to its "redirecting" page, or to http://localhost/). Keep asking and
// it stays that way, so leave it alone for a while, twice as long each time.
const COOLDOWN_MS = 2 * 60 * 1000;
const COOLDOWN_MAX_MS = 60 * 60 * 1000;
let cooldown = COOLDOWN_MS;
let blockedUntil = 0;

async function searchOnce(query, page, filters, relay) {
  if (!relay && Date.now() < blockedUntil)
    throw Object.assign(new Error("startpage is cooling down"), {
      blocked: true,
    });
  const params = new URLSearchParams({ q: query });
  if (page > 0) params.set("page", String(page + 1));
  if (SAFE[filters.safe]) params.set("qadf", SAFE[filters.safe]);
  if (TIME[filters.time]) params.set("with_date", TIME[filters.time]);
  const target = `/do/search?${params}`;

  let html;
  for (let round = 0; round < 2; round++) {
    const via = relay ? "relay" : "direct";
    const cookie =
      pass && pass.until > Date.now() && (pass.via ?? "direct") === via
        ? pass.cookie
        : null;
    const resp = await get(target, cookie, {}, relay);
    html = await resp.text();
    if (resp.status === 429 || resp.status === 403)
      throw Object.assign(new Error(`startpage ${resp.status}`), {
        blocked: true,
      });
    if (resp.status >= 300 && resp.status < 400) {
      if (!relay) {
        blockedUntil = Date.now() + cooldown;
        cooldown = Math.min(cooldown * 2, COOLDOWN_MAX_MS);
        // no point in renewing the pass of an address that is turned away
        clearTimeout(refresher);
        refresher = null;
      }
      throw Object.assign(new Error(`startpage redirected (${resp.status})`), {
        blocked: true,
      });
    }
    if (!CHALLENGE_RE.test(html)) break;
    pass = null;
    if (round === 1)
      throw Object.assign(new Error("startpage challenge looped"), {
        blocked: true,
      });
    // A search without a pass is given a much harder challenge than the home
    // page (difficulty 6 against 4 from the oci address, which takes seconds
    // and usually runs out of nonces), and the pass from the home page is
    // accepted for searches. So fetch the pass there, and only solve this
    // challenge when the home page does not give one.
    await warmStartpage(relay).catch(() => {});
    if (!pass)
      pass = {
        cookie: await clear(html, cookiesOf(resp), target, relay),
        until: Date.now() + PASS_TTL_MS,
        via,
      };
  }

  const items = parseStartpageHtml(html);
  if (!items.length) {
    const title = text(
      html.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1] ?? "",
    );
    throw new Error(
      `startpage returned no results (${title.slice(0, 60) || "no title"}, ${html.length} bytes)`,
    );
  }
  // the keep-warm refresh goes out directly, which only helps direct searches
  if (!relay) {
    cooldown = COOLDOWN_MS;
    keepWarm();
  }
  return {
    ...shape(items, items.length >= 8),
    startpage_transport: relay ? "relay" : "direct",
  };
}
