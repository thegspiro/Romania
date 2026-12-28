-- 0019_writing_marks (down)
--
-- Drops the list of marks, the private notes on them, and the count that stops
-- an unfinished document being published. The marks themselves stay in the
-- text, and the version of the application this rolls back to shows them as the
-- codes they are -- on public pages too. Search for "source-needed", "come-back"
-- and "re-edit" and remove them first if any published piece holds one.
--
-- A full private export taken first keeps the notes in essays/marks.json.

DROP TABLE IF EXISTS writing_mark_note;
DROP TABLE IF EXISTS writing_mark;

SET @undo_source_needed := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_build'
      AND COLUMN_NAME = 'source_needed_count') = 1,
  'ALTER TABLE manuscript_build DROP COLUMN source_needed_count',
  'DO 0');
PREPARE undo_source_needed FROM @undo_source_needed;
EXECUTE undo_source_needed;
DEALLOCATE PREPARE undo_source_needed;
