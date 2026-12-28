-- 0020_word_import (up)
--
-- A Word document waiting to be brought in. The upload, what the worker made
-- of it, and the operator's choices so far all live in this one row, so
-- throwing an import away is deleting it and nothing else.
CREATE TABLE IF NOT EXISTS word_import (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  original_filename    VARCHAR(255)    NOT NULL,
  state                ENUM('pending', 'ready', 'failed', 'imported') NOT NULL DEFAULT 'pending',
  -- The file itself, here rather than in storage: it is wanted once, by the
  -- worker, and cleared as soon as it has been read. A stored file would be an
  -- orphan holding an unpublished draft.
  document             MEDIUMBLOB      NULL,
  -- The proposed pieces, written by the worker. Cleared when they are created.
  proposal             JSON            NULL,
  -- What the operator has changed on the review page and saved for later.
  choices              JSON            NULL,
  error                VARCHAR(1000)   NULL,
  -- Where the pieces went, and how many there were.
  manuscript_item_id   BIGINT UNSIGNED NULL,
  piece_count          INT UNSIGNED    NOT NULL DEFAULT 0,
  created_at           DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at           DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                       ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  CONSTRAINT fk_word_import_manuscript
    FOREIGN KEY (manuscript_item_id) REFERENCES content_item (id) ON DELETE SET NULL
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- The length a section is meant to have. Drafts state it in their headings
-- ("5,000–6,000 words"), and the import would otherwise have to drop it.
-- NULL means nobody has set one, which is true of every existing section.
SET @ddl_word_target := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_section'
      AND COLUMN_NAME = 'word_target_low') = 0,
  'ALTER TABLE manuscript_section
     ADD COLUMN word_target_low  INT UNSIGNED NULL,
     ADD COLUMN word_target_high INT UNSIGNED NULL',
  'DO 0');
PREPARE apply_word_target FROM @ddl_word_target;
EXECUTE apply_word_target;
DEALLOCATE PREPARE apply_word_target;
