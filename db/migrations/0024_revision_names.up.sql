-- 0024_revision_names (up)
--
-- Names for earlier versions, such as "sent to committee".
--
-- A table of its own rather than a column on essay_revision, for two reasons.
-- A revision is append-only and nothing updates one. And a chapter that has not
-- changed between two occasions is the same revision both times, so it needs
-- both names.
CREATE TABLE IF NOT EXISTS essay_revision_name (
  content_item_id  BIGINT UNSIGNED NOT NULL,
  revision_number  INT UNSIGNED    NOT NULL,
  name             VARCHAR(120)    NOT NULL,
  created_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (content_item_id, revision_number, name),
  CONSTRAINT fk_essay_revision_name_revision
    FOREIGN KEY (content_item_id, revision_number)
    REFERENCES essay_revision (content_item_id, revision_number) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
