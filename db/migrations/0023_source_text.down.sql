-- 0023_source_text (down)
--
-- Drops the text of every source and the files waiting for review. Quotations
-- and footnotes already in your writing are untouched. The original files can
-- be brought in again; text that was pasted cannot, so take a full private
-- export first, which keeps every page in sources/texts/.

DROP TABLE IF EXISTS source_text_import;
DROP TABLE IF EXISTS source_text_page;
