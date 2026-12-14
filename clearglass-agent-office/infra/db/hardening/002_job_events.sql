-- Staging candidate only. Grant runtime SELECT and INSERT; never grant mutation.
CREATE TABLE cg_runtime.job_events (
    tenant text NOT NULL,
    environment text NOT NULL,
    job_id uuid NOT NULL,
    event text NOT NULL CHECK (event IN ('queued', 'approved', 'leased', 'done', 'failed', 'expired')),
    actor text NOT NULL CHECK (length(actor) > 0),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant, environment, job_id, event),
    FOREIGN KEY (tenant, environment, job_id)
        REFERENCES cg_runtime.jobs (tenant, environment, job_id)
);
ALTER TABLE cg_runtime.job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE cg_runtime.job_events FORCE ROW LEVEL SECURITY;
CREATE POLICY job_events_boundary ON cg_runtime.job_events
    USING (tenant = current_setting('cg.tenant', true)
        AND environment = current_setting('cg.environment', true)
        AND EXISTS (
            SELECT 1 FROM cg_runtime.role_bindings AS binding
            WHERE binding.db_role = current_user
                AND binding.tenant = job_events.tenant
                AND binding.environment = job_events.environment
        ))
    WITH CHECK (tenant = current_setting('cg.tenant', true)
        AND environment = current_setting('cg.environment', true)
        AND EXISTS (
            SELECT 1 FROM cg_runtime.role_bindings AS binding
            WHERE binding.db_role = current_user
                AND binding.tenant = job_events.tenant
                AND binding.environment = job_events.environment
        ));
