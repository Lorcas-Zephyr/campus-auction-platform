CREATE TABLE users (
  id uuid PRIMARY KEY,
  login varchar(80) NOT NULL UNIQUE,
  display_name varchar(80) NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('BUYER','SELLER','ADMIN')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  credit_score integer NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE TABLE file_assets (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id),
  business_type text NOT NULL CHECK (business_type IN ('STUDENT_ID','PRODUCT','DISPUTE')),
  business_id uuid NOT NULL, object_key text NOT NULL UNIQUE,
  mime_type text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE seller_verifications (
  id uuid PRIMARY KEY, seller_id uuid NOT NULL REFERENCES users(id),
  asset_id uuid REFERENCES file_assets(id),
  status text NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  reviewer_id uuid REFERENCES users(id), reason text,
  created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz,
  CHECK (reviewer_id IS DISTINCT FROM seller_id),
  CHECK (status <> 'REJECTED' OR length(trim(coalesce(reason,''))) > 0)
);
CREATE TABLE products (
  id uuid PRIMARY KEY, seller_id uuid NOT NULL REFERENCES users(id),
  title varchar(160) NOT NULL, description text NOT NULL DEFAULT '', category text NOT NULL,
  sale_mode text NOT NULL CHECK (sale_mode IN ('FIXED','AUCTION')),
  price_cents bigint NOT NULL CHECK (price_cents BETWEEN 1 AND 9000000000000),
  status text NOT NULL CHECK (status IN ('DRAFT','PENDING_REVIEW','ON_SALE','ENDED','REJECTED')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_status_idx ON products(status, seller_id, created_at);
CREATE TABLE product_reviews (
  id uuid PRIMARY KEY, product_id uuid NOT NULL REFERENCES products(id),
  reviewer_id uuid NOT NULL REFERENCES users(id), version integer NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED')), reason text,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(product_id, version),
  CHECK (decision <> 'REJECTED' OR length(trim(coalesce(reason,''))) > 0)
);
CREATE TABLE auctions (
  id uuid PRIMARY KEY, product_id uuid NOT NULL UNIQUE REFERENCES products(id),
  starting_cents bigint NOT NULL CHECK (starting_cents > 0),
  increment_cents bigint NOT NULL CHECK (increment_cents > 0),
  current_bid_cents bigint NOT NULL CHECK (current_bid_cents >= starting_cents),
  ends_at timestamptz NOT NULL, version integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('ACTIVE','ENDED','SETTLED')),
  leader_id uuid REFERENCES users(id)
);
CREATE TABLE bids (
  id uuid PRIMARY KEY, auction_id uuid NOT NULL REFERENCES auctions(id),
  bidder_id uuid NOT NULL REFERENCES users(id), amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL CHECK (status IN ('LEADING_LOCKED','OUTBID_RELEASED','WINNER_ESCROWED','CLOSED_RELEASED')),
  idempotency_key text NOT NULL, decision_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(bidder_id, idempotency_key)
);
CREATE TABLE trade_orders (
  id uuid PRIMARY KEY, product_id uuid NOT NULL REFERENCES products(id),
  buyer_id uuid NOT NULL REFERENCES users(id), seller_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('FIXED','AUCTION')),
  status text NOT NULL CHECK (status IN ('WAITING_PAYMENT','PAID_ESCROW','SHIPPED','COMPLETED','EXPIRED_REFUNDED','CANCELLED_REFUNDED','DISPUTED','RESOLVED')),
  payment_mode text NOT NULL CHECK (payment_mode IN ('ESCROW_CONFIRM','IMMEDIATE_PAYMENT')),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9000000000000),
  expires_at timestamptz, paid_at timestamptz, shipped_at timestamptz, completed_at timestamptz,
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL,
  CHECK (buyer_id <> seller_id),
  CHECK ((status <> 'WAITING_PAYMENT') OR expires_at IS NOT NULL)
);
CREATE UNIQUE INDEX one_active_order_per_product ON trade_orders(product_id)
  WHERE status IN ('WAITING_PAYMENT','PAID_ESCROW','SHIPPED','DISPUTED','COMPLETED','RESOLVED');
