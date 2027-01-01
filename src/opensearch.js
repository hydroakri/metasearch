// The OpenSearch description a browser reads to offer this site as a search
// engine. It must name the host the visitor is on, so it is built per request.

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// Behind a tunnel the worker sees plain http, but visitors use https
export const siteOrigin = (url) => {
  const u = new URL(url);
  return LOCAL.test(u.host) ? u.origin : `https://${u.host}`;
};

const esc = (s) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const opensearchXml = (origin) => {
  const host = new URL(origin).host;
  return `<?xml version="1.0" encoding="UTF-8"?><OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/"><ShortName>${esc(host)}</ShortName><InputEncoding>UTF-8</InputEncoding><Image width="16" height="16">${esc(origin)}/favicon.ico</Image><Url type="text/html" method="GET" template="${esc(origin)}/?q={searchTerms}"/><Url type="application/x-suggestions+json" method="GET" template="${esc(origin)}/suggest?q={searchTerms}&amp;format=opensearch"/></OpenSearchDescription>`;
};
