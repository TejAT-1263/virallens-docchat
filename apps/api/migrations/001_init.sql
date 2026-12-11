-- Core schema. Every table holding user content carries user_id and is protected
-- by row-level security (see bottom of file). The application queries user
-- content only after `SET LOCAL ROLE docchat_app` + setting app.user_id, so a
-- missing WHERE clause in application code still cannot leak another user's rows.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Opaque bearer tokens; only the SHA-256 of the token is stored.
CREATE TABLE sessions (
  token_hash  text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

-- A logical document ("Employee Handbook"). Its content lives in versions.
CREATE TABLE documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title              text NOT NULL,
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_user_idx ON documents(user_id);

CREATE TABLE document_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version      int  NOT NULL,
  filename     text NOT NULL,
  mime_type    text NOT NULL,
  size_bytes   int  NOT NULL,
  sha256       text NOT NULL,
  -- queued -> processing -> ready | failed ; ready -> superseded when a newer version becomes current
  status       text NOT NULL CHECK (status IN ('queued','processing','ready','failed','superseded')),
  error        text,
  page_count   int,
  chunk_count  int,
  summary      text,
  warnings     jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (document_id, version)
);
CREATE INDEX document_versions_user_idx ON document_versions(user_id);
CREATE INDEX document_versions_status_idx ON document_versions(status) WHERE status IN ('queued','processing');

ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES document_versions(id) ON DELETE SET NULL;

-- Raw upload bytes exist only between upload and the end of processing.
CREATE TABLE upload_blobs (
  version_id uuid PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data       bytea NOT NULL
);

CREATE TABLE chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id      uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  chunk_index     int  NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('text','table')),
  page_start      int,
  page_end        int,
  heading         text,
  content         text NOT NULL,
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading,'') || ' ' || content)) STORED,
  -- Untyped vector so the embedding provider is swappable; rows are always
  -- filtered by embedding_model before distance is computed.
  embedding       vector NOT NULL,
  embedding_model text NOT NULL
);
CREATE INDEX chunks_user_idx ON chunks(user_id);
CREATE INDEX chunks_version_idx ON chunks(version_id);
CREATE INDEX chunks_tsv_idx ON chunks USING gin(tsv);

CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT 'New chat',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations(user_id, updated_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user','assistant')),
  content         text NOT NULL,
  -- ok | not_found | unverified | redacted | error
  status          text NOT NULL DEFAULT 'ok',
  citations       jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings        jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at);

-- Which documents an assistant answer drew on, so deleting a document can
-- redact every answer derived from it.
CREATE TABLE message_documents (
  message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, document_id)
);
CREATE INDEX message_documents_doc_idx ON message_documents(document_id);

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'docchat_app') THEN
    CREATE ROLE docchat_app NOLOGIN;
  END IF;
END $$;

-- Allow the connecting (owner) role to SET ROLE docchat_app.
GRANT docchat_app TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO docchat_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents','document_versions','upload_blobs','chunks','conversations','messages','message_documents']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO docchat_app', t);
    EXECUTE format($p$CREATE POLICY %I ON %I TO docchat_app
                     USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
                     WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid)$p$,
                   t || '_owner', t);
  END LOOP;
END $$;
-- users / sessions are deliberately NOT granted to docchat_app: auth runs on the owner connection.
