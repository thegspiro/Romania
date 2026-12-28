-- 0018_source_link (up)
--
-- What the operator has said about a source and something else: that it is
-- worth having beside one chapter, that it bears on one person, organization,
-- place or event, or that it is not relevant to one chapter and should stop
-- being suggested there.
--
-- This is separate from `relationship`. A relationship is a statement about
-- history that can be published and drawn on the graph. A row here is a working
-- note about where to look while writing, is never shown to a reader, and has
-- no visibility column because there is no page it could be visible on.
--
-- One row per pair, so "kept with this chapter" and "not relevant to this
-- chapter" cannot both be true.
CREATE TABLE IF NOT EXISTS source_link (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_item_id  BIGINT UNSIGNED NOT NULL,
  -- An essay, person, organization, place or event.
  target_item_id  BIGINT UNSIGNED NOT NULL,
  relation        ENUM('linked', 'hidden') NOT NULL DEFAULT 'linked',
  created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                  ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_source_link_pair (source_item_id, target_item_id),
  KEY ix_source_link_target (target_item_id, relation),
  CONSTRAINT fk_source_link_source
    FOREIGN KEY (source_item_id) REFERENCES content_item (id) ON DELETE CASCADE,
  CONSTRAINT fk_source_link_target
    FOREIGN KEY (target_item_id) REFERENCES content_item (id) ON DELETE CASCADE,
  CONSTRAINT ck_source_link_not_self CHECK (source_item_id <> target_item_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
