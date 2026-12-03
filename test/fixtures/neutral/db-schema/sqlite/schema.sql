PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL,
  pinned INTEGER DEFAULT 0
);
INSERT INTO notes (body) VALUES ('seed;with;semicolons');
