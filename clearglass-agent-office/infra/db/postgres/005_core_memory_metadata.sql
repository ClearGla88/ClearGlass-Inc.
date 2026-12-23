BEGIN;

ALTER TABLE memory_records ADD COLUMN memory_type text NOT NULL DEFAULT 'fact'
    CHECK (memory_type IN ('fact','lesson','decision','preference'));
ALTER TABLE memory_records ADD COLUMN confidence double precision
    CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1));

COMMIT;
