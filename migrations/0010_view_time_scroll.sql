-- View time and scroll length.
-- From the page beacon. `seconds` (0007) stays the visible, active time. These add the rest.
ALTER TABLE proposal_views ADD COLUMN open_seconds INTEGER;  -- wall-clock time the page was open, visible or not
ALTER TABLE proposal_views ADD COLUMN idle_seconds INTEGER;  -- visible seconds with no scroll, mouse, touch or key input for 30+ seconds
ALTER TABLE proposal_views ADD COLUMN scroll_px INTEGER;     -- total distance scrolled, up and down, in CSS pixels
ALTER TABLE proposal_views ADD COLUMN scroll_ups INTEGER;    -- times they scrolled back up 300+ px to reread
ALTER TABLE proposal_views ADD COLUMN page_px INTEGER;       -- page length in CSS pixels at their screen width
ALTER TABLE proposal_views ADD COLUMN screen_px INTEGER;     -- their screen (viewport) height in CSS pixels
