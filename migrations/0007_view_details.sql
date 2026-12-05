-- View details ("click on views and see a list of views and see details about the view (like
-- location, device, browser, time ...)"). Approximate location only, from Cloudflare's own request data. No raw IP.
ALTER TABLE proposal_views ADD COLUMN region TEXT;
ALTER TABLE proposal_views ADD COLUMN timezone TEXT;
ALTER TABLE proposal_views ADD COLUMN network TEXT;       -- ISP or company network name (asOrganization)
ALTER TABLE proposal_views ADD COLUMN os TEXT;
ALTER TABLE proposal_views ADD COLUMN browser TEXT;
ALTER TABLE proposal_views ADD COLUMN language TEXT;
ALTER TABLE proposal_views ADD COLUMN referer_path TEXT;
ALTER TABLE proposal_views ADD COLUMN seconds INTEGER;    -- active time on page, from the page beacon
ALTER TABLE proposal_views ADD COLUMN scroll_pct INTEGER; -- deepest scroll, 0 to 100
ALTER TABLE proposal_views ADD COLUMN last_section TEXT;  -- deepest section heading reached
