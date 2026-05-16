# Twilio Phone Agent

This server now mirrors the architecture from Twilio’s SIP connector tutorials:

```
Twilio / Wavix SIP trunk ──▶ OpenAI Realtime SIP Connector ──▶ (this repo) ──▶ OpenAI Realtime Calls API (HTTP + WebSocket)
```

OpenAI terminates the RTP/audio path. Our code only needs to:
1. Receive webhook events from the OpenAI SIP connector.
2. Accept incoming calls with the right model/voice/prompt via `POST /v1/realtime/calls/{call_id}/accept`.
3. Attach to the per-call WebSocket so we can observe transcripts, send system instructions, and react to tool invocations (e.g., warm transfers).
4. Optionally launch outbound calls by originating Twilio PSTN calls that bridge into OpenAI SIP (`<Dial><Sip>` with `X-Launch-Id`).

## Getting started

1. **Install dependencies**
   ```bash
   npm install
   ```
2. **Copy environment defaults**
   ```bash
   cp .env.example .env
   ```
3. **Fill in `.env`**
   - `OPENAI_API_KEY`: Project API key with access to the Realtime Calls API.
   - `OPENAI_WEBHOOK_SECRET`: Secret you configured when creating the SIP connector webhook.
   - `OPENAI_MODEL`: Realtime-capable model (default `gpt-realtime`).
   - `OPENAI_VOICE`: Voice for synthesized speech (default `alloy`).
   - `PROMPT_PATH`: Path to the markdown file that defines your system instructions.
   - `WELCOME_MESSAGE`: Optional inbound-only greeting spoken when the WebSocket comes up.
   - `PORT`: Local port for the Express server (default `3000`).
   - Optional transfer settings:
     - `HUMAN_AGENT_NUMBER`: PSTN destination in E.164 format (`+15551112222`). The server automatically converts it to `tel:+15551112222` for OpenAI SIP refer transfers.
     - `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`: Twilio REST credentials used for conference transfer fallback and outbound launch origination.
     - `TWILIO_HUMAN_LABEL`: Participant label used for Twilio conference fallback transfers.
     - `CONTROL_API_TOKEN`: Optional bearer token required by manual control endpoints (`/control/calls/:call_id/*`).
   - Optional outbound launch settings:
     - `TWILIO_OUTBOUND_FROM`: Twilio PSTN caller ID (E.164) used when launching outbound calls.
     - `OPENAI_SIP_URI`: OpenAI SIP connector URI Twilio should dial in `<Sip>`.
     - `TWILIO_OUTBOUND_STATUS_CALLBACK_URL`: Public callback URL Twilio will POST call status updates to (for example `https://voice-api.example.com/twilio/outbound/status`).
   - Optional Discord transcript streaming:
     - `DISCORD_WEBHOOK_URL`: Discord webhook endpoint for posting live transcripts/notifications.
   - Optional transcription tuning:
      - `INPUT_TRANSCRIPTION_MODEL`: Speech-to-text model for caller audio (default `gpt-4o-mini-transcribe`).
      - `INPUT_TRANSCRIPTION_LANGUAGE`: Force transcription language (leave blank for auto).
   - Optional Realtime caller-audio tuning:
      - `OPENAI_INPUT_NOISE_REDUCTION`: Noise reduction profile for caller audio (`near_field` default, `far_field` for speakerphone/room audio).
      - `OPENAI_TURN_DETECTION_THRESHOLD`: Server VAD sensitivity from `0.0` to `1.0` (default `0.70`).
      - `OPENAI_TURN_DETECTION_PREFIX_PADDING_MS`: Audio preserved immediately before detected caller speech (default `300`).
      - `OPENAI_TURN_DETECTION_SILENCE_DURATION_MS`: Silence window before a caller turn is considered complete (default `700`).
      - `OPENAI_TURN_DETECTION_INTERRUPT_RESPONSE`: Whether detected caller speech interrupts assistant audio output (default `true`).
      - `OPENAI_TURN_DETECTION_CREATE_RESPONSE`: Whether the server automatically creates a response after caller speech ends (default `true`).
4. **Start the server**
   ```bash
   npm start
   ```

## Configure OpenAI + Twilio

1. **OpenAI SIP Connector**
   - Create a connector in the OpenAI console and point the webhook URL to `https://<public-host>/openai/webhook`.
   - Copy the webhook secret into `OPENAI_WEBHOOK_SECRET`.
   - Grant the connector access to the SIP credentials Twilio (or your carrier) will use.
