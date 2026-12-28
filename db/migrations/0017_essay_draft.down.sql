-- 0017_essay_draft (down)
--
-- Drops the working copies. Every saved essay and its whole revision history
-- are untouched; what is lost is typing that was autosaved and never saved as
-- a version. Save open essays before rolling back.

DROP TABLE IF EXISTS essay_draft;
