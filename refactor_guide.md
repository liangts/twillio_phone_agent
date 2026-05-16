下面是一份可以直接交给 Codex 的 Markdown refactor spec。里面我按 **一个 Cloudflare Worker 后端 + Workers Static Assets 前端 + 每通电话一个 Durable Object + D1 持久化** 来写，重点解决你现在的 **多号码、多 prompt、多实时通话管理** 问题。

---

# Realtime Call Console Refactor Spec

Last checked: **2026-05-14**

## 0. 背景和目标

当前系统已经可以：

1. 接 OpenAI Realtime SIP incoming call。
2. 将 server-side Realtime session 的实时 transcript 发到 Discord webhook。
3. 在现有管理界面中查看部分实时对话信息。
4. 配置 prompt、转接真人等功能。

这次 refactor 的目标不是重写业务，而是把现有架构整理成适合 **多号码、多 prompt route、多并发来电、多管理操作** 的结构。

最终采用：

```text
One Cloudflare Worker
  ├─ serves Admin Console static assets
  ├─ handles /openai/webhook
  ├─ handles /api/*
  ├─ handles /ws/*
  ├─ auth for admin console
  ├─ route resolver for phone numbers
  └─ dispatches live calls to CallDurableObject(call_id)

CallDurableObject(call_id)
  ├─ one DO per OpenAI call_id
  ├─ owns sideband WebSocket to OpenAI Realtime
  ├─ broadcasts live transcript to admin browser clients
  ├─ accepts admin commands: transfer, prompt patch, hangup
  ├─ writes final transcript turns and call events to D1
  └─ keeps call runtime state isolated per concurrent call

D1
  ├─ phone number configs
  ├─ prompt routes and prompt versions
  ├─ caller-specific overrides
  ├─ call history
  ├─ transcript turns
  └─ audit / call events

KV optional
  └─ read-heavy route config cache only
```

OpenAI Realtime Beta was deprecated and removed on **2026-05-12**, so this implementation must target the released GA Realtime API, not the old beta shape. OpenAI released Realtime 2, `gpt-realtime-2`, `gpt-realtime-translate`, and `gpt-realtime-whisper` on **2026-05-07**; this project should default to `gpt-realtime-2` for voice-agent calls but keep the model configurable per route. ([OpenAI 开发者][1])

---

## 1. Product requirements

### 1.1 Live calls

Admin console must show:

```text
- active calls
- called number
- caller number
- selected route / prompt
- call status
- live caller transcript
- live assistant transcript
- transfer state
- runtime prompt patches
- errors
```

### 1.2 Number-based and caller-based prompt routing

Support routing by:

```text
1. called_number + exact caller_number
2. called_number + caller group
3. called_number default
4. global default
```

Examples:

```text
Called number +18005550100:
  default prompt: sales agent

Called number +18005550100 and caller +14155551234:
  override prompt: VIP customer

Called number +18005550200:
  default prompt: support agent
```

### 1.3 One-click human transfer

Admin console must allow transferring any active call to:

```text
- route default transfer target
- admin's own phone number
- manually entered tel:+E164 number
- future SIP/WebRTC bridge endpoint
```

The transfer operation uses OpenAI Realtime Calls `refer`.

### 1.4 Persistent history

Admin console must show historical calls:

```text
- call list
- filters by date / called number / caller number / status / route
- transcript turns
- route and prompt version used
- prompt patches applied during call
- transfer events
- raw OpenAI event fragments when useful for debugging
```

### 1.5 Runtime prompt update

Admin can add context during an active call:

```text
"Caller is asking about Order #1234. Tell them it shipped yesterday and tracking is XYZ."
```

This should affect only the current call unless admin explicitly chooses to save it as a new route prompt version.

---

## 2. Key architecture decision

Use **one Worker backend**, not two.

Reason:

```text
- both OpenAI webhook and admin console need to dispatch to the same CallDO(call_id)
- auth is simpler in one Worker
- route resolver, DB bindings, env vars, and DO bindings stay in one deployable unit
- admin is the only actor viewing and controlling calls
```

Use one Worker with separate route groups:

```text
/openai/webhook       public OpenAI webhook endpoint, protected by OpenAI webhook signature
/api/*                admin API, protected by admin auth
/ws/*                 admin realtime WebSocket, protected by admin auth
/assets/* or /*       static admin console assets
```

Cloudflare Workers Static Assets supports deploying Worker code and static assets together, so a React/Vite admin console can be served from the same Worker while `/api/*` and `/ws/*` are handled by Worker logic. ([Cloudflare Docs][2])

---

## 3. Official API snapshot

### 3.1 OpenAI webhook

Create one OpenAI webhook endpoint in the OpenAI dashboard for the project. Subscribe to:

```text
realtime.call.incoming
```

OpenAI webhooks are configured per project; each endpoint has a public URL and one or more event types. OpenAI provides a signing secret for server-side verification. The Worker must verify signatures before accepting any action-triggering webhook. ([OpenAI 开发者][3])

OpenAI webhook requests include headers such as:

```text
webhook-id
webhook-timestamp
webhook-signature
```

The endpoint should respond quickly with `2xx`; OpenAI retries failed or slow deliveries with exponential backoff for up to 72 hours, and duplicate webhook deliveries can happen. Use `webhook-id` as an idempotency key. ([OpenAI 开发者][3])

If the official OpenAI SDK runs cleanly in the Cloudflare Workers runtime, use:

```ts
client.webhooks.unwrap(body, headers)
```

The official `unwrap` helper verifies the webhook signature and parses the payload in one step, and is available in the JavaScript/TypeScript SDK. If bundling/runtime compatibility becomes an issue, implement the signature verification manually according to the OpenAI Webhooks guide and keep tests for replay/timestamp/signature failure cases. ([OpenAI 开发者][4])

### 3.2 OpenAI Realtime SIP event

Incoming SIP call webhook payload includes:

```json
{
  "object": "event",
  "type": "realtime.call.incoming",
  "data": {
    "call_id": "some_unique_id",
    "sip_headers": [
      { "name": "From", "value": "sip:+142555512112@sip.example.com" },
      { "name": "To", "value": "sip:+18005551212@sip.example.com" },
      { "name": "Call-ID", "value": "03782086-4ce9-44bf-8b0d-4e303d2cc590" }
    ]
  }
}
```

Use `data.call_id` as the runtime identity for this call. Use SIP `To` as `called_number` and SIP `From` as `caller_number`. OpenAI’s SIP guide says the webhook can be accepted or rejected using the `call_id`, and accept config is where the realtime model, instructions, voice, tools, etc. are provided. ([OpenAI 开发者][5])

