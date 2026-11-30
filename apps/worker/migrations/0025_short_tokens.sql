-- Short tokens. A creator token used to be a signed copy of its own row
-- (about 520 characters); the row was read on every request anyway, to check
-- revocation. New tokens are a short random string, and only its hash is
-- kept here, next to the email the signed token used to carry. Tokens minted
-- before this have no hash and are still verified by signature.
ALTER TABLE creator_tokens ADD COLUMN token_hash TEXT;
ALTER TABLE creator_tokens ADD COLUMN email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_tokens_hash
  ON creator_tokens(token_hash) WHERE token_hash IS NOT NULL;

-- "Hand to your agent" tokens: a viewer's delegated, artifact-scoped session
-- of at most a day. The short token is the key (hashed); the session it
-- stands for is kept as JSON and is never a credential on its own.
CREATE TABLE IF NOT EXISTS delegated_tokens (
  token_hash TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  session_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegated_tokens_artifact
  ON delegated_tokens(artifact_id);
CREATE INDEX IF NOT EXISTS idx_delegated_tokens_expires
  ON delegated_tokens(expires_at);
