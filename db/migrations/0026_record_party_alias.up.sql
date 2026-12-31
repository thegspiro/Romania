-- 0026_record_party_alias (up)
--
-- Which organization a sender or recipient on a government record means.
--
-- `source_government_record.from_party` and `to_party` are typed as the
-- document prints them: "AMEMBASSY BUCHAREST", "Embassy Bucharest",
-- "SECSTATE WASHDC". The reporting view groups documents by who sent them to
-- whom, and three spellings of one embassy would be three channels. A row here
-- says that one spelling -- already folded to upper case with single spaces,
-- see `normaliseParty` in src/content/reporting.ts -- is that organization.
--
-- Working data, like `source_link`: no visibility column, because no public
-- page reads it, and the organization it names is filtered for the viewer on
-- every read. It is not a `relationship`: it says what a string on a document
-- refers to, not anything about history.
--
-- Nothing is written into `source_government_record`. The party stays exactly
-- as the document printed it, and deleting a row here only stops grouping.
--
-- Re-runnable: MySQL commits implicitly around DDL.

CREATE TABLE IF NOT EXISTS record_party_alias (
  -- Upper case, single spaces, trimmed. The primary key is what makes one
  -- spelling mean one organization.
  spelling              VARCHAR(255)    NOT NULL,
  organization_item_id  BIGINT UNSIGNED NOT NULL,
  created_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (spelling),
  KEY ix_record_party_alias_org (organization_item_id),
  -- Deleting the organization forgets which spellings meant it; the records
  -- keep their parties as printed.
  CONSTRAINT fk_record_party_alias_org
    FOREIGN KEY (organization_item_id) REFERENCES content_item (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