### 3.3 Current OpenAI call endpoints

Use these current endpoints:

```text
POST https://api.openai.com/v1/realtime/calls/{call_id}/accept
POST https://api.openai.com/v1/realtime/calls/{call_id}/reject
GET  wss://api.openai.com/v1/realtime?call_id={call_id}
POST https://api.openai.com/v1/realtime/calls/{call_id}/refer
POST https://api.openai.com/v1/realtime/calls/{call_id}/hangup
```

OpenAI’s SIP guide documents accept, reject, monitor over WebSocket, refer, and hangup for Realtime calls. The sideband WebSocket uses the same `call_id` and behaves like a normal Realtime API connection for sending client events and listening to server events. ([OpenAI 开发者][5])

### 3.4 Realtime model default

Default route config should use:

```text
gpt-realtime-2
```

But the model must be route-configurable:

```text
gpt-realtime-2
gpt-realtime-1.5
gpt-realtime
future realtime model ids
```

`gpt-realtime-2` is currently described by OpenAI as the state-of-the-art reasoning voice model for low-latency speech-to-speech applications, with stronger instruction following, tool calling, larger context, and configurable reasoning effort. Its model page lists text/audio input-output support, image input, `v1/realtime` support, 128k context window, and function calling support. ([OpenAI 开发者][6])

Use a conservative starting session config:

```json
{
  "type": "realtime",
  "model": "gpt-realtime-2",
  "output_modalities": ["audio"],
  "reasoning": {
    "effort": "low"
  },
  "audio": {
    "input": {
      "transcription": {
        "model": "gpt-realtime-whisper",
        "delay": "low"
      },
      "turn_detection": {
        "type": "semantic_vad"
      }
    },
    "output": {
      "voice": "marin"
    }
  },
  "instructions": "..."
}
```

Keep `reasoning.effort`, voice, transcription model, and VAD mode configurable per route. OpenAI’s Realtime 2 prompting guide recommends starting with low reasoning effort for most production voice agents and tuning based on task complexity, latency tolerance, and failure cost. ([OpenAI 开发者][6])

### 3.5 Cloudflare Workers WebSocket auth to OpenAI

OpenAI’s WebSocket guide says server-to-server WebSocket integrations normally authenticate with an `Authorization` header, but browser-like environments such as Deno and Cloudflare Workers can use the standard `WebSocket` interface with subprotocols including `realtime` and `openai-insecure-api-key.<API_KEY>`. Use this only inside the Worker/DO runtime; never expose it to browser code. ([OpenAI 开发者][7])

For CallDO sideband connection:

```ts
function openOpenAISideband(callId: string, env: Env): WebSocket {
  const protocols = [
    "realtime",
    `openai-insecure-api-key.${env.OPENAI_API_KEY}`,
  ];

  if (env.OPENAI_ORG_ID) {
    protocols.push(`openai-organization.${env.OPENAI_ORG_ID}`);
  }

  if (env.OPENAI_PROJECT_ID) {
    protocols.push(`openai-project.${env.OPENAI_PROJECT_ID}`);
  }

  const ws = new WebSocket(
    `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`,
    protocols
  );

  return ws;
}
```

### 3.6 Realtime transcript events

CallDO must handle at least these OpenAI server events:

```text
conversation.item.input_audio_transcription.delta
conversation.item.input_audio_transcription.completed
conversation.item.input_audio_transcription.failed

response.output_audio_transcript.delta
response.output_audio_transcript.done

conversation.item.done
response.created
response.done
session.created
session.updated
error
```

OpenAI’s server events reference defines incremental caller transcription as `conversation.item.input_audio_transcription.delta` and final caller transcription as `conversation.item.input_audio_transcription.completed`. It also notes input transcription is a separate ASR process and should be treated as guidance, not necessarily exactly what the model heard. ([OpenAI 开发者][8])

Assistant output transcript uses `response.output_audio_transcript.delta` for incremental text and `response.output_audio_transcript.done` for final text. ([OpenAI 开发者][8])

### 3.7 Runtime prompt update

Runtime prompt update is done by sending a Realtime client event over the OpenAI sideband WebSocket:

```json
{
  "type": "session.update",
  "session": {
    "type": "realtime",
    "instructions": "..."
  }
}
```

OpenAI’s Realtime conversations guide says `session.update` can update current session configuration, most session properties can be updated at any time, but `voice` cannot be changed after the model has responded with audio once. The same guide states the maximum duration of a Realtime session is 60 minutes. ([OpenAI 开发者][9])

### 3.8 Human transfer

Use:

```text
POST https://api.openai.com/v1/realtime/calls/{call_id}/refer
```

Example body:

```json
{
  "target_uri": "tel:+14155550123"
}
```

OpenAI’s SIP guide documents `refer` for active call transfer and says `target_uri` may be a `tel:+...` or `sip:...` URI placed into SIP `Refer-To`. ([OpenAI 开发者][5])

If the SIP provider is Twilio Elastic SIP Trunking, enable SIP REFER call transfer on the trunk. Twilio documents call transfer via SIP REFER, says transfers are enabled per trunk, and optional PSTN transfer must be enabled for telephone-number transfers. For PSTN transfer, Twilio supports either a trunk termination SIP URI or a `tel:+...` URI in `Refer-To`. ([Twilio][10])

---

## 4. Cloudflare platform decisions

### 4.1 One Worker + static assets

Use:

```text
Cloudflare Worker
  - src/index.ts
  - static assets binding for React/Vite console
  - D1 binding
  - Durable Object namespace binding
  - optional KV binding
```

Cloudflare Workers Static Assets lets a Worker deploy HTML/CSS/JS assets and Worker logic as a single integrated unit; the Worker can route `/api/*` to backend logic and fall through to `env.ASSETS.fetch(request)` for the frontend. ([Cloudflare Docs][2])

### 4.2 Durable Object per call_id

Use one `CallDO` per OpenAI `call_id`:

```ts
const id = env.CALL_DO.idFromName(callId);
const stub = env.CALL_DO.get(id);
```

Do **not** key CallDO by phone number. Multiple callers can call the same number concurrently.

Cloudflare recommends modeling Durable Objects around the “atom” of coordination, such as one chat room, game session, or document; using a single global Durable Object for all traffic is an anti-pattern because it becomes a bottleneck. Here the atom is one live call, so `call_id` is the DO key. ([Cloudflare Docs][11])

### 4.3 Durable Objects for realtime WebSockets

CallDO must coordinate:

```text
- one OpenAI sideband WebSocket
- zero or more admin browser WebSockets
- live transcript state
- call commands
- debounced persistence
```

