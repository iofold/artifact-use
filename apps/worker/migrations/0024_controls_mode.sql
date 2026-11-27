-- Where an artifact's comment and share controls sit.
--   bar   a slim bar above the page; the artifact runs in a frame under it
--   dock  one floating control on the page itself, for artifacts that need
--         the whole window (full-screen apps, pages that must not be framed)
-- 'bar' is the default for every artifact, including the existing ones.
ALTER TABLE artifacts ADD COLUMN controls_mode TEXT NOT NULL DEFAULT 'bar';
