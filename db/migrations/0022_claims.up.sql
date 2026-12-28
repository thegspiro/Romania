-- 0022_claims (up)
--
-- The author's own claims, and which sources agree or disagree with each.
--
-- A claim is private working data, like `source_link` and `writing_mark_note`.
-- It is not a content item: there is no page it could be visible on, so there
-- is no visibility column to get wrong.
CREATE TABLE IF NOT EXISTS claim (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  -- What ties the claim to its places in the text: [[my-claim:code]].
  code        VARCHAR(16)     NOT NULL,
  wording     VARCHAR(1000)   NOT NULL,
  note        TEXT            NULL,
  created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                              ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_claim_code (code)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- One position per source and claim. A historian who does both "partly agrees",
-- and the note says how.
CREATE TABLE IF NOT EXISTS claim_source (
  claim_id        BIGINT UNSIGNED NOT NULL,
  source_item_id  BIGINT UNSIGNED NOT NULL,
  position        ENUM('agrees', 'partly', 'disagrees') NOT NULL,
  pages           VARCHAR(190)    NULL,
  note            TEXT            NULL,
  created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                  ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (claim_id, source_item_id),
  KEY ix_claim_source_source (source_item_id, position),
  CONSTRAINT fk_claim_source_claim
    FOREIGN KEY (claim_id) REFERENCES claim (id) ON DELETE CASCADE,
  -- RESTRICT: deleting a source must not quietly take the record of where it
  -- stands with it. The application says so before the database has to.
  CONSTRAINT fk_claim_source_source
    FOREIGN KEY (source_item_id) REFERENCES content_item (id) ON DELETE RESTRICT
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- Where each claim is made. A projection of the prose, rebuilt with `mention`
-- and `citation` by every save, and written by nothing else.
CREATE TABLE IF NOT EXISTS claim_place (
  content_item_id  BIGINT UNSIGNED NOT NULL,
  -- Order within the piece.
  position         INT UNSIGNED    NOT NULL,
  code             VARCHAR(16)     NOT NULL,
  -- The words just before it.
  context          VARCHAR(200)    NOT NULL,
  PRIMARY KEY (content_item_id, position),
  KEY ix_claim_place_code (code),
  CONSTRAINT fk_claim_place_item
    FOREIGN KEY (content_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