Cloudflare documents Durable Objects as appropriate for stateful coordination, strong consistency, and persistent connections; DOs can act as WebSocket servers and can also use WebSockets as a client to connect to other servers. ([Cloudflare Docs][11])

### 4.4 D1 as source of truth

Use D1 for relational configuration and history:

```text
- phone numbers
- routes
- prompt versions
- caller groups
- calls
- transcript turns
- events
```

D1 is Cloudflare’s managed serverless SQL database with SQLite semantics, queryable from Workers and Pages. ([Cloudflare Docs][12])

### 4.5 KV optional cache

KV is optional and should not be the source of truth for route configs. Use KV only for read-heavy cache:

```text
route_config:v1:{called_number}
route_config:v1:{called_number}:{caller_number}
```

Workers KV is suitable for user configuration data, routing data, A/B configs, auth tokens, and read-heavy workloads. ([Cloudflare Docs][13])

### 4.6 Admin auth

Preferred: protect the admin console with Cloudflare Access.

Cloudflare Access acts as an identity-aware proxy in front of a web app and checks each request against Access policies before allowing it through. It can protect public-hostname self-hosted apps and enforce SSO / MFA policies. ([Cloudflare Docs][14])

Implementation options:

```text
Option A: Cloudflare Access in front of entire console hostname
  - recommended
  - Worker trusts Access headers/JWT after validating token

Option B: Worker-native session auth
  - username/password or magic link
  - signed HttpOnly cookie
  - simpler local development, more code to maintain
```

For MVP, use Cloudflare Access if already available. The Worker should still treat `/openai/webhook` separately because OpenAI webhook must be publicly reachable and protected by OpenAI webhook signature, not admin login.

---

## 5. Target request flow

### 5.1 Inbound call

```text
Caller
  → SIP provider / trunk
  → OpenAI SIP Realtime
  → POST /openai/webhook realtime.call.incoming
  → Worker verifies webhook
  → Worker extracts call_id, From, To
  → Worker resolveRoute(called_number, caller_number)
  → Worker creates calls row
  → Worker dispatches CallDO(call_id).start(...)
  → CallDO POST accept call to OpenAI
  → CallDO opens sideband WebSocket
  → CallDO broadcasts live events to admin viewers
```

### 5.2 Admin watches live call

```text
Admin browser
  → GET /api/calls/active
  → sees active call list
  → opens call detail
  → WSS /ws/calls/{call_id}
  → Worker auth check
  → Worker dispatches WebSocket to CallDO(call_id)
  → CallDO sends current snapshot
  → CallDO broadcasts deltas and final turns
```

### 5.3 Admin transfers call

```text
Admin browser
  → POST /api/calls/{call_id}/transfer
  → Worker auth check
  → Worker validates target_uri
  → Worker dispatches CallDO(call_id).transfer(target_uri)
  → CallDO POST /realtime/calls/{call_id}/refer
  → CallDO writes call_event
  → CallDO broadcasts transfer status
```

### 5.4 Admin updates current prompt

```text
Admin browser
  → POST /api/calls/{call_id}/instructions
  → Worker auth check
  → Worker validates patch
  → Worker dispatches CallDO(call_id).updateInstructions(...)
  → CallDO sends session.update over OpenAI sideband WS
  → CallDO writes call_event
  → CallDO broadcasts updated runtime instruction state
```

---

## 6. Repository structure

Suggested:

```text
/
  package.json
  wrangler.jsonc
  migrations/
    0001_initial.sql
    0002_indexes.sql
  src/
    index.ts
    env.ts

    routes/
      openaiWebhook.ts
      adminApi.ts
      adminWs.ts
      assets.ts

    auth/
      adminAuth.ts
      openaiWebhookVerify.ts

    openai/
      calls.ts
      realtimeEvents.ts
      websocket.ts
      sessionConfig.ts

    call/
      CallDO.ts
      callState.ts
      transcript.ts
      callCommands.ts

    routing/
      routeResolver.ts
      phone.ts
      promptCompiler.ts

    db/
      schema.ts
      callsRepo.ts
      routesRepo.ts
      eventsRepo.ts

    shared/
      types.ts
      json.ts
      errors.ts
      ids.ts

  web/
    src/
      main.tsx
      App.tsx
      api.ts
      pages/
        ActiveCalls.tsx
        CallDetail.tsx
        CallHistory.tsx
        NumberRoutes.tsx
        PromptEditor.tsx
        Settings.tsx
      components/
        TranscriptView.tsx
        TransferButton.tsx
        PromptPatchBox.tsx
```

---

## 7. Wrangler bindings

Example `wrangler.jsonc`:

```json
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "realtime-call-console",
  "main": "src/index.ts",
  "compatibility_date": "2026-05-14",
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS"
  },
  "durable_objects": {
    "bindings": [
      {
        "name": "CALL_DO",
        "class_name": "CallDO"
      }
    ]
  },
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": ["CallDO"]
    }
  ],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "realtime_call_console",
      "database_id": "REPLACE_ME"
    }
  ],
  "kv_namespaces": [
    {
      "binding": "CONFIG_CACHE",
      "id": "REPLACE_ME"
    }
  ]
}
```

Secrets:

```text
OPENAI_API_KEY
OPENAI_WEBHOOK_SECRET
OPENAI_ORG_ID optional
OPENAI_PROJECT_ID optional
ADMIN_SESSION_SECRET optional if not using Access only
DEFAULT_TRANSFER_TARGET_URI
```

---

## 8. Data model

### 8.1 Phone numbers