2. **Twilio Elastic SIP Trunk or Programmable SIP**
   - Set the trunk’s termination SIP URI to the OpenAI connector domain.
   - Configure authentication/ACLs that match what you entered in the OpenAI console.
   - Point an inbound Twilio number at the trunk so PSTN calls land in the connector.
3. **Static tunnel** (recommended)
   - Use Ngrok (or similar) with a reserved domain so the webhook URL never changes:
     ```bash
     ngrok http 3000 --url voice.example.ngrok.app
     ```

## Runtime behavior

- `/openai/webhook` verifies the `X-OpenAI-Signature`, accepts `realtime.call.incoming` events, and acknowledges other call lifecycle events with `200 OK`.
- Accepting a call posts your prompt/voice/metadata via `/v1/realtime/calls/{call_id}/accept`, then connects to the Realtime Calls WebSocket (`wss://api.openai.com/v1/realtime?call_id=...`).
- The WebSocket handler logs transcripts and reacts to tool calls (warm transfer, CRM lookups, etc.). Inbound calls can receive an initial greeting if `WELCOME_MESSAGE` is set. Outbound calls instead receive a template-driven kickoff instruction so the first response can include both greeting and objective progression in one turn. Caller and agent utterances are transcribed turn-by-turn; each completed sentence is sent to Discord (if `DISCORD_WEBHOOK_URL` is present) in the form `Caller: ...` / `Agent: ...`. If `HUMAN_AGENT_NUMBER` is present, the server registers a `transfer_to_human` tool that transfers the call using OpenAI SIP refer (`POST /v1/realtime/calls/{call_id}/refer`) to `tel:+...`.
- `GET /health` returns `{"status":"ok"}` for uptime checks.
- Manual operator controls are available from:
  - `POST /control/calls/:call_id/transfer`
  - `POST /control/calls/:call_id/hangup`
- `POST /control/outbound/launch`
  - Accepts optional `callee_name` and template snapshot fields (`instruction_block`, `opening_script`, overrides) forwarded by Worker.
  These endpoints operate on the server’s active in-memory call map. If `CONTROL_API_TOKEN` is set, pass `Authorization: Bearer <token>`.
- Twilio launch status callback:
  - `POST /twilio/outbound/status`
  Twilio posts `CallSid` + `CallStatus`, and the server forwards status transitions (`launch.queued`, `launch.ringing`, `launch.answered`, `launch.completed`/`launch.failed`) to Cloudflare ingest.

## Deployment topology

The refactored production shape is one Cloudflare Worker deployment:

- `cf/` Worker
  - Serves the built React dashboard through Workers Static Assets.
  - Handles `/openai/webhook`, `/api/*`, `/ws/*`, `/twilio/*`, `/ingest/*`, and `/health`.
  - Uses one `CallRoom` Durable Object per OpenAI `call_id` for the OpenAI sideband WebSocket, live transcript broadcast, transfer, hangup, and runtime prompt patching.
  - Uses D1 as the source of truth for phone numbers, prompt routes, prompt versions, calls, transcript segments, outbound launches, and call events.
- `dashboard/` React/Vite frontend
  - Builds into `dashboard/dist`, which Wrangler deploys with the Worker.
  - Defaults to same-origin API/WebSocket URLs, so no separate Pages deployment or API base is needed in production.

The old Docker/AWS runtime and `cf-runtime/` container path are now legacy only; new call handling should go through the Worker.

### Required Worker secrets

Set secrets with `wrangler secret put` or `wrangler secret bulk`; do not commit them:

- `OPENAI_API_KEY`
- `OPENAI_WEBHOOK_SECRET`
- `ADMIN_API_TOKEN`
- `INGEST_TOKEN`
- `DEFAULT_INSTRUCTIONS`
- Optional for direct inbound setup guidance / OpenAI project scoping: `OPENAI_PROJECT_ID` (`proj_...`)
- Optional for outbound launch or legacy TwiML bridge only: `OPENAI_SIP_URI`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_OUTBOUND_FROM`, `TWILIO_OUTBOUND_STATUS_CALLBACK_URL`
- Optional runtime controls: `WELCOME_MESSAGE`, `HUMAN_AGENT_NUMBER`, `DEFAULT_TRANSFER_TARGET_URI`

### Cloudflare Worker deploy

```bash
cd dashboard
npm run build

