# Vidrom Signaling Server

This package runs the real-time call backend for Vidrom.

It owns:

- the WebSocket signaling contract used by the mobile apps
- push-triggered call fanout and accept reconciliation
- runtime Twilio STUN/TURN credential generation via `/api/rtc-config`
- resident/intercom/watch state transitions

This repo is deployed in two contexts:

- locally with `npm start`
- in production on the signaling EC2 instance via [run.sh](run.sh)

## Local Development

Install dependencies:

```sh
npm install
```

Run the service:

```sh
npm start
```

The server listens on port `8080`.

Run tests:

```sh
npm test
```

Run the PostgreSQL integration suite without Docker using `npm run test:integration:local`.
It starts isolated, temporary PostgreSQL 16 instances, replays the production
migrations and removes test data on exit. The existing `npm run test:integration`
continues to use Docker. Never point either suite at a production database.

Migration 016 preserves audit records when an apartment is deleted by clearing
only their apartment reference. Apply it through the normal reviewed migration
process before deploying code that relies on that behavior.

## Runtime Config Contract

`src/startupConfig.js` is the source of truth for required runtime configuration.

Always required:

- `JWT_SECRET`

Required in production:

- `DB_HOST`
- `DB_PORT`
- `DB_NAME`
- `DB_USER`
- `DB_PASSWORD`
- one of `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_SERVICE_ACCOUNT_PATH`, or `GOOGLE_APPLICATION_CREDENTIALS`
- `APN_KEY_PATH`
- `APN_KEY_ID`
- `APN_TEAM_ID`
- `APN_BUNDLE_ID`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`

Optional runtime tuning:

- `NODE_ENV`
- `APN_PRODUCTION`
- `APN_ENVIRONMENT_FALLBACK` (default `true`): when APNs rejects a VoIP token with `BadDeviceToken`, retry once through the other APNs environment (sandbox ↔ production) before the token is treated as dead. Lets development-signed iOS builds ring against a production server.
- `STUN_SERVERS`
- `TWILIO_NTS_TTL_SECONDS`
- `INTERCOM_OFFLINE_ALERT_MINUTES` (default `5`): an active intercom disconnected this long gets an `intercom-offline` audit event, and an `intercom-online` event when it returns (requires migration `017`).
- `INTERCOM_ALERT_WEBHOOK_URL`: optional Slack/Teams-compatible incoming webhook that receives the same offline/online messages as `{ "text": ... }`. In production, both are optional fields in the runtime secret.

In local development, the server can fall back to checked-out files when `NODE_ENV` is not `production`:

- `service-account.json`
- `apns-key.p8`

Production should not rely on those fallback files.

## Production Secret Flow

The EC2 service entrypoint is [run.sh](run.sh).

It resolves secrets from AWS Secrets Manager and exports the env vars expected by `src/startupConfig.js`:

- `DB_SECRET_ARN` is read for database credentials
- `RUNTIME_SECRET_ARN` is read for JWT, Twilio, and APNs runtime settings
- `FIREBASE_SERVICE_ACCOUNT_SECRET_ARN` is materialized to `service-account.json`
- `APN_AUTH_KEY_SECRET_ARN` is materialized to `apns-key.p8`

## Public Endpoints

- WebSocket: `wss://signaling.vidrom.com`
- Runtime ICE config: `GET https://signaling.vidrom.com/api/rtc-config`

The RTC config response is deliberately served with `Cache-Control: no-store` because TURN credentials are short-lived.

## Canonical Signaling Messages

The current live contract is:

- `ring`
- `offer`
- `answer`
- `candidate`
- `accept`
- `decline`
- `hangup`
- `watch`
- `watch-end`

The design docs in `vidrom-ai-design` were aligned to these names in step 12-B2. Treat the server handlers as the implementation source of truth when validating message behavior.

## Deployment

Infra and DNS changes are deployed from `vidrom-cdk`.

Code-only updates to the EC2 signaling service are deployed with:

```sh
cd ../vidrom-cdk
./deploy-server-ssm.sh
```