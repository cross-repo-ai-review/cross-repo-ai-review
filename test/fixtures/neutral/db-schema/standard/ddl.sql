/* plain SQL: no dialect markers */
CREATE TABLE "Accounts" (
  id INTEGER NOT NULL,
  "DisplayName" VARCHAR(80),
  CONSTRAINT accounts_pk PRIMARY KEY (id)
);
