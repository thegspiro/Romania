-- 0023_source_text (up)
--
-- The text of a source, page by page, so a passage can be found and quoted
-- with its page number.
--
-- Most of it is other authors' published work. It is for the operator alone,
-- whatever the visibility of the source it belongs to, which is why it is a
-- table of its own and not a column that a public read could pick up.
CREATE TABLE IF NOT EXISTS source_text_page (
  -- Names the page for good. Its position changes when one is added before it,
  -- and a form opened before that must still save to the page it showed.
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_item_id  BIGINT UNSIGNED NOT NULL,
  -- Order in the source. Not the printed number, which can be missing, roman,
  -- or start at 237.
  position        INT UNSIGNED    NOT NULL,
  -- What is printed on the page: "45", "xii". NULL where nothing is.
  label           VARCHAR(40)     NULL,
  body            MEDIUMTEXT      NOT NULL,
  PRIMARY KEY (source_item_id, position),
  UNIQUE KEY uq_source_text_page_id (id),
  CONSTRAINT fk_source_text_page_source
    FOREIGN KEY (source_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- A file waiting to be read or reviewed. The file leaves the row when it has
-- been read, and the pages leave it when they reach their source.
CREATE TABLE IF NOT EXISTS source_text_import (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  original_filename  VARCHAR(255)    NOT NULL,
  state              ENUM('pending', 'ready', 'failed', 'imported') NOT NULL DEFAULT 'pending',
  document           MEDIUMBLOB      NULL,
  proposal           JSON            NULL,
  error              VARCHAR(1000)   NULL,
  source_item_id     BIGINT UNSIGNED NULL,
  page_count         INT UNSIGNED    NOT NULL DEFAULT 0,
  created_at         DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at         DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                     ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  CONSTRAINT fk_source_text_import_source
    FOREIGN KEY (source_item_id) REFERENCES content_item (id) ON DELETE SET NULL
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
