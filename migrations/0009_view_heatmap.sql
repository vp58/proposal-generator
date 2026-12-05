-- View heatmap.
-- One JSON blob per view from the page beacon: screen width and height, page height, mouse rest points
-- [x, y, weight] in document pixels, clicks and taps [x, y, touch], and seconds on screen per 2% band of the page.
ALTER TABLE proposal_views ADD COLUMN heat_json TEXT;