cd ../cf
npx wrangler types
npx wrangler d1 migrations apply call_console --remote
npx wrangler deploy
```

Current production Worker URL:

```text
https://call-console-api.uapplts.workers.dev
```

Configure OpenAI Realtime SIP webhook to:

```text
https://call-console-api.uapplts.workers.dev/openai/webhook
```

Configure Twilio/Twilio Elastic SIP Trunking so `+16313491666` routes directly to the OpenAI Realtime SIP connector:

```text
sip:$OPENAI_PROJECT_ID@sip.api.openai.com;transport=tls
```

Do not use the Worker `/twilio/inbound/voice` endpoint for the new inbound path. It remains only as a legacy/fallback TwiML bridge and for outbound launch flows that still originate through Twilio REST.

Use the dashboard **Admin token** field to authenticate API/WebSocket access. The **Configuration** tab edits phone numbers, caller groups, called-number prompt routes, model/voice/transcription settings, route transfer targets, and prompt versions.

### Enabling the transfer tool

1. **Set destination number**
   Configure `HUMAN_AGENT_NUMBER`, `DEFAULT_TRANSFER_TARGET_URI`, or a route-level transfer target. Accepted transfer targets are `tel:+14155550123` or `sip:agent@example.com`.
2. **Prompt the model**
   Update `config/agent_prompt.md` to tell the AI when to call the `transfer_to_human` tool (for example: “If the caller asks for a person, call the `transfer_to_human` function.”).
3. **Twilio/OpenAI SIP transfer**
   The Worker calls OpenAI Realtime `refer` for phone handoff. Twilio Elastic SIP Trunking must allow SIP REFER/PSTN transfer for `tel:` targets.

## Legacy Docker runtime

The Docker runtime is retained only as historical fallback while the Worker migration is validated.

```bash
docker build -t twilio-phone-agent .
docker run --rm -p 3000:3000 \\
  --env-file .env \\
  -v $(pwd)/config/agent_prompt.md:/app/config/agent_prompt.md \\
  twilio-phone-agent
```

Remember to expose `3000` through your tunnel or reverse proxy so OpenAI can reach `/openai/webhook`.

## Push to AWS ECR

Build the image first:

```bash
docker build -t twilio-phone-agent .
```

Then push it with the checked-in helper script:

```bash
./upload_ecr.bash
```

The script:

- reads your AWS account ID from STS
- logs Docker into ECR in `us-east-2`
- tags `twilio-phone-agent:latest`
- pushes `latest` to the `twilio-phone-agent` repository

Before running it, make sure:

- `aws` CLI is authenticated against the target account
- `docker` is running locally
- the ECR repository already exists, or you uncomment the one-time `aws ecr create-repository ...` line in `upload_ecr.bash`

## Legacy Cloudflare Containers path

The AWS-hosted Docker runtime can also be deployed to Cloudflare Containers through the checked-in `cf-runtime/` Worker wrapper, but this is no longer the target architecture.

Initial setup and later image rollouts use the same helper:

```bash
./deploy_cf_container.bash
```

If you have runtime-only values that are not stored in the root `.env`, add them to `.env.cloudflare-runtime` first. A starter example is included as `.env.cloudflare-runtime.example`.

What it does:

- verifies Docker is running locally
- uploads values from the root `.env` file as Worker secrets for the runtime
- merges optional overrides from `.env.cloudflare-runtime`
- deploys the `cf-runtime/` Worker
- builds the root `Dockerfile`
- pushes the container image to Cloudflare's registry

The runtime Worker is configured for the custom domain `sbphone.liangts.com`. After deploy, these endpoints should be served from that hostname:

- `https://sbphone.liangts.com/health`
- `https://sbphone.liangts.com/openai/webhook`
- `https://sbphone.liangts.com/control/calls/:call_id/transfer`
- `https://sbphone.liangts.com/control/calls/:call_id/hangup`
- `https://sbphone.liangts.com/control/outbound/launch`
- `https://sbphone.liangts.com/twilio/outbound/status`

## Preparing for Cloudflare Containers

If the next session is moving the Docker runtime from AWS to Cloudflare Containers, read `docs/cloudflare-containers-migration.md` first. That document captures:

- the current runtime split
- which endpoints must survive unchanged
- which environment variables must move with the container
- what not to migrate into the Worker
- the minimum acceptance checklist for a first successful cutover

## Next steps

- Wire in OpenAI tool handlers that call back into Twilio Programmable SIP for warm transfers.
- Persist transcripts/metadata to your CRM or analytics stack.
- Add structured observability (metrics, distributed tracing) before moving to production.
