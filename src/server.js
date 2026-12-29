const { WebSocketServer } = require('ws');
const http = require('http');
const os = require('os');
const { handleRequest } = require('./httpRoutes');
const { handleConnection } = require('./wsHandler');
const { testConnection, query } = require('./db');
const { initAPNs } = require('./apnsService');
const { recoverActiveCallsFromDB, intercoms } = require('./connectionState');
const { createOfflineMonitor, parseThresholdMs } = require('./offlineMonitor');
const { initializeFirebaseAdmin, validateStartupConfig } = require('./startupConfig');

const startupConfig = validateStartupConfig();
initializeFirebaseAdmin();

const PORT = 8080;

// Log server IP
const interfaces = os.networkInterfaces();
const localIP = Object.values(interfaces)
  .flat()
  .find((i) => i.family === 'IPv4' && !i.internal)?.address || 'unknown';

// Create HTTP server and attach route handler
const httpServer = http.createServer((req, res) => handleRequest(req, res));

// Create WebSocket server on the same HTTP server
const wss = new WebSocketServer({ server: httpServer });
wss.on('connection', handleConnection);

// ---- Ping/Pong heartbeat: detect zombie connections within ~20-40s ----
const HEARTBEAT_INTERVAL_MS = 20_000;
const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      console.log('[HEARTBEAT] Terminating dead socket');
      ws.terminate(); // triggers 'close' handler in wsHandler.js
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => clearInterval(heartbeatInterval));

httpServer.listen(PORT, async () => {
  console.log(`Vidrom signaling backend running on http://${localIP}:${PORT} (fronted by TLS in production)`);
  await testConnection();
  initAPNs({ failFast: startupConfig.isProduction });
  await recoverActiveCallsFromDB(query);
  createOfflineMonitor({
    query,
    intercoms,
    thresholdMs: parseThresholdMs(process.env.INTERCOM_OFFLINE_ALERT_MINUTES),
    webhookUrl: process.env.INTERCOM_ALERT_WEBHOOK_URL || null,
  }).start();
});