```sql
CREATE TABLE phone_numbers (
  id TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  default_route_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

### 8.2 Caller groups

```sql
CREATE TABLE caller_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE caller_group_members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  caller_number TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(group_id, caller_number),
  FOREIGN KEY(group_id) REFERENCES caller_groups(id)
);
```

### 8.3 Prompt routes

```sql
CREATE TABLE prompt_routes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,

  -- match conditions
  called_number TEXT,
  caller_number TEXT,
  caller_group_id TEXT,

  -- priority: lower number wins
  priority INTEGER NOT NULL DEFAULT 100,

  -- config
  model TEXT NOT NULL DEFAULT 'gpt-realtime-2',
  voice TEXT,
  reasoning_effort TEXT DEFAULT 'low',
  transcription_model TEXT DEFAULT 'gpt-realtime-whisper',
  transcription_delay TEXT DEFAULT 'low',
  turn_detection_type TEXT DEFAULT 'semantic_vad',

  prompt_template TEXT NOT NULL,
  transfer_target_uri TEXT,

  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  FOREIGN KEY(caller_group_id) REFERENCES caller_groups(id)
);
```

### 8.4 Prompt versions

```sql
CREATE TABLE prompt_versions (
  id TEXT PRIMARY KEY,
  route_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  prompt_template TEXT NOT NULL,
  changed_by TEXT,
  change_note TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(route_id, version),
  FOREIGN KEY(route_id) REFERENCES prompt_routes(id)
);
```

### 8.5 Calls

```sql
CREATE TABLE calls (
  call_id TEXT PRIMARY KEY,
  openai_call_id TEXT NOT NULL,

  called_number TEXT,
  caller_number TEXT,
  sip_call_id TEXT,

  route_id TEXT,
  prompt_version_id TEXT,

  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  accepted_at TEXT,
  ended_at TEXT,

  transfer_target_uri TEXT,
  transferred_at TEXT,

  runtime_instructions TEXT,
  summary TEXT,

  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  FOREIGN KEY(route_id) REFERENCES prompt_routes(id),
  FOREIGN KEY(prompt_version_id) REFERENCES prompt_versions(id)
);
```

Recommended statuses:

```text
new
accepting
accepted
sideband_connecting
active
transferring
transferred
hanging_up
ended
rejected
failed
```

### 8.6 Call transcript turns

```sql
CREATE TABLE call_transcript_turns (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,

  role TEXT NOT NULL, -- caller | assistant | system | admin
  item_id TEXT,
  response_id TEXT,

  text TEXT NOT NULL,
  is_final INTEGER NOT NULL DEFAULT 1,

  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,

  raw_json TEXT,

  FOREIGN KEY(call_id) REFERENCES calls(call_id)
);
```

### 8.7 Call events

```sql
CREATE TABLE call_events (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,

  event_type TEXT NOT NULL,
  actor_type TEXT, -- openai | admin | system
  actor_id TEXT,

  role TEXT,
  text TEXT,
  raw_json TEXT,

  created_at TEXT NOT NULL,

  FOREIGN KEY(call_id) REFERENCES calls(call_id)
);
```

### 8.8 Webhook idempotency

```sql
CREATE TABLE webhook_deliveries (
  webhook_id TEXT PRIMARY KEY,
  event_id TEXT,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  status TEXT NOT NULL,
  raw_json TEXT
);
```

### 8.9 Indexes

```sql
CREATE INDEX idx_calls_started_at ON calls(started_at DESC);
CREATE INDEX idx_calls_called_number ON calls(called_number);
CREATE INDEX idx_calls_caller_number ON calls(caller_number);
CREATE INDEX idx_calls_status ON calls(status);
CREATE INDEX idx_call_transcript_turns_call_id ON call_transcript_turns(call_id, created_at);
CREATE INDEX idx_call_events_call_id ON call_events(call_id, created_at);
CREATE INDEX idx_prompt_routes_called_number ON prompt_routes(called_number, enabled, priority);
CREATE INDEX idx_prompt_routes_caller_number ON prompt_routes(caller_number);
```

---

## 9. Route resolver

Create:

```ts
export type ResolvedRoute = {
  routeId: string;
  promptVersionId?: string;
  calledNumber: string;
  callerNumber?: string;
  model: string;
  voice?: string;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  transcriptionModel?: string;
  transcriptionDelay?: "minimal" | "low" | "medium" | "high" | "xhigh";
  turnDetectionType?: "server_vad" | "semantic_vad" | null;
  promptTemplate: string;
  compiledInstructions: string;
  transferTargetUri?: string;
};
```

Resolution algorithm:

```text
Input:
  called_number
  caller_number
  sip_headers

Steps:
  1. Normalize called_number and caller_number to E.164 when possible.
  2. Try exact called_number + exact caller_number route.
  3. Try exact called_number + caller_group membership.
  4. Try exact called_number default route.
  5. Try global default route where called_number is null.
  6. If no route exists, reject call with SIP status 486 or configured fallback.
```

SQL approach:

```sql
-- Candidate routes for exact caller and called number.
SELECT *
FROM prompt_routes
WHERE enabled = 1
  AND called_number = ?
  AND caller_number = ?
ORDER BY priority ASC
LIMIT 1;
```

Then caller group:

```sql
SELECT pr.*
FROM prompt_routes pr
JOIN caller_group_members cgm ON cgm.group_id = pr.caller_group_id
WHERE pr.enabled = 1
  AND pr.called_number = ?
  AND cgm.caller_number = ?
ORDER BY pr.priority ASC
LIMIT 1;
```

Then called-number default:

```sql
SELECT *
FROM prompt_routes
WHERE enabled = 1
  AND called_number = ?
  AND caller_number IS NULL
  AND caller_group_id IS NULL
ORDER BY priority ASC
LIMIT 1;
```

Then global default:

```sql
SELECT *
FROM prompt_routes
WHERE enabled = 1
  AND called_number IS NULL
  AND caller_number IS NULL
  AND caller_group_id IS NULL
ORDER BY priority ASC
LIMIT 1;
```

Important: downstream code should not keep branching on phone numbers. It should only use:

```text
call_id
route_id
ResolvedRoute
```

---

## 10. Prompt compilation

Prompt template should support variables:

```text
{{called_number}}
{{caller_number}}
{{route_name}}
{{current_date}}
{{business_name}}
{{transfer_target_uri}}
```

Example final instruction structure:

```text
# Role and Objective
{{route_prompt}}

# Call Context
- Called number: {{called_number}}
- Caller number: {{caller_number}}
- Route: {{route_name}}
- Current date: {{current_date}}

# Escalation
If the caller asks for a human, politely say you will transfer them now, then call the transfer tool or emit the configured escalation signal.
The configured transfer target is {{transfer_target_uri}}.

# Runtime Notes
{{runtime_instructions}}
```

Do not over-prompt. OpenAI’s Realtime 2 prompting guide recommends concise, labeled sections and starting simple, adding instructions only after failures in testing. ([OpenAI 开发者][6])

---

## 11. CallDO design

### 11.1 Responsibilities

`CallDO(call_id)` owns all live state for one call:

```text
- call_id
- route
- call status
- OpenAI sideband WebSocket
- admin viewer sockets
- transcript delta buffers
- final transcript turns
- runtime instruction patches
- transfer / hangup state
- retry state
```

### 11.2 State shape

```ts
type CallStatus =
  | "new"
  | "accepting"
  | "accepted"
  | "sideband_connecting"
  | "active"
  | "transferring"
  | "transferred"
  | "hanging_up"
  | "ended"
  | "rejected"
  | "failed";

type LiveTurnBuffer = {
  role: "caller" | "assistant";
  itemId?: string;
  responseId?: string;
  text: string;
  lastDeltaAt: number;
};

