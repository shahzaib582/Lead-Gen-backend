-- Performance indexes for dashboard date-range scans and Startup Council ingest dedup.
-- All additive and IF NOT EXISTS. On a large, live table prefer running each
-- statement with CREATE INDEX CONCURRENTLY (outside a transaction) to avoid
-- holding a write lock; at current data sizes a plain create is instant.

-- getDashboardPerformance / getDashboardRecentActivity filter campaign_leads by
-- (user_id, status) and range over sent_at. A composite index serves that scan
-- better than the existing single-column indexes.
CREATE INDEX IF NOT EXISTS idx_campaign_leads_user_status_sent_at
  ON campaign_leads (user_id, status, sent_at);

-- Same endpoints filter by user_id + reply_received and range over
-- reply_received_at.
CREATE INDEX IF NOT EXISTS idx_campaign_leads_user_reply_at
  ON campaign_leads (user_id, reply_received_at);

-- Startup Council ingest dedups on metadata->>'slug'. Index the expression so
-- that dedup lookups don't scan the JSONB of every source row.
CREATE INDEX IF NOT EXISTS idx_leads_data_metadata_slug
  ON leads_data ((metadata->>'slug'));
