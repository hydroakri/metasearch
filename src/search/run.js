import { parseQuery } from "../query.js";
import { mergeRuns, rebuildMixed } from "./aggregate.js";
import searchBing from "./bing.js";
import searchBrowserbase from "./browserbase.js";
import searchDdg from "./ddg.js";
import ddgAnswer from "./ddgAnswer.js";
import searchDdgRelay from "./ddgRelay.js";
import { siteOf } from "./domain.js";
import searchExa from "./exa.js";
import searchImages, { IMG_LAYOUTS, IMG_SIZES } from "./images.js";
import searchKagiWeb from "./kagi.js";
import searchMixed from "./mixed.js";
import searchNews from "./news.js";
import { emptyResults } from "./shape.js";
import searchStartpage from "./startpage.js";
import { enrichEntity, warmEntity, wikiFile } from "./wiki.js";

function firstWeb(data) {
  const web = data?.results?.web?.results || [];
  const r = web.find((x) => x?.url && x?.title);
  if (!r) return;
  return {
    title: r.title,
    url: r.url,
    snippet: r.description || r.snippet || "",
  };
}

const AGGREGATE_TIMEOUT_MS = 12000;
// once one engine has results, the others get this much longer; brave answers
// in about a second, so a slow engine no longer holds the page for ten
const AGGREGATE_GRACE_MS = 2500;
// a caller that takes the first engine's results early (onPartial) has
// already shown something, so waiting longer for the rest costs it nothing:
// a cold startpage solve or a slow tor circuit still makes it into the list
const AGGREGATE_PATIENT_MS = 6000;

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

// Resolves when every engine has settled, or graceMs after the first one that
// produced something usable. An engine still running by then counts as timed
// out; its late answer is dropped.
const gather = (engines, run, usable, graceMs, onUpdate) =>
  new Promise((resolve) => {
    if (!engines.length) return resolve([]);
    const done = new Map();
    let timer;
    let finished = false;
    const finish = () => {
      finished = true;
      clearTimeout(timer);
      resolve(
        engines.map(
          (eng) => done.get(eng) || { eng, error: new Error("timed out") },
        ),
      );
    };
    for (const eng of engines) {
      run(eng)
        .then(
          (result) => ({ eng, result }),
          (error) => ({ eng, error }),
        )
        .then((outcome) => {
          if (finished) return;
          done.set(eng, outcome);
          if (done.size === engines.length) return finish();
          if (outcome.result && usable(outcome.result)) {
            timer ??= setTimeout(finish, graceMs);
            onUpdate?.(
              engines.filter((e) => done.has(e)).map((e) => done.get(e)),
              engines,
            );
          }
        });
    }
  });

const normalizeWeb = (data) => {
  const web = data?.results?.web?.results;
  if (Array.isArray(web)) {
    data.results.web.results = web.map((r) => ({
      ...r,
      snippet: r.snippet || r.description || "",
      description: r.description || r.snippet || "",
    }));
  }
};

// official site first, and no more than two results per domain in the top ten
const rankFirstPage = (data) => {
  const ranked = data?.results?.web?.results;
  if (Array.isArray(ranked) && ranked.length) {
    const domain = (u) => {
      try {
        return new URL(u).hostname.replace(/^www\./, "");
      } catch {
        return "";
      }
    };
    const host = (r) =>
      (r.meta_url?.hostname || domain(r.url)).replace(/^www\./, "");
    const depth = (r) =>
      r.display_url
        ? r.display_url.split(" › ").slice(1).join("/").length
        : URL.canParse(r.url)
          ? new URL(r.url).pathname.length - 1
          : 0;
    const site = domain(data.results.infobox?.results?.[0]?.site || "");
    let official = -1;
    if (site)
      for (let i = 0; i < Math.min(20, ranked.length); i++) {
        if (host(ranked[i]) !== site) continue;
        if (official < 0 || depth(ranked[i]) < depth(ranked[official]))
          official = i;
      }
    if (official > 0) ranked.unshift(...ranked.splice(official, 1));
    const seen = {};
    const head = [];
    const tail = [];
    for (const r of ranked) {
      const d = siteOf(host(r));
      seen[d] = (seen[d] || 0) + 1;
      (seen[d] > 2 && head.length < 10 ? tail : head).push(r);
    }
    data.results.web.results = [...head, ...tail];
  }
};

