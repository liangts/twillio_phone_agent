# Cloudflare Containers migration notes

This document is for the session that moves the current Docker runtime onto Cloudflare Containers.

## Goal

Move the existing Express/OpenAI/Twilio runtime from AWS-hosted Docker onto Cloudflare Containers without breaking the existing Cloudflare Worker API and Pages dashboard.

This is a runtime migration, not an architecture rewrite.

## Current split of responsibilities

### Docker/AWS runtime (`src/server.js`)

This process currently owns the live call session:

- `POST /openai/webhook`
- `GET /health`
- `POST /control/calls/:call_id/transfer`
- `POST /control/calls/:call_id/hangup`
- `POST /control/outbound/launch`
- `POST /twilio/outbound/status`

It also owns:

- `activeCalls` in memory
- the OpenAI Realtime call accept step
- the server-side WebSocket connection to `wss://api.openai.com/v1/realtime?call_id=...`
- Twilio outbound origination
- direct OpenAI call control actions (`refer`, `hangup`)

### Cloudflare Worker / D1 / Durable Objects (`cf/`)

This layer already owns the durable control plane:

- call history persistence
- transcript persistence
- operator-facing REST APIs
- outbound launch records
- prompt templates
- WebSocket fan-out to the dashboard

### Cloudflare Pages (`cf-pages/`)

This layer owns the operator UI only.

## Migration rule

Do not collapse everything into one Worker.

The current Worker is already the right home for:

- D1-backed APIs
- Durable Object transcript fan-out
- dashboard-facing control APIs

The container migration should replace the AWS-hosted Docker runtime with a Cloudflare-hosted container runtime while preserving the Worker and Pages layers.

## Endpoints that must remain callable after migration

These are the minimum HTTP surfaces that must still work after the cutover:

- `POST /openai/webhook`
- `GET /health`
- `POST /control/calls/:call_id/transfer`
- `POST /control/calls/:call_id/hangup`
- `POST /control/outbound/launch`
- `POST /twilio/outbound/status`

The Worker configuration will still need to point to the runtime base URL through:

- `CONTROL_API_BASE_URL`
- `CONTROL_API_TOKEN` (if enabled)
- optional Cloudflare Access headers if you protect the runtime behind Access

## Environment variables that must move with the container runtime

### Required

- `OPENAI_API_KEY`
- `OPENAI_WEBHOOK_SECRET`

### Usually required in production

- `OPENAI_MODEL`
- `OPENAI_VOICE`
- `PROMPT_PATH`
- `PORT`

### Cloudflare ingest link back to Worker

- `CF_INGEST_BASE_URL`
- `CF_INGEST_TOKEN`

### Twilio / outbound / transfer

- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `HUMAN_AGENT_NUMBER`
- `TWILIO_HUMAN_LABEL`
- `TWILIO_OUTBOUND_FROM`
- `OPENAI_SIP_URI`
- `TWILIO_OUTBOUND_STATUS_CALLBACK_URL`
- `CONTROL_API_TOKEN`

### Optional

- `WELCOME_MESSAGE`
- `DISCORD_WEBHOOK_URL`
- `INPUT_TRANSCRIPTION_MODEL`
- `INPUT_TRANSCRIPTION_LANGUAGE`
- `OPENAI_INPUT_NOISE_REDUCTION`
- `OPENAI_TURN_DETECTION_THRESHOLD`
- `OPENAI_TURN_DETECTION_PREFIX_PADDING_MS`
- `OPENAI_TURN_DETECTION_SILENCE_DURATION_MS`
- `OPENAI_TURN_DETECTION_INTERRUPT_RESPONSE`
- `OPENAI_TURN_DETECTION_CREATE_RESPONSE`

Use `.env.example` as the baseline, but verify the production values before cutover.

## What not to migrate into the Worker

Do not try to move these into the existing Worker during the first pass:

- OpenAI Realtime per-call WebSocket handling
- in-memory `activeCalls`
- OpenAI `/accept` + `/refer` + `/hangup` runtime flow
- Twilio outbound origination logic

Those belong to the current Express runtime and are the primary reason a containerized runtime exists.

## Minimum first-pass acceptance checklist

The migration is not done until all of these work:

1. OpenAI can reach `POST /openai/webhook` on the new runtime.
2. A live inbound call is accepted and the server attaches to the Realtime WebSocket.
3. Transcript events still reach Cloudflare ingest and appear in the dashboard.
4. `POST /control/calls/:call_id/transfer` still works through the Worker proxy.
5. `POST /control/calls/:call_id/hangup` still works through the Worker proxy.
6. `POST /control/outbound/launch` still originates Twilio outbound calls.
7. Twilio status callbacks still reach `POST /twilio/outbound/status`.
8. `GET /health` works for runtime health checks.

## Questions to answer in the migration session

- What public hostname will OpenAI and Twilio call for the container runtime?
- Will the container runtime be protected by Cloudflare Access, and if so, which callers must bypass or authenticate?
- How will the runtime expose a stable HTTPS endpoint for OpenAI webhook delivery?
- What scaling model is acceptable given `activeCalls` is in memory?
- Is single-instance affinity acceptable for the first pass, or do we need a session-routing strategy?

## Suggested session scope

Keep the session focused on:

1. packaging the current runtime for Cloudflare Containers
2. exposing the runtime over HTTPS
3. wiring secrets/config
4. verifying webhook + control + outbound flows

Avoid combining that work with:

- Twilio conference re-architecture
- browser audio join
- UI redesign
- D1 schema redesign

Those are separate tracks and will make the migration harder to debug.