type CallRuntimeState = {
  callId: string;
  calledNumber?: string;
  callerNumber?: string;
  sipCallId?: string;

  status: CallStatus;
  routeId?: string;
  promptVersionId?: string;

  startedAt: string;
  acceptedAt?: string;
  endedAt?: string;

  runtimeInstructions?: string;
  transferTargetUri?: string;

  callerBuffers: Record<string, LiveTurnBuffer>;
  assistantBuffers: Record<string, LiveTurnBuffer>;

  lastError?: string;
};
```

### 11.3 DO methods

Expose RPC-like methods through internal `fetch` or typed Worker/DO RPC:

```ts
class CallDO {
  async start(input: StartCallInput): Promise<StartCallResult>;
  async attachViewer(request: Request): Promise<Response>;
  async transfer(input: TransferInput): Promise<TransferResult>;
  async updateInstructions(input: UpdateInstructionsInput): Promise<UpdateInstructionsResult>;
  async hangup(input: HangupInput): Promise<HangupResult>;
  async snapshot(): Promise<CallSnapshot>;
}
```

If using `fetch` routes internally:

```text
POST /internal/calls/{call_id}/start
GET  /internal/calls/{call_id}/ws
POST /internal/calls/{call_id}/transfer
POST /internal/calls/{call_id}/instructions
POST /internal/calls/{call_id}/hangup
GET  /internal/calls/{call_id}/snapshot
```

### 11.4 Idempotent start

`start()` must be idempotent:

```text
If status is new:
  accept call and open sideband

If status is accepting/accepted/active:
  return existing state

If status is transferred/ended/rejected/failed:
  return terminal state
```

This protects against OpenAI webhook duplicate delivery.

---

## 12. OpenAI accept call

`CallDO.start()` should perform accept.

Request:

```text
POST https://api.openai.com/v1/realtime/calls/{call_id}/accept
Authorization: Bearer $OPENAI_API_KEY
Content-Type: application/json
```

Body:

```json
{
  "type": "realtime",
  "model": "gpt-realtime-2",
  "output_modalities": ["audio"],
  "reasoning": {
    "effort": "low"
  },
  "audio": {
    "input": {
      "transcription": {
        "model": "gpt-realtime-whisper",
        "delay": "low"
      },
      "turn_detection": {
        "type": "semantic_vad"
      }
    },
    "output": {
      "voice": "marin"
    }
  },
  "instructions": "COMPILED_PROMPT"
}
```

OpenAI’s accept endpoint accepts an incoming SIP call and configures the realtime session that will handle it. The SIP guide says accept should include the call id from the webhook and session configuration such as model, voice, tools, or instructions. ([OpenAI 开发者][15])

### 12.1 If no route found

Reject call:

```text
POST https://api.openai.com/v1/realtime/calls/{call_id}/reject
```

Body:

```json
{
  "status_code": 486
}
```

OpenAI’s SIP guide documents reject with optional SIP status code such as `486`, and defaults to `603 Decline` if no status code is supplied. ([OpenAI 开发者][5])

---

## 13. OpenAI sideband WebSocket

After accept succeeds, CallDO opens sideband:

```text
wss://api.openai.com/v1/realtime?call_id={call_id}
```

OpenAI documents that after accepting a SIP call, your application server can open a WebSocket using the `call_id`; the WebSocket lives for the SIP call and can monitor, update instructions dynamically, and respond to tool calls. ([OpenAI 开发者][16])

### 13.1 Cloudflare-compatible connection code

```ts
private connectOpenAISideband() {
  const protocols = [
    "realtime",
    `openai-insecure-api-key.${this.env.OPENAI_API_KEY}`,
  ];

  if (this.env.OPENAI_ORG_ID) {
    protocols.push(`openai-organization.${this.env.OPENAI_ORG_ID}`);
  }

  if (this.env.OPENAI_PROJECT_ID) {
    protocols.push(`openai-project.${this.env.OPENAI_PROJECT_ID}`);
  }

  const ws = new WebSocket(
    `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(this.state.callId)}`,
    protocols
  );

  ws.addEventListener("open", () => {
    this.setStatus("active");
    this.broadcast({ type: "openai.connected" });
  });

  ws.addEventListener("message", (event) => {
    this.handleOpenAIEvent(JSON.parse(String(event.data)));
  });

  ws.addEventListener("close", () => {
    this.broadcast({ type: "openai.closed" });
    this.markEndedIfNeeded();
  });

  ws.addEventListener("error", (event) => {
    this.recordError("openai_ws_error", event);
  });

  this.openaiWs = ws;
}
```

Important: despite the subprotocol name `openai-insecure-api-key`, this key is used only in Worker/DO server-side code and must never be sent to the admin browser.

---

## 14. Transcript handling

### 14.1 Delta events

For delta events:

```text
- append to in-memory buffer
- broadcast to admin viewers immediately
- do not write every delta to D1
```

Events:

```text
conversation.item.input_audio_transcription.delta
response.output_audio_transcript.delta
```

Broadcast shape:

```json
{
  "type": "transcript.delta",
  "call_id": "call_...",
  "role": "caller",
  "item_id": "item_...",
  "delta": "hello",
  "text_so_far": "hello",
  "ts": "2026-05-14T..."
}
```

### 14.2 Final events

For final events:

```text
- upsert final transcript turn to D1
- clear buffer
- broadcast final turn
```

Events:

```text
conversation.item.input_audio_transcription.completed
response.output_audio_transcript.done
conversation.item.done
```

Broadcast shape:

```json
{
  "type": "transcript.final",
  "call_id": "call_...",
  "role": "assistant",
  "item_id": "item_...",
  "response_id": "resp_...",
  "text": "Hello, how can I help you today?",
  "ts": "2026-05-14T..."
}
```

### 14.3 Persistence policy

Use this persistence policy:

```text
delta events:
  broadcast only

completed/done/final events:
  write call_transcript_turns

major lifecycle events:
  write call_events

raw OpenAI errors:
  write call_events.raw_json

call ended:
  update calls.status, calls.ended_at
