-- 0018_source_link (down)
--
-- Drops the links between sources and chapters, people, organizations, places
-- and events, and the record of which suggestions were marked not relevant.
-- Every source, essay, mention and citation is untouched. A full private
-- export (`admin export`) taken first keeps the links in
-- sources/links.json.

DROP TABLE IF EXISTS source_link;
