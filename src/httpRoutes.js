// HTTP route handler — EC2-resident endpoints only
// Portal APIs (/api/admin/*, /api/management/*) have moved to Lambda (see ../lambda/)
// Portal HTML (admin.html, management.html) served from S3+CloudFront (see ../portals/)
const {
  generateDeviceToken,
  verifyToken,
  authenticateAdminRequest,
  authenticateResidentRequest,
  residentHasApartmentAccess,
} = require('./auth');
const { clients, fcmTokens, voipTokens, activeCall, activeCalls, intercoms, getIntercom, getHomeClients, clearPendingRing, sendToApartment, startAcceptTimer } = require('./connectionState');
const { isAPNsReady, sendVoipPush } = require('./apnsService');
const { query } = require('./db');
const { cancelRetries } = require('./retryOrchestrator');
const admin = require('firebase-admin');
const { computeDeviceHealth } = require('./deviceHealthScore');
const { buildRtcConfig } = require('./startupConfig');
const { redactId, summarizeError } = require('./logging');
const { hashDoorCode, normalizeDoorCode, verifyDoorCode } = require('./doorCode');
const { checkHttpRateLimit, rateLimitHeaders } = require('./rateLimit');
const { recordResidentDecline } = require('./residentDecline');

const MAX_JSON_BODY_BYTES = Number.parseInt(process.env.MAX_JSON_BODY_BYTES || '32768', 10);
const configuredDoorCodeCacheTtlMs = Number.parseInt(process.env.DOOR_CODE_CACHE_TTL_MS || '300000', 10);
const DOOR_CODE_CACHE_TTL_MS = Number.isFinite(configuredDoorCodeCacheTtlMs) && configuredDoorCodeCacheTtlMs > 0
  ? configuredDoorCodeCacheTtlMs
  : 300000;
const doorCodeCache = new Map();

function getCachedDoorCodeVerifier(intercomId) {
  const entry = doorCodeCache.get(intercomId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    doorCodeCache.delete(intercomId);
    return null;
  }
  return { door_code: null, door_code_hash: entry.door_code_hash };
}

function cacheDoorCodeVerifier(intercomId, intercom) {
  if (!intercom) return;
  const normalizedCode = intercom.door_code_hash ? null : normalizeDoorCode(intercom.door_code);
  const doorCodeHash = intercom.door_code_hash || (normalizedCode ? hashDoorCode(normalizedCode) : null);
  if (!doorCodeHash) {
    doorCodeCache.delete(intercomId);
    return;
  }
  doorCodeCache.set(intercomId, {
    door_code_hash: doorCodeHash,
    expiresAt: Date.now() + DOOR_CODE_CACHE_TTL_MS,
  });
}

// Helper to read JSON body from request
function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
}

