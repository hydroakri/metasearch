-- A search that has started but not finished: the first engine's results, then
-- the merged ones. Lets a page that lands on another instance than the one
-- running the search (as on Cloudflare) still get them.
CREATE TABLE IF NOT EXISTS search_jobs (
  id TEXT PRIMARY KEY,
  partial TEXT,
  final TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS search_jobs_expires ON search_jobs (expires_at);
