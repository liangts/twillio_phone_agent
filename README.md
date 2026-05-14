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

The current production shape is split across three surfaces:

- `src/server.js` runtime on Docker/AWS
  - Owns the live call runtime: `/openai/webhook`, Realtime `/accept`, the per-call OpenAI WebSocket, in-memory `activeCalls`, transfer/hangup actions, and Twilio outbound origination.
- `cf/` Cloudflare Worker + Durable Objects + D1
  - Owns the operator/control plane: transcript persistence, call history APIs, outbound launch records, prompt template CRUD, and live transcript fan-out to the dashboard.
- `cf-pages/` Cloudflare Pages frontend
  - Owns the operator UI and talks to the Worker API rather than directly to the Docker service.

That separation matters for future migration work:

- Docker/AWS currently holds the stateful realtime call session.
- Cloudflare Worker currently holds the durable data model and dashboard API.
- A future Cloudflare Containers migration should move the Docker runtime without deleting the existing Worker/Pages responsibilities.

### Cloudflare Worker control proxy (for dashboard actions)

If your dashboard calls the Cloudflare Worker API, configure these Worker secrets/vars so Worker can proxy actions to your ELB-hosted Docker service:

- `CONTROL_API_BASE_URL`: Base URL for this service (for example `https://voice-api.example.com`).
- `CONTROL_API_TOKEN`: Optional token forwarded as bearer auth to `/control/calls/:call_id/*` and `/control/outbound/launch`.
- `CONTROL_API_TIMEOUT_MS`: Optional upstream timeout in milliseconds (default `8000`).
- Optional Cloudflare Access service token headers (if your ELB/API is protected by Access):
  - `CONTROL_API_ACCESS_CLIENT_ID`
  - `CONTROL_API_ACCESS_CLIENT_SECRET`

### Cloudflare Pages console (`cf-pages`)

The operator UI for this workflow is the static console in `cf-pages/`. It includes:
- live calls + transcript view
- outbound launch form (`to`, `template`, optional `callee_name`, objective note)
- recent launch status list
- prompt template CRUD/default management (including optional `opening_script` placeholders like `{{callee_name}}`)

Deploy `cf-pages` directly to Cloudflare Pages as a static directory (no build command required).

```bash
npx wrangler pages deploy cf-pages --project-name <your-pages-project>
```

### Enabling the transfer tool

1. **Set destination number**  
   Configure `HUMAN_AGENT_NUMBER` in E.164 format (for example `+14155550123`).
2. **Prompt the model**  
   Update `config/agent_prompt.md` to tell the AI when to call the `transfer_to_human` tool (for example: “If the caller asks for a person, call the `transfer_to_human` function.”).
3. **Twilio conference fallback (optional)**  
   If you migrate to a Twilio conference-based warm-transfer architecture, you can also provide conference metadata (`conferenceName`, `callToken`) and Twilio credentials to transfer by adding a participant to the conference.

## Run in Docker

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

## Cloudflare deployment surfaces

### Worker backend (`cf/`)

Deploy the Cloudflare Worker API from `cf/`:

```bash
npx --prefix cf wrangler deploy
```

Apply D1 migrations when the schema changes:

```bash
npx --prefix cf wrangler d1 migrations apply call_console
```

### Pages frontend (`cf-pages/`)

Deploy the static operator UI:

```bash
npx --prefix cf wrangler pages deploy cf-pages --project-name <your-pages-project>
```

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
