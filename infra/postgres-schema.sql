-- Applied only by the guarded bootstrap to this project's isolated local database.
CREATE SCHEMA IF NOT EXISTS pqe AUTHORIZATION pqe_schema_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SET ROLE pqe_schema_owner;

CREATE TABLE IF NOT EXISTS pqe.ownership (
  singleton boolean PRIMARY KEY CHECK (singleton),
  cluster_id uuid NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version = 1)
);

CREATE TABLE IF NOT EXISTS pqe.catalog_product_cards (
  tenant_id uuid NOT NULL,
  price_list_id text NOT NULL CHECK (octet_length(price_list_id) BETWEEN 1 AND 64),
  id uuid NOT NULL,
  category_id text NOT NULL CHECK (octet_length(category_id) BETWEEN 1 AND 128),
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 256),
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  image_url text CHECK (image_url IS NULL OR octet_length(image_url) <= 512),
  created_at timestamptz NOT NULL,
  published boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, price_list_id, id)
);
CREATE INDEX IF NOT EXISTS catalog_cards_newest_idx
  ON pqe.catalog_product_cards (tenant_id, price_list_id, category_id, currency, created_at DESC, id DESC)
  WHERE published = true;

CREATE TABLE IF NOT EXISTS pqe.delivery_contexts (
  tenant_id uuid NOT NULL,
  principal_id text NOT NULL CHECK (octet_length(principal_id) BETWEEN 1 AND 64),
  price_list_id text NOT NULL CHECK (octet_length(price_list_id) BETWEEN 1 AND 64),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  context_id text NOT NULL CHECK (octet_length(context_id) BETWEEN 1 AND 128),
  context_version text NOT NULL CHECK (octet_length(context_version) BETWEEN 1 AND 64),
  destination_token text NOT NULL CHECK (octet_length(destination_token) BETWEEN 1 AND 512),
  PRIMARY KEY (tenant_id, principal_id, price_list_id, context_id)
);

ALTER TABLE pqe.catalog_product_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE pqe.catalog_product_cards FORCE ROW LEVEL SECURITY;
ALTER TABLE pqe.delivery_contexts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pqe.delivery_contexts FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'pqe' AND tablename = 'catalog_product_cards' AND policyname = 'scoped_cards') THEN
    CREATE POLICY scoped_cards ON pqe.catalog_product_cards FOR SELECT TO pqe_reader USING (
      tenant_id = nullif(current_setting('pqe.tenant_id', true), '')::uuid
      AND price_list_id = current_setting('pqe.price_list_id', true)
      AND currency = current_setting('pqe.currency', true)
      AND published = true
    );
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'pqe' AND tablename = 'delivery_contexts' AND policyname = 'scoped_contexts') THEN
    CREATE POLICY scoped_contexts ON pqe.delivery_contexts FOR SELECT TO pqe_reader USING (
      tenant_id = nullif(current_setting('pqe.tenant_id', true), '')::uuid
      AND principal_id = current_setting('pqe.principal_id', true)
      AND price_list_id = current_setting('pqe.price_list_id', true)
      AND currency = current_setting('pqe.currency', true)
    );
  END IF;
END $$;

RESET ROLE;
GRANT USAGE ON SCHEMA pqe TO pqe_reader;
GRANT SELECT ON pqe.ownership, pqe.catalog_product_cards, pqe.delivery_contexts TO pqe_reader;
