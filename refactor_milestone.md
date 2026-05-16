# Refactor Milestone: Cloudflare Unified Runtime

## Current production shape

- Production inbound path is `Twilio SIP trunk -> OpenAI Realtime SIP -> Cloudflare Worker /openai/webhook`.
- The Worker at `https://call-console-api.uapplts.workers.dev` serves the dashboard, admin APIs, OpenAI webhook, WebSocket call console, legacy Twilio endpoints, and ingest endpoints.
- D1 database `call_console` stores phone numbers, caller groups, prompt routes, prompt versions, calls, transcript segments, call events, and outbound launches.
- `CallRoom` Durable Object instances are keyed by OpenAI `call_id` so simultaneous calls are isolated.

## Completed work

- Migrated the call console and backend control plane into `cf/` as a single Cloudflare Worker deployment.
- Added React dashboard configuration for phone numbers, prompt routes, caller groups, model/voice/transcription settings, transfer targets, and prompt versions.
- Added admin authentication with `ADMIN_API_TOKEN`; the dashboard stores the token locally and sends Bearer auth for APIs and live WebSockets.
- Implemented OpenAI `realtime.call.incoming` handling with route resolution by SIP called number and caller/group overrides.
- Added no-route rejection through OpenAI reject, one-call prompt patching, phone transfer through OpenAI refer, hangup, call history filters, call detail events, and active-call APIs.
- Hardened `CallRoom` with persisted runtime state, idempotent start handling, immediate transcript delta broadcast, final transcript persistence, OpenAI event logging, stricter transfer target validation, and sideband reconnect attempts.
- Applied remote D1 migrations through `0006_guide_completion.sql`.
- Deployed Worker version `56dc4edf-f5cc-45b5-9440-bc6e42d6e76d`.

## Validation performed

- `node --check cf/src/db.js`
- `node --check cf/src/index.js`
- `node --check cf/src/callRoom.js`
- `node --check cf/src/auth.js`
- `npm --prefix dashboard run build`
- `npm run check`
- `npx wrangler deploy --dry-run`
- `npx wrangler deploy`
- Remote probes for `/health`, authenticated and unauthenticated `/api/config`, `/api/calls/active`, `/api/calls`, `/api/routes`, `/api/caller-groups`, `/api/prompt-routes/personal_forwarding_default/versions`, and `/`.

## Remaining external setup

- Configure `OPENAI_PROJECT_ID` as a Worker secret or env var so the dashboard can show the concrete Twilio SIP target.
- Configure the OpenAI webhook endpoint to `https://call-console-api.uapplts.workers.dev/openai/webhook`.
- Configure Twilio Elastic SIP Trunking for `+16313491666` to route directly to `sip:$OPENAI_PROJECT_ID@sip.api.openai.com;transport=tls`.
- Confirm Twilio SIP REFER/PSTN transfer settings before real phone handoff testing.
