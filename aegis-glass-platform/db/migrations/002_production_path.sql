-- Aegis Glass schema, version 2: production sign-in, shared rate limits,
-- session idle timeout, expiring previews, observe-only rollout, and
-- human-reviewed cases. Applied by src/lib/store.ts inside a transaction.
-- Every change is additive or widens a CHECK; no data is rewritten except
-- the backfills of new NOT NULL columns.

-- ---------------------------------------------------------------- identity

-- (issuer, subject) is the only link to an account at the identity provider.
-- Names and email addresses are never copied into this database.
CREATE TABLE identities (
  issuer         text NOT NULL CHECK (issuer ~ '^https?://\S+$' AND length(issuer) <= 500),
  subject        text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id        uuid NOT NULL UNIQUE REFERENCES users (user_id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject)
);

-- Pending sign-ins. Single use (consumed_at), ten-minute lifetime, and bound
-- to the browser that started them by a cookie carrying the sealed login id.
CREATE TABLE oidc_logins (
  login_id          uuid PRIMARY KEY,
  state             text NOT NULL CHECK (length(state) BETWEEN 43 AND 128),
  nonce             text NOT NULL CHECK (length(nonce) BETWEEN 43 AND 128),
  code_verifier     text NOT NULL CHECK (length(code_verifier) BETWEEN 43 AND 128),
  requested_auth    text CHECK (requested_auth IN ('mfa', 'phishing_resistant')),
  replaces_session  uuid REFERENCES sessions (session_id),
  created_at        timestamptz NOT NULL,
  expires_at        timestamptz NOT NULL,
  consumed_at       timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX oidc_logins_expiry_idx ON oidc_logins (expires_at);

ALTER TABLE sessions ADD COLUMN auth_method text NOT NULL DEFAULT 'dev' CHECK (auth_method IN ('dev', 'oidc'));

-- Idle timeout: time of the last action a person took on this session.
-- Background status polls do not update it.
ALTER TABLE sessions ADD COLUMN last_seen_at timestamptz;
UPDATE sessions SET last_seen_at = created_at;
ALTER TABLE sessions ALTER COLUMN last_seen_at SET NOT NULL;

-- ----------------------------------------------------------- rate limits

-- Fixed-window counters shared by every application instance. A bucket is a
-- limiter name plus a keyed hash, so no raw session id or address is stored.
CREATE TABLE rate_limits (
  bucket        text NOT NULL CHECK (bucket ~ '^[a-z-]{2,20}:[A-Za-z0-9_-]{32}$'),
  window_start  timestamptz NOT NULL,
  hits          integer NOT NULL CHECK (hits > 0),
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX rate_limits_window_idx ON rate_limits (window_start);

-- ----------------------------------------------------------------- views

-- Expiring previews: a served preview may stay on screen until this moment.
ALTER TABLE views ADD COLUMN display_expires_at timestamptz;
UPDATE views SET display_expires_at = capability_expires_at;
ALTER TABLE views ALTER COLUMN display_expires_at SET NOT NULL;
ALTER TABLE views ADD CONSTRAINT views_display_after_capability CHECK (display_expires_at >= capability_expires_at);

-- Observe-only rollout can issue a view while a session scores CRITICAL. The
-- row records the real state and whether risk responses were enforced.
ALTER TABLE views DROP CONSTRAINT views_risk_state_check;
ALTER TABLE views ADD CONSTRAINT views_risk_state_check CHECK (risk_state IN ('LOW', 'GUARDED', 'HIGH', 'CRITICAL'));
ALTER TABLE views ADD COLUMN risk_enforced boolean NOT NULL DEFAULT true;

-- ------------------------------------------------------------------ cases

-- Human review: a case is claimed, then closed with no action, or proposed for
-- confirmation and co-signed by a second person. Nothing moves a case
-- automatically.
ALTER TABLE incidents DROP CONSTRAINT incidents_status_check;
ALTER TABLE incidents ADD CONSTRAINT incidents_status_check
  CHECK (status IN ('needs_human_review', 'investigating', 'confirmation_requested', 'closed_no_action', 'closed_confirmed'));
ALTER TABLE incidents ADD COLUMN assignee_user_id uuid REFERENCES users (user_id);
ALTER TABLE incidents ADD COLUMN proposed_by uuid REFERENCES users (user_id);
ALTER TABLE incidents ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
-- Optimistic lock: a transition applies only to the version it was decided on,
-- so two people acting on the same case at once cannot both succeed.
ALTER TABLE incidents ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);
CREATE INDEX incidents_tenant_status_idx ON incidents (tenant_id, status);

-- The note behind each human decision. The decision's audit event carries the
-- note's SHA-256, so the record stays verifiable even if a note is later
-- redacted under a reviewed procedure.
CREATE TABLE incident_notes (
  note_id      uuid PRIMARY KEY,
  incident_id  uuid NOT NULL REFERENCES incidents (incident_id),
  author_id    uuid NOT NULL REFERENCES users (user_id),
  action       text NOT NULL CHECK (action ~ '^[a-z_]{3,40}$'),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  body_sha256  char(64) NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incident_notes_incident_idx ON incident_notes (incident_id, created_at);
CREATE TRIGGER incident_notes_append_only BEFORE UPDATE OR DELETE ON incident_notes
  FOR EACH ROW EXECUTE FUNCTION aegis_forbid_mutation();
CREATE TRIGGER incident_notes_no_truncate BEFORE TRUNCATE ON incident_notes
  FOR EACH STATEMENT EXECUTE FUNCTION aegis_forbid_mutation();

-- Case evidence: audit events by the case, session, or view they concern.
CREATE INDEX audit_events_incident_idx ON audit_events ((subject->>'incidentId')) WHERE subject ? 'incidentId';
CREATE INDEX audit_events_session_idx ON audit_events ((subject->>'sessionId')) WHERE subject ? 'sessionId';
CREATE INDEX audit_events_view_idx ON audit_events ((subject->>'viewId')) WHERE subject ? 'viewId';