// Bing stands in for duckduckgo, whose results are largely bing's: when both
// answered, merging both would count one index twice, so only duckduckgo stays.
export const withoutStandIn = (runs) =>
  runs.some((r) => r.eng === "duckduckgo")
    ? runs.filter((r) => r.eng !== "bing")
    : runs;

// Brave carries the non-web blocks (infobox, news, faq, ...) and the layout
// list, so it is the base when present; the merged web list replaces its own.
const combineRuns = (runs) => {
  const base = runs.find((r) => r.eng === "brave") || runs[0];
  const merged = mergeRuns(runs.map((r) => ({ engine: r.eng, data: r.data })));
  const results = { ...base.data.results };
  if (!results.infobox?.results?.length) {
    const other = runs.find((r) => r.data.results?.infobox?.results?.length);
    if (other) results.infobox = other.data.results.infobox;
  }
  results.web = { ...(base.data.results?.web || {}), results: merged };
  results.mixed = rebuildMixed(results.mixed, merged.length);
  return {
    ...base.data,
    more_results_available: runs.some((r) => r.data.more_results_available),
    results,
  };
};

const hasAnything = (data, tab) => {
  const r = data?.results;
  if (!r) return false;
  if (tab === "images" || tab === "news") return Boolean(r.length);
  return Boolean(
    r.web?.results?.length ||
      r.news?.results?.length ||
      r.videos?.results?.length ||
      r.infobox?.results?.length ||
      r.discussions?.results?.length ||
      r.rich?.length,
  );
};

