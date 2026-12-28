-- 0019_writing_marks (up)
--
-- Marks the author leaves in their own text: a source is still needed here,
-- come back to this, this needs another pass. In the text a mark is a short
-- code such as [[source-needed:k7f2m9qd]].
--
-- `writing_mark` is a projection of the prose, like `mention` and `citation`:
-- rebuilt wholesale by every save, written by nothing else. It exists so that
-- "what is unfinished, and where" is a query.
CREATE TABLE IF NOT EXISTS writing_mark (
  content_item_id  BIGINT UNSIGNED NOT NULL,
  -- Order in the text. Part of the key because a copied passage carries its
  -- mark, and its code, with it.
  position         INT UNSIGNED    NOT NULL,
  code             VARCHAR(16)     NOT NULL,
  kind             ENUM('source_needed', 'come_back', 're_edit') NOT NULL,
  -- The words just before it, so a list of marks can say what each is about.
  context          VARCHAR(300)    NOT NULL DEFAULT '',
  PRIMARY KEY (content_item_id, position),
  KEY ix_writing_mark_kind (kind),
  KEY ix_writing_mark_code (code),
  CONSTRAINT fk_writing_mark_item
    FOREIGN KEY (content_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- The author's private note on a mark. Kept out of the text on purpose: public
-- search reads the text, and a note such as "ask the archivist about X" would
-- be found by it.
--
-- Keyed by the code alone, so that a passage moved to another chapter keeps
-- its note. `content_item_id` follows the mark at each save.
CREATE TABLE IF NOT EXISTS writing_mark_note (
  code             VARCHAR(16)     NOT NULL,
  content_item_id  BIGINT UNSIGNED NOT NULL,
  note             VARCHAR(2000)   NOT NULL,
  created_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                   ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (code),
  KEY ix_writing_mark_note_item (content_item_id),
  CONSTRAINT fk_writing_mark_note_item
    FOREIGN KEY (content_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- How many "source needed" marks a compiled document printed. Recorded when it
-- is assembled, because the text will have moved on by the time somebody asks
-- to publish the file. Zero for every existing build, which is true: none was
-- compiled after marks existed.
SET @ddl_source_needed := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_build'
      AND COLUMN_NAME = 'source_needed_count') = 0,
  'ALTER TABLE manuscript_build
     ADD COLUMN source_needed_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER word_count',
  'DO 0');
PREPARE apply_source_needed FROM @ddl_source_needed;
EXECUTE apply_source_needed;
DEALLOCATE PREPARE apply_source_needed;
