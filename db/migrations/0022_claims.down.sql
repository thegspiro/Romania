-- 0022_claims (down)
--
-- Drops the claims, the positions sources take on them, and the notes. The
-- text and its footnotes are untouched, but the codes stay in the text and the
-- version this rolls back to shows them as they are, on public pages too.
-- Search for "my-claim" and remove them first if any published piece has one.
--
-- A full private export taken first keeps everything in essays/claims.json.

DROP TABLE IF EXISTS claim_place;
DROP TABLE IF EXISTS claim_source;
DROP TABLE IF EXISTS claim;
