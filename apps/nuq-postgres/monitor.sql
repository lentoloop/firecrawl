-- Apply after nuq.sql. Existing volumes can run this file independently.
CREATE TABLE IF NOT EXISTS nuq.monitors (
    id uuid PRIMARY KEY,
    team_id text NOT NULL,
    definition jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'paused')),
    next_run_at timestamptz,
    last_run_at timestamptz,
    current_check_id uuid,
    last_check_summary jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS monitors_team ON nuq.monitors (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS monitors_due ON nuq.monitors (next_run_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS nuq.monitor_checks (
    id uuid PRIMARY KEY,
    monitor_id uuid NOT NULL REFERENCES nuq.monitors ON DELETE CASCADE,
    trigger text NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
    status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'partial', 'failed', 'skipped_overlap')),
    scheduled_for timestamptz,
    lease_until timestamptz,
    lease_id uuid,
    started_at timestamptz,
    finished_at timestamptz,
    estimated_credits integer NOT NULL,
    summary jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS monitor_checks_history ON nuq.monitor_checks (monitor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS monitor_checks_ready ON nuq.monitor_checks (lease_until)
    WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS nuq.monitor_pages (
    id uuid PRIMARY KEY,
    check_id uuid NOT NULL REFERENCES nuq.monitor_checks ON DELETE CASCADE,
    target_id uuid NOT NULL,
    url text NOT NULL,
    result jsonb NOT NULL,
    markdown text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS monitor_pages_per_check ON nuq.monitor_pages (check_id, target_id, md5(url));
CREATE INDEX IF NOT EXISTS monitor_pages_snapshot ON nuq.monitor_pages (target_id, md5(url), created_at DESC);

-- A page and its pending notification are committed together. A null page_id
-- represents the check completion event. Cascading deletes cancel retries.
CREATE TABLE IF NOT EXISTS nuq.monitor_deliveries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    check_id uuid NOT NULL REFERENCES nuq.monitor_checks ON DELETE CASCADE,
    page_id uuid REFERENCES nuq.monitor_pages ON DELETE CASCADE,
    attempts integer NOT NULL DEFAULT 0,
    deliver_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS monitor_deliveries_due ON nuq.monitor_deliveries (deliver_at) WHERE deliver_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS monitor_deliveries_check ON nuq.monitor_deliveries (check_id);

-- Freeze subscriptions, destination, headers and metadata at enqueue, including
-- retries. SQL NULL marks an old row without a snapshot. JSON null means off.
ALTER TABLE nuq.monitor_checks ADD COLUMN IF NOT EXISTS webhook jsonb;
UPDATE nuq.monitor_checks c SET webhook = m.definition->'webhook'
FROM nuq.monitors m
WHERE c.monitor_id = m.id AND c.webhook IS NULL
  AND (c.status IN ('queued', 'running') OR EXISTS (
      SELECT 1 FROM nuq.monitor_deliveries d WHERE d.check_id = c.id
  ));

SELECT cron.schedule('nuq_monitor_retention', '17 * * * *', $$
  DELETE FROM nuq.monitor_checks c USING nuq.monitors m
  WHERE c.monitor_id = m.id AND c.finished_at < now() - make_interval(days => (m.definition->>'retentionDays')::int);
$$);

-- Why a failed check failed, for the API and the completion webhook.
ALTER TABLE nuq.monitor_checks ADD COLUMN IF NOT EXISTS error text;
