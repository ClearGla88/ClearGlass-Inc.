-- Additive candidate schema; intentionally separate from legacy migrations.
-- Apply using a migration owner; grant runtime role only schema USAGE and table SELECT/INSERT/UPDATE.
CREATE SCHEMA cg_runtime;
-- Provision each application login with one immutable tenant/environment binding.
-- The runtime must not own or have write privileges on this table.
CREATE TABLE cg_runtime.role_bindings (
    db_role name PRIMARY KEY,
    tenant text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('staging', 'production'))
);
CREATE TABLE cg_runtime.records (
    tenant text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('staging', 'production')),
    kind text NOT NULL,
    record_id text NOT NULL,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant, environment, kind, record_id)
);
CREATE TABLE cg_runtime.jobs (
    tenant text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('staging', 'production')),
    job_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('briefing.compile', 'content.draft')),
    payload jsonb NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'leased', 'done', 'failed')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_token uuid,
    lease_until timestamptz,
    result jsonb,
    PRIMARY KEY (tenant, environment, job_id),
    CHECK ((state = 'leased') = (lease_token IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX jobs_claim ON cg_runtime.jobs (tenant, environment, state, created_at);
ALTER TABLE cg_runtime.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE cg_runtime.records FORCE ROW LEVEL SECURITY;
ALTER TABLE cg_runtime.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE cg_runtime.jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY records_boundary ON cg_runtime.records
    USING (tenant = current_setting('cg.tenant', true)
        AND environment = current_setting('cg.environment', true)
        AND EXISTS (
            SELECT 1 FROM cg_runtime.role_bindings AS binding
            WHERE binding.db_role = current_user
                AND binding.tenant = records.tenant
                AND binding.environment = records.environment
        ))
    WITH CHECK (tenant = current_setting('cg.tenant', true)
        AND environment = current_setting('cg.environment', true)
        AND EXISTS (
            SELECT 1 FROM cg_runtime.role_bindings AS binding
            WHERE binding.db_role = current_user
                AND binding.tenant = records.tenant
                AND binding.environment = records.environment
        ));
CREATE POLICY jobs_boundary ON cg_runtime.jobs
    USING (tenant = current_setting('cg.tenant', true)
        AND environment = current_setting('cg.environment', true)
        AND EXISTS (
            SELECT 1 FROM cg_runtime.role_bindings AS binding
            WHERE binding.db_role = current_user
                AND binding.tenant = jobs.tenant
                AND binding.environment = jobs.environment
        ))
    WITH CHECK (tenant = current_setting('cg.tenant', true)
        AND environment = current_setting('cg.environment', true)
        AND EXISTS (
            SELECT 1 FROM cg_runtime.role_bindings AS binding
            WHERE binding.db_role = current_user
                AND binding.tenant = jobs.tenant
                AND binding.environment = jobs.environment
        ));
