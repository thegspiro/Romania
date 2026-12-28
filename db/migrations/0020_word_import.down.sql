-- 0020_word_import (down)
--
-- Imports not yet confirmed are lost, and so are the length targets on
-- sections. Pieces already created from an import are ordinary essays and stay.

DROP TABLE IF EXISTS word_import;

SET @undo_word_target := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_section'
      AND COLUMN_NAME = 'word_target_low') = 1,
  'ALTER TABLE manuscript_section DROP COLUMN word_target_low, DROP COLUMN word_target_high',
  'DO 0');
PREPARE undo_word_target FROM @undo_word_target;
EXECUTE undo_word_target;
DEALLOCATE PREPARE undo_word_target;
