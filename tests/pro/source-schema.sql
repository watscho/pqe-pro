CREATE SCHEMA catalog;
CREATE SCHEMA work_items;
CREATE TABLE catalog.memberships(tenant_id text NOT NULL, principal_id text NOT NULL, scope_version text NOT NULL, PRIMARY KEY(tenant_id,principal_id));
CREATE TABLE catalog.products(tenant_id text NOT NULL, id uuid NOT NULL, name text NOT NULL CHECK(octet_length(name)<=256), price_minor bigint NOT NULL CHECK(price_minor>=0), currency text NOT NULL CHECK(currency='GEL'), created_us bigint NOT NULL, image_url text CONSTRAINT product_image_bytes CHECK(octet_length(image_url)<=512), PRIMARY KEY(tenant_id,id));
CREATE INDEX catalog_products_newest ON catalog.products(tenant_id,created_us DESC,id DESC);
CREATE INDEX catalog_products_price ON catalog.products(tenant_id,price_minor,id);
CREATE TABLE catalog.reviews(tenant_id text NOT NULL,id uuid NOT NULL,rating numeric(3,2),review_count integer NOT NULL CHECK(review_count>=0),PRIMARY KEY(tenant_id,id),CHECK((review_count=0 AND rating IS NULL) OR (review_count>0 AND rating BETWEEN 0 AND 5)));
CREATE TABLE catalog.delivery_contexts(tenant_id text NOT NULL,principal_id text NOT NULL,context_id text NOT NULL,context_version text NOT NULL,destination_token text NOT NULL,PRIMARY KEY(tenant_id,principal_id,context_id));
CREATE TABLE work_items.memberships(tenant_id text NOT NULL,principal_id text NOT NULL,scope_version text NOT NULL,board_id text NOT NULL,PRIMARY KEY(tenant_id,principal_id,board_id));
CREATE TABLE work_items.items(tenant_id text NOT NULL,id text NOT NULL CHECK(id ~ '^WK-[0-9]{6}$'),board_id text NOT NULL,title text NOT NULL CHECK(octet_length(title)<=256),priority integer NOT NULL CHECK(priority BETWEEN 1 AND 4),created_us bigint NOT NULL,PRIMARY KEY(tenant_id,id));
CREATE INDEX work_items_page ON work_items.items(tenant_id,board_id,created_us DESC,id DESC);
CREATE TABLE work_items.enrichment(tenant_id text NOT NULL,id text NOT NULL,activity integer NOT NULL,owner_name text NOT NULL,labels text[] NOT NULL,audit_revision integer NOT NULL,PRIMARY KEY(tenant_id,id));
DO $$ DECLARE target text; BEGIN
FOREACH target IN ARRAY ARRAY['catalog.memberships','catalog.products','catalog.reviews','catalog.delivery_contexts','work_items.memberships','work_items.items','work_items.enrichment'] LOOP
EXECUTE format($ddl$ALTER TABLE %s ADD CONSTRAINT tenant_id_nonempty CHECK (tenant_id <> '')$ddl$,target);
EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',target);
EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY',target);
-- After a transaction-local setting resets, a reused session can return an empty string.
EXECUTE format($ddl$CREATE POLICY tenant_scope ON %s TO pqe_pro_reader
  USING (tenant_id = NULLIF(current_setting('pqe.tenant_id', true), ''))$ddl$,target);
END LOOP;
END $$;
GRANT USAGE ON SCHEMA catalog,work_items TO pqe_pro_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA catalog,work_items TO pqe_pro_reader;
INSERT INTO catalog.memberships SELECT 'tenant-'||t,'principal-'||t,'v1' FROM generate_series(1,4)t;
INSERT INTO work_items.memberships SELECT 'tenant-'||t,'principal-'||t,'v1','board-'||t FROM generate_series(1,4)t;
-- The original principal can read both boards. The second principal shares only the review board.
INSERT INTO work_items.memberships
SELECT 'tenant-'||t,prefix||t,'v1','board-'||t||'-review'
FROM generate_series(1,4)t CROSS JOIN (VALUES ('principal-'), ('reviewer-')) AS members(prefix);
INSERT INTO catalog.delivery_contexts SELECT 'tenant-'||t,'principal-'||t,'destination-'||t,'v1','private-destination-'||t FROM generate_series(1,4)t;
INSERT INTO catalog.products SELECT 'tenant-'||t,('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'Product '||n,(n%500)*100,'GEL',1760000000000000::bigint+n/3,
       CASE WHEN n IN (500,25000) THEN 'https://images.pqe.example/'||t||'/'||n||'.webp' END
FROM generate_series(1,4)t CROSS JOIN generate_series(1,25000)n;
INSERT INTO catalog.reviews SELECT tenant_id,id,CASE WHEN price_minor%700=0 THEN NULL ELSE 4.25 END,CASE WHEN price_minor%700=0 THEN 0 ELSE 12 END FROM catalog.products;
-- Give the review board a full default page plus one item, keeping 25,000 items per tenant.
INSERT INTO work_items.items
SELECT 'tenant-'||t,'WK-'||lpad(n::text,6,'0'),
       CASE WHEN n BETWEEN 101 AND 119 THEN 'board-'||t||'-review' ELSE 'board-'||t END,
       'Work item '||n,1+n%4,1760000000000000::bigint+n/3
FROM generate_series(1,4)t CROSS JOIN generate_series(1,25000)n;
INSERT INTO work_items.enrichment SELECT tenant_id,id,4,'Owner '||id,ARRAY['engineering','review'],3 FROM work_items.items;
ANALYZE catalog.products;
ANALYZE work_items.items;
