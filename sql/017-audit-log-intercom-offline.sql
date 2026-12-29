ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_event_type_check;

ALTER TABLE audit_logs
ADD CONSTRAINT audit_logs_event_type_check CHECK (event_type IN (
    'call-initiated', 'call-accepted', 'call-rejected', 'call-ended',
    'call-unanswered', 'accept-timeout', 'door-open', 'access-code-success',
    'access-code-failure', 'watch-camera-started', 'late-join-ring',
    'late-join-call-taken', 'ring-skipped-sleep-mode', 'delivery-degraded',
    'intercom-offline', 'intercom-online'
));

-- Offline/online events are written for every active intercom, so they must not
-- block deleting an intercom. The description keeps the building/intercom label.
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_intercom_id_fkey;
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_intercom_id_fkey
  FOREIGN KEY (intercom_id) REFERENCES intercoms(id) ON DELETE SET NULL;
