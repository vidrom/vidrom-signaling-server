// Detects provisioned intercoms that stay disconnected and raises alerts.
//
// Sweep-based: compares active intercoms in the DB with the live WebSocket
// registry, so it also covers intercoms that never reconnect after a server
// restart. Alerts once per outage (audit log + optional webhook) and once on
// recovery. Also reconciles the intercoms.status column, which otherwise stays
// stale across server restarts.

const DEFAULT_THRESHOLD_MS = 5 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

function parseThresholdMs(minutes) {
  const value = Number(minutes);
  return Number.isFinite(value) && value > 0 ? value * 60_000 : DEFAULT_THRESHOLD_MS;
}

function formatDuration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function createOfflineMonitor({
  query,
  intercoms,
  thresholdMs = DEFAULT_THRESHOLD_MS,
  webhookUrl = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  logger = console,
}) {
  // deviceId → { missingSince, alerted }
  const outages = new Map();
  let timer = null;
  let sweeping = false;

  async function notifyWebhook(text) {
    if (!webhookUrl || typeof fetchImpl !== 'function') return;
    try {
      const res = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) logger.error(`[OFFLINE] Webhook responded ${res.status}`);
      await res.body?.cancel?.();
    } catch (err) {
      logger.error('[OFFLINE] Webhook failed:', err.message);
    }
  }

  async function raise(row, eventType, description) {
    logger.warn(`[OFFLINE] ${description}`);
    await query(
      'INSERT INTO audit_logs (event_type, building_id, intercom_id, description) VALUES ($1, $2, $3, $4)',
      [eventType, row.building_id, row.id, description]
    ).catch((err) => logger.error(`[OFFLINE] ${eventType} audit_log:`, err.message));
    // Not awaited: a slow webhook must not stall the sweep for other intercoms.
    notifyWebhook(description);
  }

  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      const { rows } = await query(
        `SELECT i.id, i.name, i.status, i.building_id, b.name AS building_name
         FROM intercoms i
         JOIN buildings b ON b.id = i.building_id
         WHERE i.provisioning_status = 'active'`
      );
      const seen = new Set();
      const currentTime = now();

      for (const row of rows) {
        seen.add(row.id);
        const label = `${row.building_name} / ${row.name}`;
        const entry = intercoms.get(row.id);
        const connected = Boolean(entry && entry.ws && entry.ws.readyState === 1);
        const outage = outages.get(row.id);

        if (connected) {
          if (outage) {
            outages.delete(row.id);
            if (outage.alerted) {
              await raise(row, 'intercom-online',
                `Intercom ${label} is back online after ${formatDuration(currentTime - outage.missingSince)}`);
            }
          }
          if (row.status !== 'connected') {
            await query("UPDATE intercoms SET status = 'connected' WHERE id = $1", [row.id])
              .catch((err) => logger.error('[OFFLINE] status reconcile:', err.message));
          }
          continue;
        }

        if (row.status !== 'disconnected') {
          await query("UPDATE intercoms SET status = 'disconnected' WHERE id = $1", [row.id])
            .catch((err) => logger.error('[OFFLINE] status reconcile:', err.message));
        }
        if (!outage) {
          outages.set(row.id, { missingSince: currentTime, alerted: false });
          continue;
        }
        if (!outage.alerted && currentTime - outage.missingSince >= thresholdMs) {
          outage.alerted = true;
          await raise(row, 'intercom-offline',
            `Intercom ${label} has been offline for ${formatDuration(currentTime - outage.missingSince)}`);
        }
      }

      // Revoked or deleted intercoms are no longer monitored.
      for (const deviceId of outages.keys()) {
        if (!seen.has(deviceId)) outages.delete(deviceId);
      }
    } catch (err) {
      logger.error('[OFFLINE] Sweep failed:', err.message);
    } finally {
      sweeping = false;
    }
  }

  function start(intervalMs = DEFAULT_SWEEP_INTERVAL_MS) {
    if (timer) return;
    timer = setInterval(sweep, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { sweep, start, stop, outages };
}

module.exports = { createOfflineMonitor, parseThresholdMs, formatDuration };
