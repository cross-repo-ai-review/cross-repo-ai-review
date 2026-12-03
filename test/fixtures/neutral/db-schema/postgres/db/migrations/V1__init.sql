CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       text NOT NULL UNIQUE,
  full_name   varchar(200),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing.invoices (
  id        bigserial,
  user_id   uuid NOT NULL REFERENCES users (id),
  total     numeric(12, 2) NOT NULL,
  PRIMARY KEY (id)
);

CREATE TEMP TABLE scratch (x int);
CREATE INDEX users_email_idx ON users (email);
CREATE FUNCTION touch() RETURNS trigger AS $$ BEGIN NEW.created_at := now(); RETURN NEW; END; $$ LANGUAGE plpgsql;
