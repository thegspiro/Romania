-- 0017_essay_draft (up)
--
-- One private working copy per essay, written every few seconds while the
-- operator types.
--
-- A working copy is deliberately not the essay. `essay_detail` is what a
-- visitor reads and what `mention` and `citation` are projected from, so
-- saving every keystroke into it would publish half-finished sentences and
-- rebuild the projections several times a minute. This table is read by the
-- editor and by nothing else.
--
-- The primary key is the essay, not an id: "one working copy per piece" is a
-- key rather than a rule somebody has to remember.
CREATE TABLE IF NOT EXISTS essay_draft (
  content_item_id  BIGINT UNSIGNED NOT NULL,
  title            VARCHAR(500)    NOT NULL,
  body_markdown    MEDIUMTEXT      NOT NULL,
  -- The revision this copy was started from. When it is no longer the newest
  -- one, the essay was saved somewhere else in the meantime, and the save that
  -- follows has to ask rather than overwrite.
  base_revision    INT UNSIGNED    NOT NULL,
  -- Goes up on every write. A window sends back the number it last saw, so two
  -- windows on one essay cannot take turns erasing each other. A new copy
  -- starts from the clock in milliseconds and not from 1: the number of a copy
  -- that was discarded must never fit the one that came after it.
  version          BIGINT UNSIGNED NOT NULL,
  created_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                   ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (content_item_id),
  CONSTRAINT fk_essay_draft_item
    FOREIGN KEY (content_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