CREATE INDEX orders_expiry_idx ON trade_orders(expires_at) WHERE status = 'WAITING_PAYMENT';
CREATE INDEX orders_buyer_idx ON trade_orders(buyer_id, created_at);
CREATE INDEX orders_seller_idx ON trade_orders(seller_id, created_at);
CREATE TABLE wallet_accounts (
  id uuid PRIMARY KEY, owner_type text NOT NULL CHECK (owner_type IN ('USER','ORDER','SYSTEM')),
  owner_id text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('AVAILABLE','FROZEN','PLATFORM_ESCROW','SYSTEM_ISSUANCE','WITHDRAWAL_NET','PLATFORM_FEE')),
  opening_cents bigint NOT NULL DEFAULT 0 CHECK (opening_cents BETWEEN 0 AND 9000000000000),
  balance_cents bigint NOT NULL DEFAULT 0 CHECK (balance_cents BETWEEN 0 AND 9000000000000),
  UNIQUE(owner_type, owner_id, account_type),
  CHECK (opening_cents = 0 OR (owner_type = 'SYSTEM' AND account_type = 'SYSTEM_ISSUANCE')),
  CHECK ((owner_type='USER' AND account_type IN ('AVAILABLE','FROZEN')) OR
         (owner_type='ORDER' AND account_type='PLATFORM_ESCROW') OR
         (owner_type='SYSTEM' AND account_type IN ('SYSTEM_ISSUANCE','WITHDRAWAL_NET','PLATFORM_FEE')))
);
CREATE TABLE ledger_entries (
  id uuid PRIMARY KEY, event_id text NOT NULL UNIQUE,
  debit_account_id uuid NOT NULL REFERENCES wallet_accounts(id),
  credit_account_id uuid NOT NULL REFERENCES wallet_accounts(id),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9000000000000),
  business_type text NOT NULL, business_id text NOT NULL,
  created_at timestamptz NOT NULL,
  CHECK (debit_account_id <> credit_account_id)
);
CREATE INDEX ledger_business_idx ON ledger_entries(business_type, business_id);
CREATE INDEX ledger_debit_idx ON ledger_entries(debit_account_id);
CREATE INDEX ledger_credit_idx ON ledger_entries(credit_account_id);
CREATE FUNCTION protect_accounts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.balance_cents <> NEW.opening_cents THEN RAISE EXCEPTION 'opening balance mismatch'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'accounts cannot be deleted'; END IF;
  IF (NEW.id, NEW.owner_type, NEW.owner_id, NEW.account_type, NEW.opening_cents)
      IS DISTINCT FROM (OLD.id, OLD.owner_type, OLD.owner_id, OLD.account_type, OLD.opening_cents) THEN
    RAISE EXCEPTION 'account identity and opening balance are immutable';
  END IF;
  IF NEW.balance_cents <> OLD.balance_cents AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'balance may only change through ledger';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_accounts_trigger BEFORE INSERT OR UPDATE OR DELETE ON wallet_accounts
  FOR EACH ROW EXECUTE FUNCTION protect_accounts();
CREATE FUNCTION immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit record is immutable'; END $$;
CREATE TRIGGER immutable_ledger BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE FUNCTION post_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE available bigint;
BEGIN
  PERFORM id FROM wallet_accounts WHERE id IN (NEW.debit_account_id, NEW.credit_account_id) ORDER BY id FOR UPDATE;
  SELECT balance_cents INTO STRICT available FROM wallet_accounts WHERE id=NEW.debit_account_id;
  IF available < NEW.amount_cents THEN RAISE EXCEPTION 'insufficient funds' USING ERRCODE='P0002'; END IF;
  UPDATE wallet_accounts SET balance_cents=balance_cents-NEW.amount_cents WHERE id=NEW.debit_account_id;
  UPDATE wallet_accounts SET balance_cents=balance_cents+NEW.amount_cents WHERE id=NEW.credit_account_id;
  RETURN NEW;
END $$;
CREATE TRIGGER post_ledger BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION post_ledger_entry();
CREATE TABLE fund_holds (
  id text PRIMARY KEY, auction_id uuid NOT NULL REFERENCES auctions(id),
  user_id uuid NOT NULL REFERENCES users(id), amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL CHECK (status IN ('ACTIVE','RELEASED','ESCROWED')),
  order_id uuid REFERENCES trade_orders(id), created_at timestamptz NOT NULL
);
CREATE INDEX fund_holds_owner_idx ON fund_holds(user_id, status);
CREATE TABLE credit_events (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), event_key text NOT NULL UNIQUE,
  delta integer NOT NULL CHECK (delta IN (-20,1)), reason text NOT NULL,
  business_id text NOT NULL, created_at timestamptz NOT NULL
);
CREATE TRIGGER immutable_credit BEFORE UPDATE OR DELETE ON credit_events
  FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE idempotency_records (
  scope text NOT NULL, key varchar(128) NOT NULL, request_hash text NOT NULL,
  result_json jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(scope,key)
);
CREATE TABLE audit_logs (
  id uuid PRIMARY KEY, actor_id uuid REFERENCES users(id), action text NOT NULL,
  resource_id text, request_id text NOT NULL, detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE business_clock (
  id integer PRIMARY KEY CHECK (id=1), offset_ms bigint NOT NULL DEFAULT 0, version integer NOT NULL DEFAULT 0
);
INSERT INTO business_clock(id) VALUES(1);
CREATE TABLE job_runs (
  id uuid PRIMARY KEY, job_type text NOT NULL, trigger_id text NOT NULL,
  started_at timestamptz NOT NULL, finished_at timestamptz, result_summary jsonb
);
CREATE TABLE withdrawals (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id),
  gross_cents bigint NOT NULL CHECK(gross_cents > 0), fee_cents bigint NOT NULL CHECK(fee_cents >= 0),
  net_cents bigint NOT NULL CHECK(net_cents >= 0), status text NOT NULL CHECK(status IN ('COMPLETED','PENDING')),
  created_at timestamptz NOT NULL, CHECK(gross_cents=fee_cents+net_cents)
);
CREATE TABLE disputes (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES trade_orders(id),
  opened_by uuid NOT NULL REFERENCES users(id), status text NOT NULL CHECK(status IN ('OPEN','RESOLVED')),
  buyer_note text, seller_note text, decision text CHECK(decision IN ('REFUND_BUYER','PARTIAL_REFUND','PAY_SELLER')),
  refund_cents bigint CHECK(refund_cents >= 0), reason text, reviewer_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL, resolved_at timestamptz
);
CREATE UNIQUE INDEX one_open_dispute ON disputes(order_id) WHERE status='OPEN';
CREATE TABLE prohibited_terms (id uuid PRIMARY KEY, term text NOT NULL UNIQUE, enabled boolean NOT NULL DEFAULT true);
CREATE TABLE interception_logs (
  id uuid PRIMARY KEY, submission_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
  product_id uuid NOT NULL REFERENCES products(id), submitted_text_hash text NOT NULL,
  matched_term text NOT NULL, created_at timestamptz NOT NULL
);