```

This keeps D1 write volume manageable while preserving useful history.

---

## 15. Admin API routes

All `/api/*` routes require admin auth.

### 15.1 Active calls

```text
GET /api/calls/active
```

Response:

```json
{
  "calls": [
    {
      "call_id": "call_...",
      "called_number": "+18005550100",
      "caller_number": "+14155551234",
      "status": "active",
      "route_id": "route_sales",
      "route_name": "Sales Default",
      "started_at": "2026-05-14T..."
    }
  ]
}
```

Implementation:

```text
- query D1 for calls where status in active-ish states
- optionally ask each CallDO for fresh snapshot if detail needed
```

### 15.2 Call detail

```text
GET /api/calls/{call_id}
```

Return:

```text
- call row
- route row
- prompt version
- transcript turns
- events
```

### 15.3 History

```text
GET /api/calls?from=&to=&called_number=&caller_number=&route_id=&status=
```

Return paginated list.

### 15.4 Transfer

```text
POST /api/calls/{call_id}/transfer
```

Body:

```json
{
  "target_uri": "tel:+14155550123",
  "reason": "admin_manual_transfer"
}
```

Worker validates:

```text
- target_uri starts with tel:+ or sip:
- admin is authorized
- call exists
- call is active or accepted
```

Then dispatches to CallDO.

### 15.5 Runtime instructions

```text
POST /api/calls/{call_id}/instructions
```

Body:

```json
{
  "mode": "append",
  "text": "Caller is a VIP. Offer priority support.",
  "save_as_default": false
}
```

Modes:

```text
append      append to runtime notes for current call
replace     replace runtime notes for current call
```

If `save_as_default` is true, also create a new prompt version or update route after explicit admin UI confirmation.

### 15.6 Hangup

```text
POST /api/calls/{call_id}/hangup
```

CallDO calls:

```text
POST https://api.openai.com/v1/realtime/calls/{call_id}/hangup
```

OpenAI’s SIP guide documents hangup for ending SIP and WebRTC realtime sessions. ([OpenAI 开发者][5])

### 15.7 Number and route management

```text
GET    /api/phone-numbers
POST   /api/phone-numbers
PATCH  /api/phone-numbers/{id}

GET    /api/routes
POST   /api/routes
PATCH  /api/routes/{id}
DELETE /api/routes/{id}

GET    /api/routes/{id}/versions
POST   /api/routes/{id}/versions
```

Routes must support:

```text
- called_number
- caller_number
- caller_group_id
- priority
- prompt_template
- model
- voice
- reasoning_effort
- transcription_model
- transcription_delay
- transfer_target_uri
- enabled
```

---

## 16. Admin WebSocket protocol

### 16.1 Connect

Browser:

```ts
const ws = new WebSocket(`wss://console.example.com/ws/calls/${callId}`);
```

Worker:

```text
- validate admin auth
- get CallDO by call_id
- forward upgrade request to CallDO.attachViewer()
```

### 16.2 Server → browser messages

Initial snapshot:

```json
{
  "type": "call.snapshot",
  "call": {
    "call_id": "call_...",
    "status": "active",
    "called_number": "+18005550100",
    "caller_number": "+14155551234",
    "route_id": "route_sales",
    "runtime_instructions": "..."
  },
  "transcript": []
}
```

Delta:

```json
{
  "type": "transcript.delta",
  "role": "caller",
  "item_id": "item_...",
  "delta": "I need",
  "text_so_far": "I need"
}
```

Final:

```json
{
  "type": "transcript.final",
  "role": "caller",
  "item_id": "item_...",
  "text": "I need help with my order."
}
```

Status:

```json
{
  "type": "call.status",
  "status": "transferring"
}
```

Error:

```json
{
  "type": "call.error",
  "message": "OpenAI refer failed",
  "details": {}
}
```

### 16.3 Browser → server messages

Optional; admin actions can also be HTTP POSTs. If using WebSocket commands:

```json
{
  "type": "admin.transfer",
  "target_uri": "tel:+14155550123"
}
```

```json
{
  "type": "admin.instructions.append",
  "text": "Customer is asking about the refund policy."
}
```

Prefer HTTP POST for actions that change state because it is easier to auth, audit, retry, and test.

---

## 17. Transfer implementation

CallDO method:

```ts
async transfer(input: {
  targetUri: string;
  reason?: string;
  adminId?: string;
}) {
  if (!this.isTransferable()) {
    return { ok: false, error: "call_not_transferable" };
  }

  this.setStatus("transferring");

  await this.recordEvent({
    event_type: "admin.transfer.requested",
    actor_type: "admin",
    actor_id: input.adminId,
    raw_json: JSON.stringify(input),
  });

  const res = await fetch(
    `https://api.openai.com/v1/realtime/calls/${encodeURIComponent(this.state.callId)}/refer`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${this.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        target_uri: input.targetUri,
      }),
    }
  );

  if (!res.ok) {
    const body = await res.text();
    this.setStatus("active");
    await this.recordEvent({
      event_type: "admin.transfer.failed",
      actor_type: "system",
      text: body,
    });
    this.broadcast({ type: "call.transfer.failed", body });
    return { ok: false, error: "openai_refer_failed", body };
  }

  this.setStatus("transferred");
  await this.recordEvent({
    event_type: "admin.transfer.completed",
    actor_type: "admin",
    actor_id: input.adminId,
    raw_json: JSON.stringify({ target_uri: input.targetUri }),
  });

  this.broadcast({
    type: "call.transfer.completed",
    target_uri: input.targetUri,
  });

  return { ok: true };
}
```

Validation:

```ts
function isValidTargetUri(uri: string): boolean {
  return /^tel:\+\d{8,15}$/.test(uri) || /^sip:[^@\s]+@[^@\s]+$/.test(uri);
}
```

---

## 18. Runtime prompt update implementation

CallDO should maintain:

```text
base compiled instructions
runtime instruction patches
effective instructions
```

Example:

```ts
function buildEffectiveInstructions(base: string, runtimePatch?: string) {
  if (!runtimePatch?.trim()) return base;

  return `${base}

# Runtime Context Added By Admin
${runtimePatch.trim()}
`;
}
```

Send session update:

```ts
async updateInstructions(input: {
  text: string;
  mode: "append" | "replace";
  adminId?: string;
}) {
  const nextRuntimeInstructions =
    input.mode === "replace"
      ? input.text
      : [this.state.runtimeInstructions, input.text].filter(Boolean).join("\n\n");

  const effectiveInstructions = buildEffectiveInstructions(
    this.baseInstructions,
    nextRuntimeInstructions
  );

  this.openaiWs?.send(JSON.stringify({
    type: "session.update",
    session: {
      type: "realtime",
      instructions: effectiveInstructions,
    },
  }));

  this.state.runtimeInstructions = nextRuntimeInstructions;

  await this.recordEvent({
    event_type: "admin.instructions.updated",
    actor_type: "admin",
    actor_id: input.adminId,
    text: input.text,
  });

  this.broadcast({
    type: "call.instructions.updated",
    runtime_instructions: nextRuntimeInstructions,
  });
}
```

Do not change voice mid-call after assistant audio has started. The UI can disable voice changes for active calls.

---

## 19. Admin console UI

### 19.1 Pages

```text
/active
  active calls table

/calls/:call_id
  live call detail and transcript

/history
  historical call list

/history/:call_id
  historical transcript and events

/numbers
  phone number management

/routes
  prompt route management

/routes/:route_id
  prompt editor, versions, transfer settings

/settings
  default transfer target, model defaults, auth/debug settings
```

### 19.2 Active calls table columns

```text
Status
Called Number
Caller Number
Route
Started At
Duration
Actions: View, Transfer, Hangup
```

### 19.3 Live call detail

```text
Header:
  call_id
  status
  called_number
  caller_number
  route
  started_at
  transfer target

Main:
  live transcript

Right panel:
  route prompt summary
  runtime instruction patches
  transfer controls
  hangup button
  raw events toggle
```

### 19.4 Route editor

Fields:

```text
Name
Enabled
Called number
Caller number exact match
Caller group
Priority
Model
Reasoning effort
Voice
Transcription model
Transcription delay
Transfer target URI
Prompt template
```

Buttons:

```text
Save draft
Save new version
Set active
Test compile prompt
```

---

## 20. Security requirements

### 20.1 OpenAI webhook

```text
- verify OpenAI signature
- reject invalid signatures
- dedupe webhook-id
- parse only expected event types
- respond 2xx quickly after dispatch / idempotent processing
```

### 20.2 Admin routes

```text
- require admin auth for /api/* and /ws/*
- do not expose OPENAI_API_KEY to browser
- log admin actions into call_events
- validate transfer target_uri strictly
- avoid allowing arbitrary open redirect / arbitrary URL fetch from target_uri
```

### 20.3 Secrets

```text
- OPENAI_API_KEY only in Worker/DO env
- OPENAI_WEBHOOK_SECRET only in Worker env
- no API key in frontend bundle
- no API key in D1
- no API key in browser WebSocket messages
```

### 20.4 CORS

Since console and API are same Worker/hostname, prefer no broad CORS. If separate hostname is introduced later, allowlist only the console origin.

---

## 21. Error handling

### 21.1 Webhook failure

If route resolver fails:

```text
- reject call
- write calls row with status rejected if possible
- write call_event route_resolution_failed
```

If D1 insert fails before accept:

```text
- reject call with 486 or configured fallback
- return 2xx only if failure was handled
```

### 21.2 OpenAI accept failure

```text
- set call status failed
- write call_event openai.accept.failed
- broadcast if any viewer exists
```

### 21.3 Sideband failure

```text
- record error
- attempt reconnect if call is still active and failure is transient
- do not create a second CallDO
```

Reconnect should use same:

```text
wss://api.openai.com/v1/realtime?call_id={call_id}
```

### 21.4 Duplicate webhook

```text
- if webhook_id already processed, return 200
- if call_id already active, do not accept again
- return current call state
```

---

## 22. Testing plan

### 22.1 Unit tests

```text
routeResolver.test.ts
  - exact called + caller wins
  - caller group match
  - called number default
  - global default
  - disabled routes ignored
  - priority ordering
  - malformed phone normalization

promptCompiler.test.ts
  - variable substitution
  - runtime patch append
  - prompt version pinned

phone.test.ts
  - E.164 extraction from SIP URI
  - From / To header parsing
```

### 22.2 Worker route tests

```text
openaiWebhook.test.ts
  - invalid signature rejected
  - duplicate webhook-id deduped
  - unknown event ignored
  - realtime.call.incoming dispatches CallDO

adminApi.test.ts
  - unauthenticated rejected
  - transfer validates target_uri
  - runtime instructions write event
```

### 22.3 CallDO tests

```text
CallDO.start
  - accepts once
  - duplicate start no-op
  - sideband connects

CallDO.transcript
  - caller delta buffers
  - caller completed writes final turn
  - assistant delta buffers
  - assistant done writes final turn

CallDO.transfer
  - active call refers successfully
  - failed refer restores active status

CallDO.updateInstructions
  - appends runtime patch
  - sends session.update
  - writes call_event
```

Cloudflare’s Durable Objects docs recommend testing DOs with `@cloudflare/vitest-pool-workers` and planning class migrations. ([Cloudflare Docs][11])

### 22.4 Manual end-to-end tests

```text
1. Call number A.
   Expected: route A selected, prompt A used, transcript visible.

2. Call number B.
   Expected: route B selected, prompt B used.

3. Simultaneously call number A twice.
   Expected: two different call_id values, two CallDO instances, no transcript mixing.

4. Call number A from VIP caller.
   Expected: caller-specific route overrides default.

5. Press Transfer to Me.
   Expected: OpenAI refer called with tel:+..., call status transferred.

6. Add runtime prompt patch.
   Expected: session.update sent and assistant behavior changes.

7. End call.
   Expected: D1 history has call row, transcript turns, events.
```

---

## 23. Acceptance criteria

Refactor is complete when:

```text
- One Worker serves admin console and handles /openai/webhook, /api/*, /ws/*
- OpenAI webhook signature verification exists
- webhook-id idempotency exists
- route resolver supports called number and caller number overrides
- D1 stores phone numbers, routes, prompt versions, calls, transcript turns, events
- each call_id maps to one independent CallDO
- simultaneous calls to the same number do not share runtime state
- CallDO accepts call with route-specific prompt
- CallDO opens OpenAI sideband WebSocket using call_id
- live caller and assistant transcript appears in console
- final transcript persists to D1
- admin can transfer active call to tel:+...
- admin can append runtime instructions to active call
- history page shows past calls and transcripts
- no OpenAI API key is exposed to browser bundle
```

---

## 24. Implementation sequence for Codex

### Phase 1: Project skeleton

```text
- create Worker + React/Vite static assets setup
- add D1 binding
- add Durable Object binding
- add env typing
- add basic router
- serve frontend fallback from ASSETS
```

### Phase 2: Database

```text
- add migrations
- implement repositories
- seed one global default route
- seed one phone number
```

### Phase 3: Route resolver

```text
- implement SIP header parser
- implement phone normalization
- implement resolveRoute()
- add tests
```

### Phase 4: OpenAI webhook

```text
- implement /openai/webhook
- verify signature
- dedupe webhook-id
- parse realtime.call.incoming
- create call row
- dispatch CallDO.start()
```

### Phase 5: CallDO

```text
- implement state machine
- implement accept
- implement sideband WebSocket
- implement transcript event handling
- implement viewer WebSocket
- implement persistence
```

### Phase 6: Admin API

```text
- active calls
- call detail
- call history
- number CRUD
- route CRUD
- transfer
- runtime instructions
- hangup
```

### Phase 7: Frontend

```text
- ActiveCalls page
- CallDetail live transcript
- Transfer button
- Runtime prompt patch box
- History
- Number route management
- Prompt route editor
```

### Phase 8: Hardening

```text
- auth
- validation
- tests
- error UI
- logging
- retry / reconnect behavior
- deploy docs
```

---

## 25. Important implementation notes

### 25.1 Do not key live state by phone number

Wrong:

```ts
env.CALL_DO.idFromName(calledNumber)
```

Correct:

```ts
env.CALL_DO.idFromName(callId)
```

Phone numbers decide routing. `call_id` decides live state.

### 25.2 Do not write every delta to D1

Wrong:

```text
every transcript delta → D1 insert
```

Correct:

```text
delta → broadcast
final turn → D1 insert
important lifecycle event → D1 insert
```

### 25.3 Do not expose OpenAI API key to browser

The admin browser connects only to your Worker:

```text
Browser → Worker /ws/calls/{call_id}
```

Only CallDO connects to OpenAI:

```text
CallDO → OpenAI Realtime sideband WebSocket
```

### 25.4 Do not merge config and runtime state

Separate:

```text
prompt_routes / phone_numbers:
  long-lived configuration

calls / call_events / transcript:
  per-call historical data

CallDO memory:
  current live state
```

### 25.5 Runtime prompt patch is not the same as route prompt edit

UI must distinguish:

```text
Apply to this call only
Save as new default prompt version
```

Default behavior should be **apply to current call only**.

---

## 26. Final architecture diagram

```text
                                  ┌──────────────────────────────┐
                                  │        Admin Browser          │
                                  │ React/Vite console            │
                                  └──────────────┬───────────────┘
                                                 │ HTTPS / WSS
                                                 ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                         Cloudflare Worker                                  │
│                                                                            │
│  Static Assets                                                              │
│    └─ serves admin console                                                  │
│                                                                            │
│  /openai/webhook                                                            │
│    ├─ verify OpenAI webhook signature                                       │
│    ├─ dedupe webhook-id                                                     │
│    ├─ parse call_id, From, To                                                │
│    ├─ resolve route from D1/KV                                               │
│    └─ dispatch CallDO(call_id).start                                         │
│                                                                            │
│  /api/*                                                                     │
│    ├─ admin auth                                                             │
│    ├─ number and route CRUD                                                  │
│    ├─ history queries                                                        │
│    ├─ transfer command                                                       │
│    └─ runtime prompt update command                                          │
│                                                                            │
│  /ws/calls/{call_id}                                                        │
│    ├─ admin auth                                                             │
│    └─ attach browser socket to CallDO(call_id)                               │
└──────────────────────┬───────────────────────────────┬─────────────────────┘
                       │                               │
                       ▼                               ▼
              ┌────────────────┐               ┌────────────────────┐
              │       D1        │               │   CONFIG_CACHE KV   │
              │ config/history  │               │ optional route cache│
              └────────────────┘               └────────────────────┘
                       │
                       ▼
              ┌─────────────────────────────┐
              │     CallDO(call_id)          │
              │                              │
              │ - one per live call          │
              │ - OpenAI sideband WS         │
              │ - admin viewer sockets       │
              │ - transcript buffers         │
              │ - transfer/hangup/session    │
              │ - final turn persistence     │
              └──────────────┬──────────────┘
                             │
                             ▼
              ┌─────────────────────────────┐
              │ OpenAI Realtime SIP Session  │
              │                              │
              │ accept/reject/refer/hangup   │
              │ sideband wss by call_id      │
              └──────────────┬──────────────┘
                             │
                             ▼
                     SIP provider / PSTN
```

---

## 27. Codex task prompt

Use this as the first Codex instruction:

```text
Refactor the existing realtime call console into the architecture described in this document.

Hard requirements:
- Use one Cloudflare Worker backend.
- Serve admin console static assets from the same Worker.
- Use D1 as source of truth for config and history.
- Use one Durable Object per OpenAI call_id.
- Do not key call runtime by phone number.
- Support route resolution by called number and caller number.
- Accept OpenAI realtime.call.incoming webhooks using the current GA Realtime calls API.
- Open sideband WebSocket to OpenAI with wss://api.openai.com/v1/realtime?call_id={call_id}.
- In Cloudflare Workers/DO, authenticate OpenAI WebSocket with subprotocol auth, not browser-exposed keys.
- Persist final transcript turns, not every delta.
- Add transfer via POST /v1/realtime/calls/{call_id}/refer.
- Add runtime prompt update via session.update over sideband WebSocket.
- Keep API keys server-side only.

Implement incrementally:
1. Database migrations and typed repositories.
2. Route resolver with tests.
3. Webhook endpoint with verification and idempotency.
4. CallDO state machine and OpenAI accept/sideband.
5. Admin API and live WebSocket.
6. React admin pages.
7. Tests and acceptance checks.
```

This spec should be enough for Codex to start refactoring without re-litigating the architecture.

[1]: https://developers.openai.com/api/docs/changelog "Changelog | OpenAI API"
[2]: https://developers.cloudflare.com/workers/static-assets/ "Static Assets · Cloudflare Workers docs"
[3]: https://developers.openai.com/api/docs/guides/webhooks "Webhooks | OpenAI API"
[4]: https://developers.openai.com/api/reference/resources/webhooks/methods/unwrap "Unwrap | OpenAI API Reference"
[5]: https://developers.openai.com/api/docs/guides/realtime-sip "Realtime API with SIP | OpenAI API"
[6]: https://developers.openai.com/api/docs/guides/realtime-models-prompting "Using realtime models | OpenAI API"
[7]: https://developers.openai.com/api/docs/guides/realtime-websocket "Realtime API with WebSocket | OpenAI API"
[8]: https://developers.openai.com/api/reference/resources/realtime/server-events "Realtime server events | OpenAI API Reference"
[9]: https://developers.openai.com/api/docs/guides/realtime-conversations "Realtime conversations | OpenAI API"
[10]: https://www.twilio.com/docs/sip-trunking/call-transfer?utm_source=chatgpt.com "Call Transfer via SIP REFER - Twilio"
[11]: https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/ "Rules of Durable Objects · Cloudflare Durable Objects docs"
[12]: https://developers.cloudflare.com/d1/ "Overview · Cloudflare D1 docs"
[13]: https://developers.cloudflare.com/kv/get-started/ "Getting started · Cloudflare Workers KV docs"
[14]: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/ "Add web applications · Cloudflare One docs"
[15]: https://developers.openai.com/api/reference/resources/realtime/subresources/calls/methods/accept "Accept call | OpenAI API Reference"
[16]: https://developers.openai.com/api/docs/guides/realtime-server-controls "Webhooks and server-side controls | OpenAI API"
