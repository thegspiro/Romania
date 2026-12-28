-- 0025_committee_copy (up)
--
-- What a university asks of the copy its committee gets, and its Word template.
--
-- Each step looks before it acts, because MySQL commits every ALTER by itself
-- and a run that stopped halfway has to be able to go on.

SET @ddl_committee_format := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_detail'
      AND COLUMN_NAME = 'committee_format') = 0,
  'ALTER TABLE manuscript_detail
     ADD COLUMN committee_format JSON NULL,
     ADD COLUMN word_template_file_id BIGINT UNSIGNED NULL,
     ADD CONSTRAINT fk_manuscript_word_template
       FOREIGN KEY (word_template_file_id) REFERENCES file_object (id) ON DELETE SET NULL',
  'DO 0');
PREPARE apply_committee_format FROM @ddl_committee_format;
EXECUTE apply_committee_format;
DEALLOCATE PREPARE apply_committee_format;

-- A third version of a document. Repeating this changes nothing.
ALTER TABLE manuscript_build
  MODIFY COLUMN layout ENUM('reading', 'editing', 'committee') NOT NULL DEFAULT 'reading';