export async function runSearch({
  query,
  type = "web",
  page = 0,
  engines = ["brave"],
  lens,
  db,
  clearance,
  relaySecret,
  ddgRelay,
  interactive = false,
  safe,
  time,
  region,
  size,
  layout,
  onPartial,
  defer,
  split = false,
  patience = split ? 40 : 600,
} = {}) {
  const filters = {
    safe: ["off", "moderate", "strict"].includes(safe) ? safe : undefined,
    time: ["pd", "pw", "pm", "py"].includes(time) ? time : undefined,
    region: /^[a-z]{2}$/.test(region || "") ? region : undefined,
  };
  const parsed = parseQuery(query, { lens });
  if (parsed.redirectUrl) {
    return { query, type, page, redirect: parsed.redirectUrl, parsed };
  }

  const tab = parsed.tab || type || "web";
  const q = parsed.engineQuery || parsed.query || "";
  const webTab = tab !== "images" && tab !== "news" && tab !== "maps";
  // "all" as the first entry asks for every engine at once (web tab only);
  // any other list keeps the old try-in-order-and-fall-back behaviour.
  const aggregate = engines[0] === "all" && webTab;
  const order = engines.filter(
    (e, i, a) => e !== "all" && a.indexOf(e) === i && (webTab || e === "brave"),
  );
  if (!order.length) order.push("brave");
  const attempts = order.length > 1 ? 1 : 2;

  const t0 = Date.now();
  const warm = page === 0 && tab === "web" && q ? warmEntity(q) : null;
  const answer =
    aggregate && page === 0 && q
      ? ddgAnswer(parsed.query || q).catch(() => null)
      : null;
  let data;
  let used = order[0];
  const errors = [];
  let powRequired = false;
  let powWanted = false;
  let skipped;
  let enginesUsed;
  const viaRelay = Boolean(ddgRelay?.url && ddgRelay?.secret);
  const controller = new AbortController();
  const relay =
    viaRelay && aggregate
      ? { ...ddgRelay, signal: controller.signal }
      : ddgRelay;
  const attemptOne = async (eng) => {
    let attempt;
    if (tab === "images")
      attempt = await searchImages(q, page, {
        attempts,
        clearance,
        safe: filters.safe,
        region: filters.region,
        size: IMG_SIZES.includes(size) ? size : undefined,
        layout: IMG_LAYOUTS.includes(layout) ? layout : undefined,
      });
    else if (tab === "news")
      attempt = await searchNews(q, page, {
        attempts,
        clearance,
        ...filters,
      });
    else if (eng === "kagi") attempt = await searchKagiWeb(q, page, db);
    else if (eng === "exa") attempt = await searchExa(q, page, relaySecret);
    else if (eng === "bing") attempt = await searchBing(q, page, filters);
    else if (eng === "duckduckgo")
      attempt = viaRelay
        ? await searchDdgRelay(q, page, relay)
        : await searchDdg(q, page, filters);
    else if (eng === "startpage")
      attempt = await searchStartpage(
        q,
        page,
        filters,
        relay?.startpage === false ? null : relay,
      );
    else if (eng === "browserbase") attempt = await searchBrowserbase(q, page);
    else
      attempt = await searchMixed(q, page, {
        attempts,
        clearance,
        ...filters,
      });
    return attempt;
  };

  if (aggregate) {
    // an engine that can't apply an active filter is left out, or its results
    // would break the restriction. "off" restricts nothing and "moderate" is
    // what the other engines already do, so only "strict", a time range and a
    // region count. brave, bing and duckduckgo asked directly take all three,
    // startpage everything but a region, the rest none of them
    const active = [
      ["strict safesearch", filters.safe === "strict", "safe"],
      ["a time range", Boolean(filters.time), "time"],
      ["a region", Boolean(filters.region), "region"],
    ].filter(([, on]) => on);
    const takes = {
      brave: ["safe", "time", "region"],
      bing: ["safe", "time", "region"],
      ...(viaRelay ? {} : { duckduckgo: ["safe", "time", "region"] }),
      startpage: ["safe", "time"],
    };
    const cannot = (e) =>
      active.filter(([, , kind]) => !(takes[e] || []).includes(kind));
    const leftOut = order.filter(
      (e) => e !== "browserbase" && cannot(e).length,
    );
    if (leftOut.length)
      skipped = {
        engines: leftOut,
        reason: [
          ...new Set(leftOut.flatMap((e) => cannot(e).map(([name]) => name))),
        ].join(" and "),
      };
    let revision = 0;
    const settled = await gather(
      order.filter((e) => e !== "browserbase" && !cannot(e).length),
      (eng) => withTimeout(attemptOne(eng), AGGREGATE_TIMEOUT_MS),
      (result) => hasAnything(result, tab),
      onPartial ? AGGREGATE_PATIENT_MS : AGGREGATE_GRACE_MS,
      (soFar, all) => {
        if (!onPartial || page !== 0 || tab !== "web") return;
        const early = withoutStandIn(
          soFar
            .filter((o) => o.result && hasAnything(o.result, tab))
            .map(({ eng, result }) => ({ eng, data: result })),
        );
        if (!early.length) return;
        // what the first engines have: merged and ranked like the final list,
        // minus the slow extras (instant answer, wiki lookups)
        const partial = combineRuns(early);
        normalizeWeb(partial);
        rankFirstPage(partial);
        onPartial({
          query: parsed.query,
          type: "web",
          page,
          engine: "all",
          took: Date.now() - t0,
          engines_used: early.map((r) => r.eng),
          engines_pending: all.filter((e) => !soFar.some((o) => o.eng === e)),
          partial: true,
          revision: ++revision,
          parsed,
          ...partial,
        });
      },
    );
    controller.abort();
    let runs = [];
    for (const { eng, result, error } of settled) {
      if (result && hasAnything(result, tab)) runs.push({ eng, data: result });
      else
        errors.push({
          engine: eng,
          error: error || new Error("returned no results"),
        });
    }
    runs = withoutStandIn(runs);
    if (!runs.length && order.includes("browserbase")) {
      try {
        const result = await withTimeout(
          attemptOne("browserbase"),
          AGGREGATE_TIMEOUT_MS,
        );
        if (hasAnything(result, tab))
          runs.push({ eng: "browserbase", data: result });
      } catch (error) {
        errors.push({ engine: "browserbase", error });
      }
    }
    if (runs.length) {
      data = combineRuns(runs);
      enginesUsed = runs.map((r) => r.eng);
      used = "all";
    } else if (interactive && errors.some((e) => e.error?.pow)) {
      powRequired = true;
    }
    // brave needs a proof of work from the visitor's browser but the other
    // engines answered: show their results and let the page solve it quietly
    // in the background (pow_low), or brave would never come back
    if (runs.length && interactive && errors.some((e) => e.error?.pow))
      powWanted = true;
  } else {
    for (const eng of order) {
      try {
        const attempt = await attemptOne(eng);
        const ok = hasAnything(attempt, tab);
        if (ok || !data) {
          data = attempt;
          used = eng;
        }
        if (ok) break;
      } catch (e) {
        errors.push({ engine: eng, error: e });
        if (interactive && e?.pow && !data) {
          powRequired = true;
          break;
        }
      }
    }
  }

  let answerFrom;
  if (answer && data && !data.results?.infobox?.results?.length) {
    const box = await answer;
    if (box) {
      data.results.infobox = box;
      answerFrom = "duckduckgo";
    }
  }
  const failed = !data;
  if (!data) data = { more_results_available: false, results: emptyResults() };
  const took = Date.now() - t0;

  const web = data?.results?.web?.results;
  normalizeWeb(data);

  const lead = page === 0 && tab === "web" ? web?.[0] : null;
  const t1 = Date.now();
  const enriching = Promise.all([
    page === 0 && data?.results?.infobox
      ? enrichEntity(data.results.infobox, warm)
      : null,
    lead
      ? wikiFile(lead)
          .then((file) => {
            if (file) data.results.file = file;
          })
          .catch(() => {})
      : null,
  ]);
  let settled = false;
  enriching.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  defer?.(enriching.catch(() => {}));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await Promise.race([enriching, wait(patience)]);
  const box = data?.results?.infobox?.results?.[0];
  let late;
  if (split && box && !settled) {
    box.pending = true;
    late = Promise.race([enriching.catch(() => {}), wait(4000)]).then(() => ({
      extract: box.extract,
      facts: box.facts,
      site: box.site,
      sidebar: box.sidebar,
    }));
  }

  const enrich = Date.now() - t1;
  if (page === 0) rankFirstPage(data);

  const first_result = parsed.firstResult ? firstWeb(data) : undefined;
  const outType = tab === "videos" ? "web" : tab;

  return {
    query: parsed.query,
    type: outType,
    page,
    engine: used,
    took,
    ...(enginesUsed
      ? {
          engines_used: enginesUsed,
          engines_failed: errors.map((e) => ({
            engine: e.engine,
            reason: e.error?.blocked
              ? "is rate limited"
              : String(e.error?.message || e.error),
          })),
        }
      : {}),
    ...(answerFrom ? { answer_from: answerFrom } : {}),
    timing: { engine: took, enrich },
    late,
    ...(!aggregate && used !== order[0]
      ? {
          fallback_from: order[0],
          fallback_reason: errors.find((e) => e.engine === order[0])?.error
            ?.blocked
            ? "is rate limited"
            : "didn't answer",
        }
      : {}),
    ...(powRequired ? { pow_required: true } : {}),
    ...(powWanted ? { pow_low: true } : {}),
    ...(skipped
      ? { engines_skipped: skipped.engines, skipped_reason: skipped.reason }
      : {}),
    ...(failed
      ? {
          search_error: errors
            .map((e) => `${e.engine}: ${String(e.error?.message || e.error)}`)
            .join("; "),
        }
      : {}),
    parsed,
    ...(first_result ? { first_result } : {}),
    ...data,
  };
}
