import { DurableObject } from "cloudflare:workers";
import app from "./index.js";

// Entry point for Cloudflare itself (wrangler.cloud.toml); `wrangler dev` on a
// server of your own uses ./index.js directly.
//
// The free plan stops a Worker after 10ms of CPU, which one search does not fit
// in. A Durable Object gets 30s per request, so everything that searches runs in
// one, and the Worker only passes the request on. It is one object at a time on
// purpose: running all day it uses about 11,000 of the free 13,000 GB-s, a
// second one would not fit. It also keeps the running searches and the
// startpage pass in one memory.

// these only pass a file or an image through, and need no object
const LIGHT =
  /^\/(?:s\/.*|about|bangs|api|vthumb|wf|pfp\/.*|rimg\/t|rimg\/fav|favicon\.ico)$/;

export const isLight = (request) => {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const { pathname, searchParams } = new URL(request.url);
  return LIGHT.test(pathname) || (pathname === "/" && !searchParams.has("q"));
};

export class Search extends DurableObject {
  fetch(request) {
    return app.fetch(request, this.env, this.ctx);
  }
}

export default {
  fetch(request, env, ctx) {
    if (isLight(request)) return app.fetch(request, env, ctx);
    // named after the deployed version: an object that is in use keeps running
    // the old code after a deploy, and goes away once it is idle
    const name = env.VERSION?.id || "main";
    return env.SEARCH.get(env.SEARCH.idFromName(name)).fetch(request);
  },
};