function readBody(req, options = {}) {
  const maxBytes = options.maxBytes || MAX_JSON_BODY_BYTES;
  return new Promise((resolve, reject) => {
    let body = '';
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        reject(createHttpError(413, 'Request body too large'));
        if (typeof req.destroy === 'function') req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (_err) { reject(createHttpError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Parse URL path (strip query string)
function parsePath(url) {
  const idx = url.indexOf('?');
  return idx === -1 ? url : url.substring(0, idx);
}

// Send JSON response
function json(res, data, statusCode = 200, extraHeaders = {}) {
  if (data && data.status && data.error) {
    statusCode = data.status;
    data = { error: data.error };
  }
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(data));
}

function jsonNoStore(res, data, statusCode = 200) {
  if (data && data.status && data.error) {
    statusCode = data.status;
    data = { error: data.error };
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store, no-cache, max-age=0, must-revalidate, private',
    Pragma: 'no-cache',
    Expires: '0',
  });
  res.end(JSON.stringify(data));
}

function applyRateLimit(req, res, urlPath) {
  const rateLimit = checkHttpRateLimit(req, urlPath);
  if (!rateLimit || !rateLimit.limited) return false;
  json(res, { error: 'Too many requests' }, 429, rateLimitHeaders(rateLimit));
  return true;
}

// Extract device identity from Authorization: Bearer <jwt>
function authenticateDevice(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  try {
    const decoded = verifyToken(auth.slice(7)); // { deviceId, buildingId, role }
    return decoded.role === 'intercom' ? decoded : null;
  } catch {
    return null;
  }
}

async function requireResident(req, res) {
  try {
    return await authenticateResidentRequest(req);
  } catch (err) {
    const status = err.status || 500;
    json(res, { error: err.expose ? err.message : 'Internal server error' }, status);
    return null;
  }
}

async function requireAdmin(req, res) {
  try {
    return await authenticateAdminRequest(req);
  } catch (err) {
    const status = err.status || 500;
    json(res, { error: err.expose ? err.message : 'Internal server error' }, status);
    return null;
  }
}

function truncateText(value, maxLength) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function redactClientText(value) {
  if (!value) return value;
  return String(value)
    .replace(/Bearer\s+[A-Za-z0-9._~+\-/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');
}

async function insertClientLogEntry({
  app,
  errorType,
  message,
  stack,
  context,
  platform,
  os_version,
  app_version,
  device_model,
  user_id,
  user_email,
  apartment_id,
  building_id,
  intercom_id,
}) {
  await query(
    `INSERT INTO client_errors (app, error_type, message, stack, context,
       platform, os_version, app_version, device_model,
       user_id, user_email, apartment_id, building_id, intercom_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      app,
      truncateText(errorType, 80),
      truncateText(redactClientText(message), 2000),
      truncateText(redactClientText(stack), 4000),
      context ? truncateText(redactClientText(JSON.stringify(context)), 4000) : null,
      platform || null,
      os_version || null,
      app_version || null,
      device_model || null,
      user_id || null,
      user_email || null,
      apartment_id || null,
      building_id || null,
      intercom_id || null,
    ]
  );
}

async function upsertDeviceHealthSignal({
  deviceToken,
  tokenType,
  userId,
  apartmentId,
  platform,
  lastTokenRefresh,
  lastAckAt,
  lastCallAckEvent,
  lastSuccessfulPush,
  lastPushFailure,
  lastPushError,
}) {
  if (!deviceToken || !tokenType) return;
  const existingResult = await query(
    `SELECT * FROM device_health WHERE device_token = $1 AND token_type = $2 LIMIT 1`,
    [deviceToken, tokenType]
  );
  const existing = existingResult.rows[0] || null;

  const merged = {
    user_id: userId || existing?.user_id || null,
    apartment_id: apartmentId || existing?.apartment_id || null,
    platform: platform || existing?.platform || (tokenType === 'voip' ? 'ios' : 'android'),
    last_successful_push: lastSuccessfulPush !== undefined ? lastSuccessfulPush : existing?.last_successful_push || null,
    last_push_failure: lastPushFailure !== undefined ? lastPushFailure : existing?.last_push_failure || null,
    last_push_error: lastPushError !== undefined ? lastPushError : existing?.last_push_error || null,
    last_token_refresh: lastTokenRefresh || existing?.last_token_refresh || null,
    last_ack_at: lastAckAt || existing?.last_ack_at || null,
    last_call_ack_event: lastCallAckEvent || existing?.last_call_ack_event || null,
    notification_permission: existing?.notification_permission || 'unknown',
    app_version: existing?.app_version || null,
    os_version: existing?.os_version || null,
  };

  if (!merged.user_id || !merged.apartment_id || !merged.platform) return;

  let hasAnyAck = !!merged.last_ack_at;
  if (!hasAnyAck) {
    const ackResult = await query(
      `SELECT 1 FROM call_delivery_acks WHERE device_token = $1 LIMIT 1`,
      [deviceToken]
    );
    hasAnyAck = ackResult.rows.length > 0;
  }

  const { health_score, health_status } = computeDeviceHealth({
    lastPushFailed: !!merged.last_push_failure,
    lastAckAt: merged.last_ack_at,
    notificationPermission: merged.notification_permission,
    hasAnyAck,
  });

  await query(
    `INSERT INTO device_health (
      device_token, token_type, user_id, apartment_id, platform,
      last_successful_push, last_push_failure, last_push_error,
      last_token_refresh, last_ack_at, last_call_ack_event,
      notification_permission, app_version, os_version,
      health_score, health_status, last_evaluated_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5,
      $6, $7, $8,
      $9, $10, $11,
      $12, $13, $14,
      $15, $16, NOW(), NOW()
    )
    ON CONFLICT (device_token, token_type) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      apartment_id = EXCLUDED.apartment_id,
      platform = EXCLUDED.platform,
      last_successful_push = EXCLUDED.last_successful_push,
      last_push_failure = EXCLUDED.last_push_failure,
      last_push_error = EXCLUDED.last_push_error,
      last_token_refresh = EXCLUDED.last_token_refresh,
      last_ack_at = EXCLUDED.last_ack_at,
      last_call_ack_event = EXCLUDED.last_call_ack_event,
      notification_permission = EXCLUDED.notification_permission,
      app_version = EXCLUDED.app_version,
      os_version = EXCLUDED.os_version,
      health_score = EXCLUDED.health_score,
      health_status = EXCLUDED.health_status,
      last_evaluated_at = NOW(),
      updated_at = NOW()`,
    [
      deviceToken,
      tokenType,
      merged.user_id,
      merged.apartment_id,
      merged.platform,
      merged.last_successful_push,
      merged.last_push_failure,
      merged.last_push_error,
      merged.last_token_refresh,
      merged.last_ack_at,
      merged.last_call_ack_event,
      merged.notification_permission,
      merged.app_version,
      merged.os_version,
      health_score,
      health_status,
    ]
  );
}

// Main HTTP request handler — only stateful endpoints that require in-memory connection state
async function handleRequest(req, res) {
  // --- CORS headers for all responses ---
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = parsePath(req.url);

  if (applyRateLimit(req, res, urlPath)) {
    return;
  }

  try {
    if (req.method === 'GET' && urlPath === '/healthz') {
      jsonNoStore(res, { ok: true });
    } else if (req.method === 'GET' && /^\/api\/home\/calls\/[^/]+\/context$/.test(urlPath)) {
      const resident = await requireResident(req, res);
      if (!resident) return;
      const result = await query('SELECT id, status, apartment_id, intercom_id, building_id FROM calls WHERE id = $1', [urlPath.split('/')[4]]);
      const call = result.rows[0];
      if (!call) { json(res, { error: 'Call not found' }, 404); return; }
      if (!residentHasApartmentAccess(resident, call.apartment_id)) { json(res, { error: 'Forbidden' }, 403); return; }
      jsonNoStore(res, { callId: call.id, status: call.status, apartmentId: call.apartment_id });
    } else if (req.method === 'POST' && urlPath === '/decline') {
      console.log('[HTTP] Decline request received');
      const resident = await requireResident(req, res);
      if (!resident) return;
      const body = await readBody(req);
      let requestedApartmentId = body.apartmentId || resident.primaryApartmentId;
      if (body.callId) {
        const callContext = await query('SELECT apartment_id FROM calls WHERE id = $1', [body.callId]);
        if (callContext.rows[0]) requestedApartmentId = callContext.rows[0].apartment_id;
      }
      if (!requestedApartmentId) {
        json(res, { error: 'apartmentId required' }, 400);
        return;
      }
      if (!residentHasApartmentAccess(resident, requestedApartmentId)) {
        json(res, { error: 'Forbidden' }, 403);
        return;
      }
      // Find the active call for this apartment
      const callInfo = activeCall.getByApartment(requestedApartmentId);
      if (callInfo) {
        // Don't relay decline if someone already accepted the call
        if (callInfo.acceptedBy || callInfo.httpAcceptedBy || callInfo.type === 'watch' || (body.callId && body.callId !== callInfo.callId)) {
          console.log(`[HTTP] Decline ignored — call already accepted (accepted=${redactId(String(callInfo.acceptedBy))})`);
        } else {
          const mutableCall = activeCall.get(callInfo.intercomDeviceId) || callInfo;
          if (!mutableCall.eligibleResidentIds) {
            const eligible = await query('SELECT u.id, u.sleep_mode FROM users u JOIN apartment_residents ar ON ar.user_id = u.id WHERE ar.apartment_id = $1', [callInfo.apartmentId]);
            mutableCall.eligibleResidentIds = new Set(eligible.rows.filter((row) => !row.sleep_mode).map((row) => row.id));
          }
          const allDeclined = recordResidentDecline(mutableCall, resident.userId);
          await query("UPDATE call_delivery_attempts SET delivery_state = 'declined', acked_at = NOW() WHERE call_id = $1 AND user_id = $2", [callInfo.callId, resident.userId]);
          if (allDeclined) {
            clearPendingRing(callInfo.apartmentId);
            activeCall.clear(callInfo.intercomDeviceId);
            const intercom = getIntercom(callInfo.intercomDeviceId);
            if (intercom && intercom.ws.readyState === 1) intercom.ws.send(JSON.stringify({ type: 'decline' }));
          }
          if (callInfo.callId) {
            if (allDeclined) {
              cancelRetries(callInfo.callId);
              await query("UPDATE calls SET status = 'rejected', ended_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'calling'", [callInfo.callId]);
              await query("INSERT INTO audit_logs (event_type, building_id, apartment_id, intercom_id, call_id, user_id, description) VALUES ('call-rejected', (SELECT building_id FROM calls WHERE id = $1), $2, $3, $1, $4, 'Call declined via HTTP')", [callInfo.callId, callInfo.apartmentId, callInfo.intercomDeviceId, resident.userId]);
              sendToApartment(callInfo.apartmentId, { type: 'hangup', callId: callInfo.callId });
            } else {
              for (const [, entry] of getHomeClients(callInfo.apartmentId)) {
                if (entry.userId === resident.userId && entry.ws.readyState === 1) entry.ws.send(JSON.stringify({ type: 'hangup', callId: callInfo.callId }));
              }
            }
            const rung = await query(
              `SELECT DISTINCT dt.token, dt.token_type FROM device_tokens dt
               JOIN call_delivery_attempts cda ON cda.device_token = dt.token AND cda.call_id = $2
               WHERE dt.user_id = $1`,
              [resident.userId, callInfo.callId]
            );
            await Promise.all(rung.rows.map(async (row) => {
              try {
                if (row.token_type === 'voip' && isAPNsReady()) {
                  await sendVoipPush(row.token, 'call-ended', { type: 'call-ended', callId: callInfo.callId });
                } else if (row.token_type === 'fcm') {
                  await admin.messaging().send({ token: row.token, data: { type: 'call-ended', callId: callInfo.callId }, android: { priority: 'high' } });
                }
              } catch (error) {
                console.error('[HTTP] decline cancellation push failed:', summarizeError(error));
              }
            }));
          }
        }
      } else {
        console.log('[HTTP] Decline ignored — no active call found');
      }
      json(res, { ok: true });
    } else if (req.method === 'GET' && urlPath === '/api/rtc-config') {
      const clientType = req.headers['x-vidrom-client'] === 'intercom' ? 'intercom' : 'home';
      if (clientType === 'intercom') {
        const device = authenticateDevice(req);
        if (!device) { json(res, { error: 'Unauthorized' }, 401); return; }
      } else {
        const resident = await requireResident(req, res);
        if (!resident) return;
      }
      jsonNoStore(res, await buildRtcConfig(process.env, clientType));
    } else if (req.method === 'POST' && urlPath === '/register-fcm-token') {
      const resident = await requireResident(req, res);
      if (!resident) return;
      const body = await readBody(req);
      const { token, platform } = body;
      if (!token) { json(res, { error: 'token required' }, 400); return; }
      if (!resident.primaryApartmentId) { json(res, { error: 'Resident apartment required' }, 403); return; }

      await query(
        `INSERT INTO device_tokens (apartment_id, user_id, token, token_type, platform, updated_at)
         VALUES ($1, $2, $3, 'fcm', $4, NOW())
         ON CONFLICT (token, token_type) DO UPDATE SET apartment_id = $1, user_id = $2, platform = $4, updated_at = NOW()`,
        [resident.primaryApartmentId, resident.userId, token, platform || 'android']
      );
      await upsertDeviceHealthSignal({
        deviceToken: token,
        tokenType: 'fcm',
        userId: resident.userId,
        apartmentId: resident.primaryApartmentId,
        platform: platform || 'android',
        lastTokenRefresh: new Date(),
      });
      console.log(`[HTTP] FCM token registered for apartment=${redactId(resident.primaryApartmentId)} user=${redactId(resident.userId)}`);
      json(res, { ok: true });
    } else if (req.method === 'POST' && urlPath === '/register-voip-token') {
      const resident = await requireResident(req, res);
      if (!resident) return;
      const body = await readBody(req);
      const { token } = body;
      if (!token) { json(res, { error: 'token required' }, 400); return; }
      if (!resident.primaryApartmentId) { json(res, { error: 'Resident apartment required' }, 403); return; }

      await query(
        `INSERT INTO device_tokens (apartment_id, user_id, token, token_type, platform, updated_at)
         VALUES ($1, $2, $3, 'voip', 'ios', NOW())
         ON CONFLICT (token, token_type) DO UPDATE SET apartment_id = $1, user_id = $2, updated_at = NOW()`,
        [resident.primaryApartmentId, resident.userId, token]
      );
      await upsertDeviceHealthSignal({
        deviceToken: token,
        tokenType: 'voip',
        userId: resident.userId,
        apartmentId: resident.primaryApartmentId,
        platform: 'ios',
        lastTokenRefresh: new Date(),
      });
      console.log(`[HTTP] VoIP token registered for apartment=${redactId(resident.primaryApartmentId)} user=${redactId(resident.userId)}`);
      json(res, { ok: true });
    } else if (req.method === 'POST' && urlPath === '/unregister-device-tokens') {
      // Called by the home app before sign-out so this device stops ringing
      // for the signed-out resident. Only the caller's own rows are removed.
      const resident = await requireResident(req, res);
      if (!resident) return;
      const body = await readBody(req);
      const tokens = Array.isArray(body.tokens)
        ? body.tokens.filter((token) => typeof token === 'string' && token.length > 0)
        : [];
      if (tokens.length === 0 || tokens.length > 4) { json(res, { error: 'tokens must be a non-empty list of up to 4 tokens' }, 400); return; }

      const result = await query(
        'DELETE FROM device_tokens WHERE user_id = $1 AND token = ANY($2::text[])',
        [resident.userId, tokens]
      );
      console.log(`[HTTP] Unregistered ${result.rowCount || 0} device token(s) for user=${redactId(resident.userId)}`);
      json(res, { ok: true, removed: result.rowCount || 0 });
    } else if (req.method === 'POST' && urlPath === '/api/home/resolve-apartment') {
      const resident = await requireResident(req, res);
      if (!resident) return;
      const primaryApartment = resident.primaryApartment;
      if (!primaryApartment) {
        json(res, { error: 'No apartment found for this user' }, 404);
        return;
      }

      const result = await query(
        `SELECT b.name AS building_name, b.address AS building_address
         FROM buildings b
         WHERE b.id = $1`,
        [primaryApartment.buildingId]
      );

      const row = result.rows[0] || {};
      json(res, {
        userId: resident.userId,
        userName: resident.userName,
        apartmentId: primaryApartment.apartmentId,
        apartmentNumber: primaryApartment.apartmentNumber,
        apartmentName: primaryApartment.apartmentName,
        buildingId: primaryApartment.buildingId,
        buildingName: row.building_name,
        buildingAddress: row.building_address,
        apartmentIds: resident.apartmentIds,
        primaryApartmentId: resident.primaryApartmentId,
      });
    } else if (req.method === 'POST' && urlPath === '/api/devices/provision') {
      const body = await readBody(req);
      const { code } = body;
      if (!code) {
        json(res, { error: 'Provisioning code required' }, 400);
        return;
      }
      const { validateProvisioningCode } = require('./devices');
      const device = await validateProvisioningCode(code);
      if (!device) {
        json(res, { error: 'Invalid or expired code' }, 401);
        return;
      }
      const token = generateDeviceToken(device.deviceId, device.buildingId);
      console.log(`[HTTP] Device provisioned: ${redactId(device.deviceId)}`);
      json(res, { token, deviceId: device.deviceId, buildingId: device.buildingId });
    } else if (req.method === 'POST' && urlPath === '/api/client-error') {
      const body = await readBody(req);
      const { app, error_type, message: errMsg, stack, context,
              platform, os_version, app_version, device_model,
              user_id, user_email, apartment_id, building_id, intercom_id } = body;
      if (!app || !error_type || !errMsg) {
        json(res, { error: 'app, error_type, and message are required' }, 400);
        return;
      }
      if (!['home', 'intercom'].includes(app)) {
        json(res, { error: 'Invalid app' }, 400);
        return;
      }
      await insertClientLogEntry({
        app,
        errorType: error_type,
        message: errMsg,
        stack,
        context,
        platform,
        os_version,
        app_version,
        device_model,
        user_id,
        user_email,
        apartment_id,
        building_id,
        intercom_id,
      });
      console.log(`[HTTP] Client error logged: app=${app} type=${error_type}`);
      json(res, { ok: true });

    } else if (req.method === 'POST' && urlPath === '/api/client-debug-event') {
      const body = await readBody(req);
      const { app, event_type, message: rawMessage, context,
              platform, os_version, app_version, device_model,
              user_id, user_email, apartment_id, building_id, intercom_id } = body;
      if (!app || !event_type) {
        json(res, { error: 'app and event_type are required' }, 400);
        return;
      }
      if (!['home', 'intercom'].includes(app)) {
        json(res, { error: 'Invalid app' }, 400);
        return;
      }
      await insertClientLogEntry({
        app,
        errorType: `debug:${event_type}`,
        message: rawMessage || event_type,
        stack: null,
        context,
        platform,
        os_version,
        app_version,
        device_model,
        user_id,
        user_email,
        apartment_id,
        building_id,
        intercom_id,
      });
      console.log(`[HTTP] Client debug event logged: app=${app} event=${event_type}`);
      json(res, { ok: true });

    } else if (req.method === 'POST' && urlPath.startsWith('/api/home/calls/') && urlPath.endsWith('/ack')) {
      const resident = await requireResident(req, res);
      if (!resident) return;
      const parts = urlPath.split('/');
      const callId = parts[4]; // /api/home/calls/:callId/ack
      if (!callId) { json(res, { error: 'callId required' }, 400); return; }

      const body = await readBody(req);
      const { event, deviceToken, tokenType, platform } = body;
      const allowedEvents = ['push-received', 'app-awake', 'incoming-ui-shown', 'accepted', 'declined'];
      if (!event || !allowedEvents.includes(event)) { json(res, { error: 'Invalid event' }, 400); return; }
      if (!deviceToken || !tokenType || !platform) { json(res, { error: 'deviceToken, tokenType, and platform are required' }, 400); return; }

      // Validate callId exists
      const callResult = await query('SELECT status, apartment_id FROM calls WHERE id = $1', [callId]);
      if (callResult.rows.length === 0) { json(res, { error: 'Call not found' }, 404); return; }

      const callApartmentId = callResult.rows[0].apartment_id;
      if (!residentHasApartmentAccess(resident, callApartmentId)) {
        json(res, { error: 'Forbidden' }, 403);
        return;
      }

      const tokenOwnershipResult = await query(
        `SELECT apartment_id
         FROM device_tokens
         WHERE user_id = $1 AND token = $2 AND token_type = $3
         LIMIT 1`,
        [resident.userId, deviceToken, tokenType]
      );
      if (tokenOwnershipResult.rows.length === 0 || tokenOwnershipResult.rows[0].apartment_id !== callApartmentId) {
        json(res, { error: 'Forbidden' }, 403);
        return;
      }

      await query(
        `INSERT INTO call_delivery_acks (call_id, user_id, device_token, token_type, platform, event)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [callId, resident.userId, deviceToken, tokenType, platform, event]
      );

      await upsertDeviceHealthSignal({
        deviceToken,
        tokenType,
        userId: resident.userId,
        apartmentId: callApartmentId,
        platform,
        lastAckAt: new Date(),
        lastCallAckEvent: event,
      });

      // Also update the latest delivery attempt row's state
      query(
        `UPDATE call_delivery_attempts
         SET delivery_state = $1, acked_at = NOW()
         WHERE call_id = $2 AND device_token = $3 AND attempt_number = (
           SELECT MAX(attempt_number) FROM call_delivery_attempts
           WHERE call_id = $2 AND device_token = $3
         )`,
        [event, callId, deviceToken]
      ).catch(e => console.error('[DB] Error updating delivery attempt on ack:', e.message));

      console.log(`[HTTP] Delivery ack: call=${redactId(callId)} event=${event} platform=${platform}`);
      json(res, { ok: true, callStatus: callResult.rows[0].status });

      // Send ring-progress with confirmed device count to the intercom
      if (event === 'push-received' || event === 'app-awake' || event === 'incoming-ui-shown') {
        try {
          const callInfo = await query(
            'SELECT intercom_id FROM calls WHERE id = $1', [callId]
          );
          if (callInfo.rows.length > 0) {
            const intercomId = callInfo.rows[0].intercom_id;
            const intercom = getIntercom(intercomId);
            if (intercom && intercom.ws.readyState === 1) {
              const confirmedResult = await query(
                `SELECT COUNT(DISTINCT device_token) AS confirmed
                 FROM call_delivery_acks WHERE call_id = $1`,
                [callId]
              );
              const devicesConfirmed = parseInt(confirmedResult.rows[0].confirmed, 10);
              intercom.ws.send(JSON.stringify({
                type: 'ring-progress',
                callId,
                devicesConfirmed,
              }));
              console.log(`[HTTP] Sent ring-progress devicesConfirmed=${devicesConfirmed} to intercom=${redactId(intercomId)}`);
            }
          }
        } catch (e) {
          console.error('[HTTP] Error sending ring-progress on ack:', summarizeError(e));
        }
      }

    } else if (req.method === 'GET' && urlPath === '/debug/status') {
      const adminUser = await requireAdmin(req, res);
      if (!adminUser) return;
      // Collect all active calls across intercoms
      const calls = {};
      for (const [devId, call] of activeCalls) {
        calls[devId] = {
          apartmentId: call.apartmentId,
          type: call.type,
          acceptedBy: call.acceptedBy,
          declinedCount: call.declinedBy.size,
        };
      }
      // Collect intercom connection states
      const intercomStatuses = {};
      for (const [devId, entry] of intercoms) {
        intercomStatuses[devId] = {
          buildingId: entry.buildingId,
          connected: entry.ws.readyState === 1,
        };
      }
      const status = {
        intercoms: intercomStatuses,
        activeCalls: calls,
        // Legacy single-client info
        clients: {
          intercom: clients.intercom ? (clients.intercom.readyState === 1 ? 'connected' : 'stale') : null,
        },
        fcmTokens: { home: fcmTokens.has('home'), intercom: fcmTokens.has('intercom') },
        voipTokens: { home: voipTokens.has('home') },
        apns: {
          ready: isAPNsReady(),
        },
      };
      json(res, status);
    } else if (req.method === 'GET' && urlPath === '/api/intercom/building-info') {
      const device = authenticateDevice(req);
      if (!device) { json(res, { error: 'Unauthorized' }, 401); return; }
      const result = await query(
        `SELECT b.id, b.name, b.address FROM buildings b WHERE b.id = $1`,
        [device.buildingId]
      );
      if (!result.rows[0]) { json(res, { error: 'Building not found' }, 404); return; }
      json(res, result.rows[0]);

    } else if (req.method === 'GET' && urlPath === '/api/intercom/apartments') {
      const device = authenticateDevice(req);
      if (!device) { json(res, { error: 'Unauthorized' }, 401); return; }
      const result = await query(
        `SELECT id, number, name FROM apartments WHERE building_id = $1 ORDER BY number`,
        [device.buildingId]
      );
      json(res, result.rows);

    } else if (req.method === 'POST' && urlPath === '/api/intercom/verify-door-code') {
      const device = authenticateDevice(req);
      if (!device) { json(res, { error: 'Unauthorized' }, 401); return; }
      const body = await readBody(req);
      const { code } = body;
      if (!code) { json(res, { error: 'Code required' }, 400); return; }
      let intercom = getCachedDoorCodeVerifier(device.deviceId);
      const usingCachedVerifier = Boolean(intercom);
      if (!intercom) {
        try {
          const result = await query(
            `SELECT door_code, door_code_hash FROM intercoms WHERE id = $1`,
            [device.deviceId]
          );
          intercom = result.rows[0];
          cacheDoorCodeVerifier(device.deviceId, intercom);
        } catch (err) {
          intercom = getCachedDoorCodeVerifier(device.deviceId);
          if (!intercom) throw err;
          console.warn('[HTTP] Door-code DB lookup failed; using cached verifier:', summarizeError(err));
        }
      }
      if (!intercom || (!intercom.door_code && !intercom.door_code_hash)) { json(res, { valid: false }, 200); return; }
      const normalizedCode = normalizeDoorCode(code);
      const valid = intercom.door_code_hash
        ? verifyDoorCode(normalizedCode, intercom.door_code_hash)
        : normalizeDoorCode(intercom.door_code) === normalizedCode;
      if (valid && !intercom.door_code_hash && !usingCachedVerifier) {
        await query('UPDATE intercoms SET door_code_hash = $1, door_code = NULL WHERE id = $2', [hashDoorCode(normalizedCode), device.deviceId]);
      }
      json(res, { valid });

    } else if (req.method === 'POST' && urlPath.startsWith('/api/home/calls/') && urlPath.endsWith('/accept')) {
      // ---- A6: HTTP accept — reserve the call before WS connects ----
      const parts = urlPath.split('/');
      const callId = parts[4]; // /api/home/calls/:callId/accept
      if (!callId) { json(res, { error: 'callId required' }, 400); return; }

      const resident = await requireResident(req, res);
      if (!resident) return;

      // Look up current call status
      const acceptBody = await readBody(req);
      const acceptingTokens = Array.isArray(acceptBody.deviceTokens)
        ? acceptBody.deviceTokens.filter((token) => typeof token === 'string' && token.length > 0).slice(0, 4)
        : [];
      const callResult = await query('SELECT id, status, apartment_id, intercom_id, building_id FROM calls WHERE id = $1', [callId]);
      if (callResult.rows.length === 0) { json(res, { error: 'Call not found' }, 404); return; }
      const callRow = callResult.rows[0];

      if (!residentHasApartmentAccess(resident, callRow.apartment_id)) {
        json(res, { error: 'Forbidden' }, 403);
        return;
      }

      // If not in 'calling' status, return current status so app knows immediately
      if (callRow.status !== 'calling') {
        const mapped = callRow.status === 'accepted' ? 'call-taken' : callRow.status;
        json(res, { status: mapped, callId });
        return;
      }

      // Atomically claim the call
      const updateResult = await query(
        "UPDATE calls SET status = 'accepted', updated_at = NOW() WHERE id = $1 AND status = 'calling' RETURNING *",
        [callId]
      );
      if (updateResult.rows.length === 0) {
        // Race lost — re-read status
        const recheck = await query('SELECT status FROM calls WHERE id = $1', [callId]);
        const mapped = recheck.rows[0]?.status === 'accepted' ? 'call-taken' : (recheck.rows[0]?.status || 'ended');
        json(res, { status: mapped, callId });
        return;
      }

      console.log(`[HTTP] Call ${redactId(callId)} accepted via HTTP by user=${redactId(resident.userId)}`);

      // Audit log
      query("INSERT INTO audit_logs (event_type, building_id, apartment_id, user_id, intercom_id, call_id, description) VALUES ('call-accepted', $1, $2, $3, $4, $5, 'Call accepted via HTTP')",
        [callRow.building_id, callRow.apartment_id, resident.userId, callRow.intercom_id, callId]
      ).catch(e => console.error('[DB] http-accept audit_log:', e.message));

      // Update in-memory state
      const httpAccepted = activeCall.httpAccept(callRow.intercom_id, resident.userId);
      if (httpAccepted) {
        clearPendingRing(callRow.apartment_id);
        cancelRetries(callId);
      }

      // Notify intercom WS that the call was accepted
      const intercom = getIntercom(callRow.intercom_id);
      if (intercom && intercom.ws.readyState === 1) {
        intercom.ws.send(JSON.stringify({ type: 'accept', callId }));
      }

      // Notify other residents, but never the resident who just accepted via HTTP.
      const aptClients = getHomeClients(callRow.apartment_id);
      for (const [, entry] of aptClients) {
        if (entry.userId !== resident.userId && entry.ws.readyState === 1) {
          entry.ws.send(JSON.stringify({ type: 'call-taken', callId }));
        }
      }

      // Send call-taken push to the other devices that were rung for this call.
      // Only rung devices: iOS shows every VoIP push as a CallKit call, so a
      // cancel push to a device that never rang would flash a call on it.
      try {
        const tokenResult = await query(
          `SELECT DISTINCT dt.token, dt.token_type, dt.platform, dt.user_id FROM device_tokens dt
           JOIN call_delivery_attempts cda ON cda.device_token = dt.token AND cda.call_id = $3
           WHERE dt.user_id IN (SELECT user_id FROM apartment_residents WHERE apartment_id = $1) AND (
             dt.user_id IS NULL OR dt.user_id <> $2 OR
             (cardinality($4::text[]) > 0 AND NOT (dt.token = ANY($4::text[])))
           )`,
          [callRow.apartment_id, resident.userId, callId, acceptingTokens]
        );
        for (const row of tokenResult.rows) {
          if (row.token_type === 'voip' && isAPNsReady()) {
            sendVoipPush(row.token, 'call-taken', { type: 'call-taken', callId })
              .then((result) => {
                if (result.success) {
                  return;
                }
                upsertDeviceHealthSignal({
                  deviceToken: row.token,
                  tokenType: row.token_type,
                  userId: row.user_id || null,
                  apartmentId: callRow.apartment_id,
                  platform: row.platform || 'ios',
                  lastPushFailure: new Date(),
                  lastPushError: result.reason || 'push-failed',
                }).catch((healthErr) => console.error('[HTTP] Error upserting device health for VoIP call-taken failure:', summarizeError(healthErr)));
                if (result.reason === 'BadDeviceToken' || result.reason === 'Unregistered') {
                  query("DELETE FROM device_tokens WHERE token = $1 AND token_type = 'voip'", [row.token])
                    .catch((deleteErr) => console.error('[HTTP] Failed to delete stale VoIP token (call-taken):', summarizeError(deleteErr)));
                }
              })
              .catch(err => console.error('[HTTP] call-taken VoIP push error:', summarizeError(err)));
          } else if (row.token_type === 'fcm') {
            admin.messaging().send({
              token: row.token,
              data: { type: 'call-taken', callId },
              android: { priority: 'high' },
            }).catch(err => {
              upsertDeviceHealthSignal({
                deviceToken: row.token,
                tokenType: row.token_type,
                userId: row.user_id || null,
                apartmentId: callRow.apartment_id,
                platform: row.platform || 'android',
                lastPushFailure: new Date(),
                lastPushError: err.message || 'push-failed',
              }).catch((healthErr) => console.error('[HTTP] Error upserting device health for FCM call-taken failure:', summarizeError(healthErr)));
              if (err.code === 'messaging/registration-token-not-registered' || err.code === 'messaging/invalid-registration-token') {
                query("DELETE FROM device_tokens WHERE token = $1 AND token_type = 'fcm'", [row.token])
                  .catch((deleteErr) => console.error('[HTTP] Failed to delete stale FCM token (call-taken):', summarizeError(deleteErr)));
              }
              console.error('[HTTP] call-taken FCM error:', summarizeError(err));
            });
          }
        }
      } catch (err) {
        console.error('[HTTP] Error sending call-taken push:', summarizeError(err));
      }

      // Start accept reservation timer (10s) — if device doesn't send offer via WS, revert
      startAcceptTimer(callId, 10_000, async () => {
        console.log(`[HTTP] Accept reservation expired for call=${redactId(callId)}, reverting to calling`);
        // Revert DB
        const revertResult = await query(
          "UPDATE calls SET status = 'calling', updated_at = NOW() WHERE id = $1 AND status = 'accepted' RETURNING *",
          [callId]
        ).catch(e => { console.error('[DB] accept-timeout revert:', e.message); return { rows: [] }; });
        if (revertResult.rows.length === 0) return; // call already ended/changed

        // Audit log
        query("INSERT INTO audit_logs (event_type, building_id, apartment_id, intercom_id, call_id, description) VALUES ('accept-timeout', $1, $2, $3, $4, 'HTTP accept reservation expired — device did not connect')",
          [callRow.building_id, callRow.apartment_id, callRow.intercom_id, callId]
        ).catch(e => console.error('[DB] accept-timeout audit_log:', e.message));

        // Clear in-memory accept
        const call = activeCall.get(callRow.intercom_id);
        if (call && call.httpAcceptedBy === resident.userId) {
          call.acceptedBy = null;
          call.acceptedWs = null;
          call.httpAcceptedBy = null;
        }

        // Notify intercom that accept lapsed
        const ic = getIntercom(callRow.intercom_id);
        if (ic && ic.ws.readyState === 1) {
          ic.ws.send(JSON.stringify({ type: 'accept-timeout', callId }));
        }

        // Re-ring all home devices (WS)
        sendToApartment(callRow.apartment_id, { type: 'ring', callId });

        // Re-send push notifications
        try {
          const tokenResult = await query(
            'SELECT token, token_type, platform FROM device_tokens WHERE user_id IN (SELECT user_id FROM apartment_residents WHERE apartment_id = $1)',
            [callRow.apartment_id]
          );
          for (const row of tokenResult.rows) {
            if (row.token_type === 'voip' && isAPNsReady()) {
              sendVoipPush(row.token, 'Intercom', { callerName: 'Intercom', type: 'incoming-call', callId })
                .catch(err => console.error('[HTTP] re-ring VoIP push error:', summarizeError(err)));
            } else if (row.token_type === 'fcm') {
              admin.messaging().send({
                token: row.token,
                data: { type: 'incoming-call', callerName: 'Intercom', apartmentId: callRow.apartment_id, callId },
                android: { priority: 'high' },
              }).catch(err => console.error('[HTTP] re-ring FCM error:', summarizeError(err)));
            }
          }
        } catch (err) {
          console.error('[HTTP] Error re-ringing after accept timeout:', summarizeError(err));
        }
      });

      json(res, { status: 'accepted', callId, apartmentId: callRow.apartment_id });

    } else {
      res.writeHead(404);
      res.end();
    }
  } catch (err) {
    if (err.status && err.expose) {
      json(res, { error: err.message }, err.status);
      return;
    }
    console.error(`[HTTP] Error handling ${req.method} ${urlPath}:`, summarizeError(err));
    json(res, { error: 'Internal server error' }, 500);
  }
}

module.exports = { handleRequest };
