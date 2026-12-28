-- 0025_committee_copy (down)
--
-- Drops the university's settings and which Word template was chosen. The
-- template's file stays in storage. Committee copies already made keep their
-- file and are listed as reading copies, the nearest thing the older version
-- has a name for.
UPDATE manuscript_build SET layout = 'reading' WHERE layout = 'committee';

ALTER TABLE manuscript_build
  MODIFY COLUMN layout ENUM('reading', 'editing') NOT NULL DEFAULT 'reading';

SET @undo_committee_format := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_detail'
      AND COLUMN_NAME = 'committee_format') = 1,
  'ALTER TABLE manuscript_detail
     DROP FOREIGN KEY fk_manuscript_word_template,
     DROP COLUMN word_template_file_id,
     DROP COLUMN committee_format',
  'DO 0');
PREPARE undo_committee_format FROM @undo_committee_format;
EXECUTE undo_committee_format;
DEALLOCATE PREPARE undo_committee_format;
