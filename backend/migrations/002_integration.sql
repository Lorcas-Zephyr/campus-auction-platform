ALTER TABLE products ADD COLUMN review_reason text;
ALTER TABLE products ADD COLUMN auction_increment_cents bigint CHECK(auction_increment_cents>0);
ALTER TABLE products ADD COLUMN auction_ends_at timestamptz;
CREATE TABLE product_versions (
  product_id uuid NOT NULL REFERENCES products(id), version integer NOT NULL,
  snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(product_id,version)
);
CREATE TRIGGER immutable_product_versions BEFORE UPDATE OR DELETE ON product_versions FOR EACH ROW EXECUTE FUNCTION immutable_record();
ALTER TABLE file_assets ADD COLUMN status text NOT NULL DEFAULT 'READY' CHECK(status IN ('PENDING','READY'));
ALTER TABLE file_assets ADD COLUMN staging_key text;
ALTER TABLE file_assets ADD COLUMN storage text NOT NULL DEFAULT 'LEGACY' CHECK(storage IN ('LEGACY','LOCAL_TEST','OBS'));
ALTER TABLE file_assets ADD COLUMN etag text;
CREATE TABLE product_assets (
  product_id uuid NOT NULL REFERENCES products(id), asset_id uuid NOT NULL UNIQUE REFERENCES file_assets(id),
  PRIMARY KEY(product_id,asset_id)
);
CREATE TABLE ratings (
 id uuid PRIMARY KEY, order_id uuid NOT NULL UNIQUE REFERENCES trade_orders(id), buyer_id uuid NOT NULL REFERENCES users(id),
 positive boolean NOT NULL, note text NOT NULL, created_at timestamptz NOT NULL
);
CREATE TRIGGER immutable_ratings BEFORE UPDATE OR DELETE ON ratings FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE dispute_statements (
 id uuid PRIMARY KEY, dispute_id uuid NOT NULL REFERENCES disputes(id), author_id uuid NOT NULL REFERENCES users(id),
 note text NOT NULL, created_at timestamptz NOT NULL
);
CREATE TRIGGER immutable_statements BEFORE UPDATE OR DELETE ON dispute_statements FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE cloud_decisions (
 id uuid PRIMARY KEY, auction_id uuid NOT NULL REFERENCES auctions(id), bidder_id uuid NOT NULL REFERENCES users(id),
 source text NOT NULL, input jsonb NOT NULL, output jsonb NOT NULL, created_at timestamptz NOT NULL
);
CREATE TRIGGER immutable_cloud_decisions BEFORE UPDATE OR DELETE ON cloud_decisions FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE INDEX interception_filter ON interception_logs(created_at,id);
