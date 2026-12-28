-- 0021_document_parts (down)
--
-- Loses the on/off switches and the text of the parts written in the
-- manuscript's settings: committee, dedication, abbreviations, note on
-- translation and vita. Copy that text out first. The abstract and the
-- acknowledgments are kept elsewhere and stay, and so do compiled files, which
-- only lose the label saying which version they are.

DROP TABLE IF EXISTS manuscript_part;

SET @undo_section_on := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_section'
      AND COLUMN_NAME = 'is_on') = 1,
  'ALTER TABLE manuscript_section DROP COLUMN is_on',
  'DO 0');
PREPARE undo_section_on FROM @undo_section_on;
EXECUTE undo_section_on;
DEALLOCATE PREPARE undo_section_on;

SET @undo_build_layout := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_build'
      AND COLUMN_NAME = 'layout') = 1,
  'ALTER TABLE manuscript_build DROP COLUMN layout, DROP COLUMN choices',
  'DO 0');
PREPARE undo_build_layout FROM @undo_build_layout;
EXECUTE undo_build_layout;
DEALLOCATE PREPARE undo_build_layout;
