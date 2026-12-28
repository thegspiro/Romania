-- 0021_document_parts (up)
--
-- The front and back matter of a compiled document, which parts are switched
-- on, and which PDF version a build was.

-- One row per part somebody has written or switched. A part with no row is on
-- and has no text, so an existing manuscript needs none.
--
-- The abstract and the acknowledgments keep their text in manuscript_detail,
-- where they already are; here they only have their switch.
CREATE TABLE IF NOT EXISTS manuscript_part (
  manuscript_item_id  BIGINT UNSIGNED NOT NULL,
  part                ENUM('title_page', 'copyright', 'committee', 'abstract', 'dedication',
                           'acknowledgments', 'contents', 'tables', 'figures', 'abbreviations',
                           'translation_note', 'bibliography', 'vita') NOT NULL,
  is_on               TINYINT(1)      NOT NULL DEFAULT 1,
  body_markdown       MEDIUMTEXT      NULL,
  PRIMARY KEY (manuscript_item_id, part),
  CONSTRAINT fk_manuscript_part_manuscript
    FOREIGN KEY (manuscript_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- The same switch for a piece in the outline: an appendix can be left out of
-- the document without being taken out of the outline.
SET @ddl_section_on := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_section'
      AND COLUMN_NAME = 'is_on') = 0,
  'ALTER TABLE manuscript_section ADD COLUMN is_on TINYINT(1) NOT NULL DEFAULT 1',
  'DO 0');
PREPARE apply_section_on FROM @ddl_section_on;
EXECUTE apply_section_on;
DEALLOCATE PREPARE apply_section_on;

-- What one build was: its PDF version, and the choices made for that file.
-- NULL choices mean it was compiled before there were any.
SET @ddl_build_layout := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'manuscript_build'
      AND COLUMN_NAME = 'layout') = 0,
  'ALTER TABLE manuscript_build
     ADD COLUMN layout ENUM(''reading'', ''editing'') NOT NULL DEFAULT ''reading'' AFTER format,
     ADD COLUMN choices JSON NULL AFTER source_needed_count',
  'DO 0');
PREPARE apply_build_layout FROM @ddl_build_layout;
EXECUTE apply_build_layout;
DEALLOCATE PREPARE apply_build_layout;
