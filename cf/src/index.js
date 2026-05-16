import { requireAdminAuth, requireIngestAuth } from './auth.js';
import {
  clamp,
  createOutboundLaunch,
  createPromptVersion,
  createPromptTemplate,
  decodeCursor,
  deletePromptTemplate,
  ensureDefaultRoute,
  fetchActiveCalls,
  fetchCall,
  fetchCallEvents,
  fetchCallerGroups,
  fetchCallRoute,
  fetchCalls,
  fetchDefaultPromptTemplate,
  fetchOutboundLaunch,
  fetchOutboundLaunchContext,
  fetchOutboundLaunches,
  fetchPhoneNumbers,
  fetchPromptTemplate,
  fetchPromptTemplates,
  fetchPromptRoute,
  fetchPromptRoutes,
  fetchPromptVersion,
  fetchPromptVersions,
  fetchTranscript,
  insertCallEvent,
  insertTranscript,
  nowSeconds,
  resolvePromptRoute,
  toInteger,
  toSeconds,
  updateOutboundLaunch,
  updatePromptTemplate,
  upsertCallerGroup,
  upsertPhoneNumber,
  upsertPromptRoute,
  upsertCall
} from './db.js';
import { CallRoom } from './callRoom.js';

const corsHeaders = {
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const DEFAULT_PROMPT =
  'You are a helpful realtime phone agent. Answer in English first unless the caller uses another language. Take a clear message and explain that the owner will respond as soon as possible.';

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders,
      ...headers
    }
  });
}

function errorResponse(status, message, code = 'bad_request', details = undefined) {
  return jsonResponse({ error: { code, message, details } }, status);
}

function parseTimeoutMs(value, fallback = 8000) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < 1000) return 1000;
  if (parsed > 30000) return 30000;
  return Math.floor(parsed);
}

function getControlBaseUrl(env) {
  return (env?.CONTROL_API_BASE_URL || '').replace(/\/+$/, '');
}

function normalizeE164(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(trimmed)) return null;
  return trimmed;
}

function escapeXml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeDialableNumber(value) {
  if (!value || typeof value !== 'string') return null;
  const match = value.match(/\+?\d{7,15}/);
  return match ? match[0] : null;
}

function normalizeReferTargetUri(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^tel:\+\d{8,15}$/i.test(trimmed)) return trimmed;
  if (/^sip:[^@\s]+@[^@\s]+$/i.test(trimmed)) return trimmed;
  const normalized = normalizeDialableNumber(trimmed);
  if (!normalized) return null;
  const target = `tel:${normalized.startsWith('+') ? normalized : `+${normalized}`}`;
  return /^tel:\+\d{8,15}$/i.test(target) ? target : null;
}

function getSipHeaderValue(sipHeaders = [], headerName) {
  if (!Array.isArray(sipHeaders) || !headerName) return null;
  const target = headerName.toLowerCase();
  const header = sipHeaders.find((h) => (h?.name || '').toLowerCase() === target);
  return header?.value || null;
}

function getNumberFromHeader(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/\+?\d{7,15}/);
  if (!match) return null;
  const number = match[0];
  return number.startsWith('+') ? number : `+${number}`;
}

function extractCallIdentity(event) {
  const sipHeaders = event?.data?.sip_headers || [];
  const rawFrom = getSipHeaderValue(sipHeaders, 'from');
  const rawTo = getSipHeaderValue(sipHeaders, 'to');
  const originalCallerHeader = getSipHeaderValue(sipHeaders, 'x-caller-number');
  const originalCalledHeader = getSipHeaderValue(sipHeaders, 'x-called-number');
  const rawCallId = getSipHeaderValue(sipHeaders, 'call-id');
  const rawLaunchId = getSipHeaderValue(sipHeaders, 'x-launch-id');
  const rawConferenceName =
    getSipHeaderValue(sipHeaders, 'x-conferencename') || getSipHeaderValue(sipHeaders, 'x-conference-name');
  const callerNumber =
    normalizeE164(originalCallerHeader) ||
    getNumberFromHeader(originalCallerHeader) ||
    event?.data?.from?.number ||
    normalizeE164(event?.data?.from) ||
    getNumberFromHeader(rawFrom) ||
    rawFrom ||
    null;
  const calledNumber =
    normalizeE164(originalCalledHeader) ||
    getNumberFromHeader(originalCalledHeader) ||
    event?.data?.to?.number ||
    normalizeE164(event?.data?.to) ||
    getNumberFromHeader(rawTo) ||
    rawTo ||
    null;

  return {
    call_id: event?.data?.call_id,
    openai_call_id: event?.data?.call_id,
    sip_call_id: rawCallId || null,
    from_uri: callerNumber,
    to_uri: calledNumber,
    caller_number: normalizeE164(callerNumber) || getNumberFromHeader(callerNumber) || null,
    called_number: normalizeE164(calledNumber) || getNumberFromHeader(calledNumber) || null,
    provider: event?.data?.provider || (event?.data?.twilio ? 'twilio' : null),
    conference_name: rawConferenceName || event?.data?.metadata?.conference || null,
    call_token: event?.data?.call_token || event?.data?.twilio?.call_token || event?.data?.metadata?.call_token || null,
    launch_id: rawLaunchId || event?.data?.metadata?.launch_id || event?.data?.launch_id || null,
    direction: rawLaunchId || event?.data?.launch_id ? 'outbound' : 'inbound'
  };
}

function buildSipUriWithParams(baseUri, params = {}) {
  if (!baseUri) return null;
  const [base, existingQuery = ''] = String(baseUri).split('?');
  const query = new URLSearchParams(existingQuery);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, value);
    }
  }
  const suffix = query.toString();
  return suffix ? `${base}?${suffix}` : base;
}

function buildSipDialTwiml(sipUri) {
  return `<Response><Dial answerOnBridge="true"><Sip>${escapeXml(sipUri)}</Sip></Dial></Response>`;
}

function parseFormEncoded(text) {
  const params = new URLSearchParams(text || '');
  const data = {};
  for (const [key, value] of params.entries()) {
    data[key] = value;
  }
  return data;
}

function basicAuthHeader(username, password) {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

function twilioApiBase(env) {
  return `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}`;
}

function openAiSipUri(env) {
  if (env.OPENAI_SIP_URI) return env.OPENAI_SIP_URI;
  const projectId = String(env.OPENAI_PROJECT_ID || '').trim();
  if (!projectId) return null;
  if (!/^proj_[A-Za-z0-9_-]+$/.test(projectId)) {
    throw new Error('OPENAI_PROJECT_ID must be an OpenAI project id with a proj_ prefix');
  }
  return `sip:${projectId}@sip.api.openai.com;transport=tls`;
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function verifyOpenAIWebhookSignature(body, headers, secret) {
  if (!secret) throw new Error('OPENAI_WEBHOOK_SECRET is not configured');
  const signatureHeader = headers.get('webhook-signature');
  const timestamp = headers.get('webhook-timestamp');
  const webhookId = headers.get('webhook-id');
  if (!signatureHeader || !timestamp || !webhookId) {
    const err = new Error('Missing OpenAI webhook signature headers');
    err.name = 'InvalidWebhookSignatureError';
    throw err;
  }

  const timestampSeconds = Number.parseInt(timestamp, 10);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(timestampSeconds) || Math.abs(now - timestampSeconds) > 300) {
    const err = new Error('OpenAI webhook timestamp is outside tolerance');
    err.name = 'InvalidWebhookSignatureError';
    throw err;
  }

  const secretBytes = secret.startsWith('whsec_')
    ? base64ToBytes(secret.slice('whsec_'.length))
    : new TextEncoder().encode(secret);
  const signedPayload = `${webhookId}.${timestamp}.${body}`;
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'verify'
  ]);
  const payloadBytes = new TextEncoder().encode(signedPayload);
  const signatures = signatureHeader.split(' ').map((part) => (part.startsWith('v1,') ? part.slice(3) : part));

  for (const signature of signatures) {
    try {
      const ok = await crypto.subtle.verify('HMAC', key, base64ToBytes(signature), payloadBytes);
      if (ok) return;
    } catch (_err) {
      // Try the next signature fragment.
    }
  }

  const err = new Error('Invalid OpenAI webhook signature');
  err.name = 'InvalidWebhookSignatureError';
  throw err;
}

function normalizeTemplateId(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(trimmed)) return null;
  return trimmed;
}

function normalizeConfigId(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,95}$/i.test(trimmed)) return null;
  return trimmed;
}

function normalizeOptionalText(value, maxLen = 1200) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLen);
}

function normalizeRequiredText(value, maxLen = 1200) {
  const text = normalizeOptionalText(value, maxLen);
  return text || null;
}

function createLaunchId() {
  const random = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  return `launch_${nowSeconds()}_${random}`;
}

function mapOutboundEventStatus(event, fallbackStatus = 'requested') {
  switch ((event || '').toLowerCase()) {
    case 'launch.requested':
      return 'requested';
    case 'launch.queued':
      return 'queued';
    case 'launch.ringing':
      return 'ringing';
    case 'launch.answered':
      return 'answered';
    case 'launch.openai_incoming':
      return 'openai_incoming';
    case 'launch.openai_live':
      return 'openai_live';
    case 'launch.completed':
      return 'completed';
    case 'launch.failed':
      return 'failed';
    default:
      return fallbackStatus;
  }
}

function mapTwilioCallStatus(status, fallbackStatus = 'queued') {
  switch ((status || '').toLowerCase()) {
    case 'queued':
    case 'initiated':
      return 'queued';
    case 'ringing':
      return 'ringing';
    case 'in-progress':
      return 'answered';
    case 'completed':
      return 'completed';
    case 'busy':
    case 'failed':
    case 'no-answer':
    case 'canceled':
      return 'failed';
    default:
      return fallbackStatus;
  }
}

function mapTwilioCallStatusToOutboundEvent(status = '') {
  const lower = String(status || '').toLowerCase();
  if (lower === 'initiated' || lower === 'queued') return 'launch.queued';
  if (lower === 'ringing') return 'launch.ringing';
  if (lower === 'in-progress' || lower === 'answered') return 'launch.answered';
  if (lower === 'completed') return 'launch.completed';
  if (lower === 'busy' || lower === 'failed' || lower === 'no-answer' || lower === 'canceled') {
    return 'launch.failed';
  }
  return null;
}

async function broadcastToRoom(env, callId, payload) {
  if (!env?.CALL_ROOM || !callId) return;
  const id = env.CALL_ROOM.idFromName(callId);
  const stub = env.CALL_ROOM.get(id);
  await stub.fetch('https://call-room/broadcast', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-internal-token': env.INGEST_TOKEN || '',
      'x-call-id': callId
    },
    body: JSON.stringify(payload)
  });
}

function withCallIdHeader(request, callId) {
  const headers = new Headers(request.headers);
  headers.set('x-call-id', callId);
  return new Request(request, { headers });
}

async function handleIngestCall(request, env) {
  const authError = await requireIngestAuth(request, env);
  if (authError) return authError;

  let payload;
  try {
    payload = await request.json();
  } catch (_err) {
    return errorResponse(400, 'Invalid JSON payload');
  }

  if (!payload?.call_id) {
    return errorResponse(400, 'call_id is required');
  }

  const event = payload.event || 'status';
  const status = payload.status || (event === 'end' ? 'ended' : 'incoming');
  const ts = toSeconds(payload.ts || nowSeconds());

  await upsertCall(env, {
    ...payload,
    event,
    status,
    ts
  });

  if (payload.launch_id && payload.call_id) {
    await updateOutboundLaunch(env, payload.launch_id, {
      openai_call_id: payload.call_id,
      status: status === 'live' ? 'openai_live' : undefined,
      last_event_json: JSON.stringify({
        event: 'call.ingest',
        status,
        call_id: payload.call_id,
        launch_id: payload.launch_id,
        ts
      })
    });
  }

  if (event === 'start' || event === 'end' || payload.status) {
    const statusPayload = {
      type: 'call.status',
      call_id: payload.call_id,
      status,
      ended_at: event === 'end' ? ts : payload.ended_at ? toSeconds(payload.ended_at) : null
    };
    await broadcastToRoom(env, payload.call_id, statusPayload);
  }

  return jsonResponse({ ok: true });
}

async function handleIngestTranscript(request, env) {
  const authError = await requireIngestAuth(request, env);
  if (authError) return authError;

  let payload;
  try {
    payload = await request.json();
  } catch (_err) {
    return errorResponse(400, 'Invalid JSON payload');
  }

  const callId = payload?.call_id;
  const seq = toInteger(payload?.seq, null);
  if (!callId || seq === null) {
    return errorResponse(400, 'call_id and seq are required');
  }

  const ts = payload?.ts ? Number(payload.ts) : Date.now();
  const speaker = payload?.speaker || 'system';
  const text = payload?.text;
  if (!text) {
    return errorResponse(400, 'text is required');
  }

  const inserted = await insertTranscript(env, {
    call_id: callId,
    seq,
    ts,
    speaker,
    text,
    raw_json: payload?.raw ? JSON.stringify(payload.raw) : payload?.raw_json || null
  });

  if (inserted) {
    const segmentPayload = {
      type: 'transcript.segment',
      segment: { seq, ts, speaker, text }
    };
    await broadcastToRoom(env, callId, segmentPayload);
  }

  return jsonResponse({ ok: true, inserted });
}

async function handleIngestOutbound(request, env) {
  const authError = await requireIngestAuth(request, env);
  if (authError) return authError;

  let payload;
  try {
    payload = await request.json();
  } catch (_err) {
    return errorResponse(400, 'Invalid JSON payload');
  }

  const launchId = payload?.launch_id;
  if (!launchId) {
    return errorResponse(400, 'launch_id is required');
  }

  const existing = await fetchOutboundLaunch(env, launchId);
  if (!existing) {
    return errorResponse(404, 'Launch not found', 'not_found');
  }

  const mappedStatus = mapOutboundEventStatus(payload?.event, payload?.status || existing.status);
  const twilioStatus = mapTwilioCallStatus(payload?.twilio_status, mappedStatus);
  const status = payload?.twilio_status ? twilioStatus : mappedStatus;

  const updates = {
    status,
    twilio_call_sid: payload?.twilio_call_sid || payload?.call_sid,
    openai_call_id: payload?.openai_call_id,
    error_code: payload?.error_code || payload?.twilio_error_code || null,
    error_message: payload?.error_message || payload?.twilio_error_message || null,
    answered_at: payload?.answered_at,
    ended_at: payload?.ended_at,
    last_event_json: JSON.stringify({ ...payload, ts: nowSeconds() })
  };

  const launch = await updateOutboundLaunch(env, launchId, updates);
  if (!launch) {
    return errorResponse(404, 'Launch not found', 'not_found');
  }

  return jsonResponse({ ok: true, launch });
}

async function handleCallsList(request, env) {
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const direction = url.searchParams.get('direction');
  const limit = clamp(url.searchParams.get('limit'), 1, 200, 50);
  const cursor = decodeCursor(url.searchParams.get('cursor'));
  const calledNumber = normalizeE164(url.searchParams.get('called_number') || '');
  const callerNumber = normalizeE164(url.searchParams.get('caller_number') || '');
  const routeId = normalizeConfigId(url.searchParams.get('route_id') || '');
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');

  const response = await fetchCalls(env, { status, direction, limit, cursor, from, to, calledNumber, callerNumber, routeId });
  return jsonResponse(response);
}

async function handleActiveCalls(request, env) {
  const url = new URL(request.url);
  const limit = clamp(url.searchParams.get('limit'), 1, 200, 100);
  const response = await fetchActiveCalls(env, { limit });
  return jsonResponse({ calls: response.items, items: response.items });
}

async function handleCallDetail(callId, request, env) {
  const call = await fetchCall(env, callId);
  if (!call) {
    return errorResponse(404, 'Call not found', 'not_found');
  }
  const url = new URL(request.url);
  const includeTranscript = url.searchParams.get('include_transcript') === '1';
  const [route, promptVersion, events, transcript] = await Promise.all([
    fetchCallRoute(env, call.route_id),
    fetchPromptVersion(env, call.prompt_version_id),
    fetchCallEvents(env, callId, clamp(url.searchParams.get('events_limit'), 1, 500, 100)),
    includeTranscript ? fetchTranscript(env, callId, 0, clamp(url.searchParams.get('transcript_limit'), 1, 1000, 300)) : Promise.resolve([])
  ]);
  return jsonResponse({ call, route, prompt_version: promptVersion, events, transcript });
}

async function handleTranscript(callId, request, env) {
  const url = new URL(request.url);
  const afterSeq = clamp(url.searchParams.get('after_seq'), 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = clamp(url.searchParams.get('limit'), 1, 1000, 200);

  const items = await fetchTranscript(env, callId, afterSeq, limit);
  const call = await fetchCall(env, callId);

  return jsonResponse({
    call_id: callId,
    after_seq: afterSeq,
    items,
    last_seq: call?.last_seq || 0
  });
}

async function handleWebSocket(callId, request, env) {
  const authError = await requireAdminAuth(request, env);
  if (authError) return authError;
  const id = env.CALL_ROOM.idFromName(callId);
  const stub = env.CALL_ROOM.get(id);
  const forwarded = withCallIdHeader(request, callId);
  return stub.fetch(forwarded);
}

async function handleCallAction(callId, action, request, env) {
  if (action !== 'transfer' && action !== 'hangup') {
    return errorResponse(404, 'Not found', 'not_found');
  }

  let payload = {};
  if ((request.headers.get('content-type') || '').includes('application/json')) {
    try {
      payload = await request.json();
    } catch (_err) {
      return errorResponse(400, 'Invalid JSON payload');
    }
  }

  const id = env.CALL_ROOM.idFromName(callId);
  const stub = env.CALL_ROOM.get(id);
  const targetPath = action === 'transfer' ? 'transfer' : 'hangup';
  return stub.fetch(`https://call-room/${targetPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-call-id': callId
    },
    body: JSON.stringify(payload || {})
  });
}

async function requestControlLaunch(env, launchPayload) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    return {
      ok: false,
      status: 503,
      payload: {
        error: { code: 'twilio_not_configured', message: 'Twilio credentials are not configured on this Worker' }
      }
    };
  }

  let destinationSipUri;
  try {
    destinationSipUri = openAiSipUri(env);
  } catch (err) {
    return {
      ok: false,
      status: 503,
      payload: {
        error: { code: 'openai_sip_not_configured', message: err.message }
      }
    };
  }

  if (!env.TWILIO_OUTBOUND_FROM || !destinationSipUri || !env.TWILIO_OUTBOUND_STATUS_CALLBACK_URL) {
    return {
      ok: false,
      status: 503,
      payload: {
        error: {
          code: 'outbound_not_configured',
          message:
            'Outbound launch is not configured. Set TWILIO_OUTBOUND_FROM, OPENAI_SIP_URI or OPENAI_PROJECT_ID, and TWILIO_OUTBOUND_STATUS_CALLBACK_URL.'
        }
      }
    };
  }

  const controller = new AbortController();
  const timeoutMs = parseTimeoutMs(env?.CONTROL_API_TIMEOUT_MS, 10000);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const sipUri = buildSipUriWithParams(destinationSipUri, { 'X-Launch-Id': launchPayload.launch_id });
    const twiml = buildSipDialTwiml(sipUri);
    const callbackSeparator = env.TWILIO_OUTBOUND_STATUS_CALLBACK_URL.includes('?') ? '&' : '?';
    const statusCallback = `${env.TWILIO_OUTBOUND_STATUS_CALLBACK_URL}${callbackSeparator}launch_id=${encodeURIComponent(launchPayload.launch_id)}`;
    const form = new URLSearchParams();
    form.set('To', launchPayload.to);
    form.set('From', env.TWILIO_OUTBOUND_FROM);
    form.set('Twiml', twiml);
    form.set('StatusCallback', statusCallback);
    form.set('StatusCallbackMethod', 'POST');
    for (const event of ['initiated', 'ringing', 'answered', 'completed']) {
      form.append('StatusCallbackEvent', event);
    }

    const response = await fetch(`${twilioApiBase(env)}/Calls.json`, {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN),
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form.toString(),
      signal: controller.signal
    });

    const contentType = response.headers.get('content-type') || '';
    let payload;
    if (contentType.includes('application/json')) {
      payload = await response.json().catch(() => ({}));
    } else {
      const text = await response.text().catch(() => '');
      payload = text ? { message: text } : {};
    }

    return {
      ok: response.ok,
      status: response.status,
      payload: {
        ...payload,
        twilio_call_sid: payload.sid,
        status: payload.status
      }
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return {
        ok: false,
        status: 504,
        payload: {
          error: { code: 'control_timeout', message: 'Control launch request timed out' }
        }
      };
    }
    return {
      ok: false,
      status: 502,
      payload: {
        error: {
          code: 'control_upstream_error',
          message: 'Failed to reach control API',
          details: err?.message || String(err)
        }
      }
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function handleOutboundLaunchCreate(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (_err) {
    return errorResponse(400, 'Invalid JSON payload');
  }

  const to = normalizeE164(payload?.to || payload?.target_e164);
  if (!to) {
    return errorResponse(400, 'Target number must be valid E.164 format (e.g. +14155550123)', 'invalid_target');
  }

  const requestedTemplateId = normalizeTemplateId(payload?.template_id || '');
  let template = null;

  if (requestedTemplateId) {
    template = await fetchPromptTemplate(env, requestedTemplateId);
    if (!template) {
      return errorResponse(404, 'Template not found', 'template_not_found');
    }
    if (!template.is_active) {
      return errorResponse(400, 'Template is inactive', 'template_inactive');
    }
  } else {
    template = await fetchDefaultPromptTemplate(env);
    if (!template) {
      return errorResponse(400, 'No active default template configured', 'template_missing_default');
    }
  }

  const objectiveNote = normalizeOptionalText(payload?.objective_note, 1200);
  const calleeName = normalizeOptionalText(payload?.callee_name, 160);
  const launchId = createLaunchId();

  const launch = await createOutboundLaunch(env, {
    launch_id: launchId,
    status: 'requested',
    template_id: template.template_id,
    target_e164: to,
    callee_name: calleeName,
    objective_note: objectiveNote,
    instruction_block: template.instruction_block,
    opening_script: template.opening_script,
    voice_override: template.voice_override,
    model_override: template.model_override,
    last_event_json: JSON.stringify({ event: 'launch.requested', ts: nowSeconds(), source: 'worker' })
  });

  const controlPayload = {
    launch_id: launchId,
    to,
    template_id: template.template_id,
    callee_name: calleeName,
    objective_note: objectiveNote,
    instruction_block: template.instruction_block,
    opening_script: template.opening_script,
    voice_override: template.voice_override,
    model_override: template.model_override
  };

  const launchResponse = await requestControlLaunch(env, controlPayload);
  if (!launchResponse.ok) {
    await updateOutboundLaunch(env, launchId, {
      status: 'failed',
      error_code: launchResponse.payload?.error?.code || 'control_request_failed',
      error_message:
        launchResponse.payload?.error?.message ||
        launchResponse.payload?.message ||
        `Control API failed (${launchResponse.status})`,
      last_event_json: JSON.stringify({
        event: 'launch.failed',
        source: 'worker',
        status: launchResponse.status,
        response: launchResponse.payload
      })
    });

    return jsonResponse(
      launchResponse.payload || {
        error: {
          code: 'control_request_failed',
          message: `Control API failed (${launchResponse.status})`
        }
      },
      launchResponse.status
    );
  }

  const twilioCallSid = launchResponse.payload?.twilio_call_sid || launchResponse.payload?.call_sid || null;
  const queuedStatus = mapOutboundEventStatus('launch.queued', launchResponse.payload?.status || 'queued');

  const updatedLaunch = await updateOutboundLaunch(env, launchId, {
    status: queuedStatus,
    twilio_call_sid: twilioCallSid,
    last_event_json: JSON.stringify({
      event: 'launch.queued',
      source: 'worker',
      twilio_call_sid: twilioCallSid,
      response: launchResponse.payload
    })
  });

  return jsonResponse({
    ok: true,
    launch: updatedLaunch || launch
  });
}

async function handleOutboundLaunchList(request, env) {
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const limit = clamp(url.searchParams.get('limit'), 1, 200, 50);
  const cursor = decodeCursor(url.searchParams.get('cursor'));

  const response = await fetchOutboundLaunches(env, { status, limit, cursor });
  return jsonResponse(response);
}

async function handleOutboundLaunchDetail(launchId, env) {
  const launch = await fetchOutboundLaunch(env, launchId);
  if (!launch) {
    return errorResponse(404, 'Launch not found', 'not_found');
  }
  return jsonResponse({ launch });
}

async function handleInternalLaunchContext(launchId, request, env) {
  const authError = await requireIngestAuth(request, env);
  if (authError) return authError;

  const context = await fetchOutboundLaunchContext(env, launchId);
  if (!context) {
    return errorResponse(404, 'Launch not found', 'not_found');
  }

  return jsonResponse({
    context: {
      launch_id: context.launch.launch_id,
      status: context.launch.status,
      target_e164: context.launch.target_e164,
      template_id: context.launch.template_id,
      callee_name: context.launch.callee_name,
      instruction_block: context.launch.instruction_block,
      opening_script: context.launch.opening_script,
      objective_note: context.launch.objective_note,
      voice_override: context.launch.voice_override,
      model_override: context.launch.model_override,
      twilio_call_sid: context.launch.twilio_call_sid,
      openai_call_id: context.launch.openai_call_id,
      template: context.template
        ? {
            template_id: context.template.template_id,
            name: context.template.name,
            description: context.template.description,
            is_active: context.template.is_active,
            is_default: context.template.is_default
          }
        : null
    }
  });
}

async function handleTemplateList(request, env) {
  const url = new URL(request.url);
  const includeInactive = url.searchParams.get('include_inactive') !== '0';
  const templates = await fetchPromptTemplates(env, { includeInactive });
  return jsonResponse({ items: templates });
}

async function handleTemplateCreate(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (_err) {
    return errorResponse(400, 'Invalid JSON payload');
  }

  const templateId = normalizeTemplateId(payload?.template_id || '');
  if (!templateId) {
    return errorResponse(400, 'template_id is required and must match [a-zA-Z0-9_-]', 'invalid_template_id');
  }

  const name = normalizeRequiredText(payload?.name, 120);
  if (!name) {
    return errorResponse(400, 'name is required', 'invalid_name');
  }

  const instructionBlock = normalizeRequiredText(payload?.instruction_block, 12000);
  if (!instructionBlock) {
    return errorResponse(400, 'instruction_block is required', 'invalid_instruction_block');
  }

  try {
    const template = await createPromptTemplate(env, {
      template_id: templateId,
      name,
      description: normalizeOptionalText(payload?.description, 500),
      instruction_block: instructionBlock,
      opening_script: normalizeOptionalText(payload?.opening_script, 4000),
      voice_override: normalizeOptionalText(payload?.voice_override, 80),
      model_override: normalizeOptionalText(payload?.model_override, 120),
      is_active: payload?.is_active,
      is_default: payload?.is_default
    });
    return jsonResponse({ ok: true, template }, 201);
  } catch (err) {
    const message = err?.message || String(err);
    if (message.includes('UNIQUE constraint failed')) {
      return errorResponse(409, 'Template id or name already exists', 'conflict');
    }
    return errorResponse(500, 'Failed to create template', 'template_create_failed', message);
  }
}

async function handleTemplateUpdate(templateId, request, env) {
  if (!normalizeTemplateId(templateId)) {
    return errorResponse(400, 'Invalid template_id', 'invalid_template_id');
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_err) {
    return errorResponse(400, 'Invalid JSON payload');
  }

  if (payload?.name !== undefined) {
    const name = normalizeRequiredText(payload?.name, 120);
    if (!name) {
      return errorResponse(400, 'name cannot be empty', 'invalid_name');
    }
    payload.name = name;
  }

  if (payload?.instruction_block !== undefined) {
    const instructionBlock = normalizeRequiredText(payload?.instruction_block, 12000);
    if (!instructionBlock) {
      return errorResponse(400, 'instruction_block cannot be empty', 'invalid_instruction_block');
    }
    payload.instruction_block = instructionBlock;
  }

  if (payload?.description !== undefined) {
    payload.description = normalizeOptionalText(payload?.description, 500);
  }
  if (payload?.opening_script !== undefined) {
    payload.opening_script = normalizeOptionalText(payload?.opening_script, 4000);
  }
  if (payload?.voice_override !== undefined) {
    payload.voice_override = normalizeOptionalText(payload?.voice_override, 80);
  }
  if (payload?.model_override !== undefined) {
    payload.model_override = normalizeOptionalText(payload?.model_override, 120);
  }

  try {
    const template = await updatePromptTemplate(env, templateId, payload);
    if (!template) {
      return errorResponse(404, 'Template not found', 'not_found');
    }
    return jsonResponse({ ok: true, template });
  } catch (err) {
    const message = err?.message || String(err);
    if (message.includes('UNIQUE constraint failed')) {
      return errorResponse(409, 'Template name already exists', 'conflict');
    }
    return errorResponse(500, 'Failed to update template', 'template_update_failed', message);
  }
}

async function handleTemplateDelete(templateId, env) {
  if (!normalizeTemplateId(templateId)) {
    return errorResponse(400, 'Invalid template_id', 'invalid_template_id');
  }

  try {
    const deleted = await deletePromptTemplate(env, templateId);
    if (!deleted) {
      return errorResponse(404, 'Template not found', 'not_found');
    }
    return jsonResponse({ ok: true, deleted: true });
  } catch (err) {
    const message = err?.message || String(err);
    if (message.includes('FOREIGN KEY constraint failed')) {
      return errorResponse(
        409,
        'Template is referenced by existing launches. Deactivate it instead of deleting.',
        'template_in_use'
      );
    }
    return errorResponse(500, 'Failed to delete template', 'template_delete_failed', message);
  }
}

async function handleConfigState(request, env) {
  const url = new URL(request.url);
  const [phoneNumbers, routes, callerGroups, templates] = await Promise.all([
    fetchPhoneNumbers(env),
    fetchPromptRoutes(env),
    fetchCallerGroups(env),
    fetchPromptTemplates(env, { includeInactive: url.searchParams.get('include_inactive') !== '0' })
  ]);

  const workerBase = url.origin;
  return jsonResponse({
    ingress: {
      mode: 'twilio_sip_trunk_to_openai',
      twilio_target: env.OPENAI_PROJECT_ID
        ? `sip:${env.OPENAI_PROJECT_ID}@sip.api.openai.com;transport=tls`
        : 'sip:$OPENAI_PROJECT_ID@sip.api.openai.com;transport=tls',
      openai_webhook_url: `${workerBase}/openai/webhook`,
      legacy_twiml_bridge_url: `${workerBase}/twilio/inbound/voice`,
      notes:
        'Inbound production calls should route from Twilio SIP trunk directly to OpenAI SIP. The Worker accepts OpenAI realtime.call.incoming webhooks and uses called-number routes below.'
    },
    readiness: {
      openai_api_key: Boolean(env.OPENAI_API_KEY),
      openai_webhook_secret: Boolean(env.OPENAI_WEBHOOK_SECRET),
      openai_project_id: Boolean(env.OPENAI_PROJECT_ID),
      default_transfer_target: Boolean(env.DEFAULT_TRANSFER_TARGET_URI || env.HUMAN_AGENT_NUMBER)
    },
    phone_numbers: phoneNumbers,
    prompt_routes: materializePromptRoutes(routes, env),
    caller_groups: callerGroups,
    outbound_templates: templates
  });
}

function materializePromptRoutes(routes, env) {
  return (routes || []).map((route) => ({
    ...route,
    prompt_template:
      route.prompt_template === '__ENV_DEFAULT_INSTRUCTIONS__'
        ? env.DEFAULT_INSTRUCTIONS || DEFAULT_PROMPT
        : route.prompt_template
  }));
}

async function handlePhoneNumberList(env) {
  return jsonResponse({ items: await fetchPhoneNumbers(env) });
}

async function parseJsonPayload(request) {
  try {
    return await request.json();
  } catch (_err) {
    return null;
  }
}

async function handlePhoneNumberUpsert(request, env, pathId = null) {
  const payload = await parseJsonPayload(request);
  if (!payload) return errorResponse(400, 'Invalid JSON payload');

  const phoneNumber = normalizeE164(payload.phone_number);
  if (!phoneNumber) {
    return errorResponse(400, 'phone_number must be E.164 format, for example +16313491666', 'invalid_phone_number');
  }

  const id = normalizeConfigId(pathId || payload.id || phoneNumber.replace(/^\+/, 'phone_'));
  if (!id) return errorResponse(400, 'id is required and must match [a-zA-Z0-9_-]', 'invalid_id');

  const defaultRouteId =
    payload.default_route_id === undefined || payload.default_route_id === null || payload.default_route_id === ''
      ? null
      : normalizeConfigId(payload.default_route_id);
  if (payload.default_route_id && !defaultRouteId) {
    return errorResponse(400, 'default_route_id is invalid', 'invalid_default_route_id');
  }

  try {
    const phone = await upsertPhoneNumber(env, {
      id,
      phone_number: phoneNumber,
      display_name: normalizeRequiredText(payload.display_name || phoneNumber, 120),
      default_route_id: defaultRouteId,
      enabled: payload.enabled,
      notes: normalizeOptionalText(payload.notes, 1000)
    });
    return jsonResponse({ ok: true, phone_number: phone }, request.method === 'POST' ? 201 : 200);
  } catch (err) {
    const message = err?.message || String(err);
    if (message.includes('UNIQUE constraint failed')) {
      return errorResponse(409, 'Phone number or id already exists', 'conflict');
    }
    if (message.includes('FOREIGN KEY constraint failed')) {
      return errorResponse(400, 'default_route_id does not exist', 'invalid_default_route_id');
    }
    return errorResponse(500, 'Failed to save phone number', 'phone_number_save_failed', message);
  }
}

function normalizeRoutePayload(payload, pathId = null) {
  const id = normalizeConfigId(pathId || payload?.id || '');
  if (!id) return { error: errorResponse(400, 'id is required and must match [a-zA-Z0-9_-]', 'invalid_id') };

  const name = normalizeRequiredText(payload?.name, 160);
  if (!name) return { error: errorResponse(400, 'name is required', 'invalid_name') };

  const calledNumber = payload?.called_number ? normalizeE164(payload.called_number) : null;
  if (payload?.called_number && !calledNumber) {
    return { error: errorResponse(400, 'called_number must be E.164 format', 'invalid_called_number') };
  }

  const callerNumber = payload?.caller_number ? normalizeE164(payload.caller_number) : null;
  if (payload?.caller_number && !callerNumber) {
    return { error: errorResponse(400, 'caller_number must be E.164 format', 'invalid_caller_number') };
  }
  const callerGroupId = payload?.caller_group_id ? normalizeConfigId(payload.caller_group_id) : null;
  if (payload?.caller_group_id && !callerGroupId) {
    return { error: errorResponse(400, 'caller_group_id is invalid', 'invalid_caller_group_id') };
  }
  if (callerNumber && callerGroupId) {
    return { error: errorResponse(400, 'Use caller_number or caller_group_id, not both', 'invalid_match_condition') };
  }

  const promptTemplate = normalizeRequiredText(payload?.prompt_template, 20000);
  if (!promptTemplate) return { error: errorResponse(400, 'prompt_template is required', 'invalid_prompt_template') };

  const transferTarget = payload?.transfer_target_uri
    ? normalizeReferTargetUri(payload.transfer_target_uri)
    : null;
  if (payload?.transfer_target_uri && !transferTarget) {
    return { error: errorResponse(400, 'transfer_target_uri must be tel:+number or sip:user@example.com', 'invalid_transfer_target') };
  }

  const priority = clamp(payload?.priority, 0, 10000, 100);
  const model = normalizeRequiredText(payload?.model || envDefaultModel(), 120);
  const voice = normalizeOptionalText(payload?.voice, 80);
  const reasoningEffort = normalizeOptionalText(payload?.reasoning_effort || 'low', 40);
  const transcriptionModel = normalizeOptionalText(payload?.transcription_model || 'gpt-realtime-whisper', 120);
  const transcriptionDelay = normalizeOptionalText(payload?.transcription_delay || 'low', 40);
  const turnDetectionType = normalizeOptionalText(payload?.turn_detection_type || 'semantic_vad', 80);

  return {
    route: {
      id,
      name,
      called_number: calledNumber,
      caller_number: callerNumber,
      caller_group_id: callerGroupId,
      priority,
      model,
      voice,
      reasoning_effort: reasoningEffort,
      transcription_model: transcriptionModel,
      transcription_delay: transcriptionDelay,
      turn_detection_type: turnDetectionType,
      prompt_template: promptTemplate,
      transfer_target_uri: transferTarget,
      enabled: payload?.enabled
    }
  };
}

function envDefaultModel() {
  return 'gpt-realtime-2';
}

async function handlePromptRouteList(env) {
  return jsonResponse({ items: materializePromptRoutes(await fetchPromptRoutes(env), env) });
}

async function handlePromptRouteUpsert(request, env, pathId = null) {
  const payload = await parseJsonPayload(request);
  if (!payload) return errorResponse(400, 'Invalid JSON payload');

  const normalized = normalizeRoutePayload(payload, pathId);
  if (normalized.error) return normalized.error;

  try {
    const result = await upsertPromptRoute(env, normalized.route);
    let promptVersion = null;
    if (result.promptChanged && result.route) {
      promptVersion = await createPromptVersion(env, result.route, {
        changedBy: 'dashboard',
        changeNote: request.method === 'POST' ? 'route created from dashboard' : 'route updated from dashboard'
      });
    }
    if (result.route?.called_number) {
      const existingPhone = (await fetchPhoneNumbers(env)).find((phone) => phone.phone_number === result.route.called_number);
      if (existingPhone && !existingPhone.default_route_id) {
        await upsertPhoneNumber(env, { ...existingPhone, default_route_id: result.route.id });
      }
    }
    return jsonResponse({ ok: true, route: result.route, prompt_version: promptVersion }, request.method === 'POST' ? 201 : 200);
  } catch (err) {
    const message = err?.message || String(err);
    if (message.includes('UNIQUE constraint failed')) {
      return errorResponse(409, 'Route id already exists', 'conflict');
    }
    return errorResponse(500, 'Failed to save prompt route', 'route_save_failed', message);
  }
}

async function handlePromptRouteVersions(routeId, request, env) {
  const normalizedId = normalizeConfigId(routeId);
  if (!normalizedId) return errorResponse(400, 'Invalid route id', 'invalid_route_id');
  const route = await fetchPromptRoute(env, normalizedId);
  if (!route) return errorResponse(404, 'Route not found', 'not_found');
  const url = new URL(request.url);
  const limit = clamp(url.searchParams.get('limit'), 1, 100, 20);
  const items = (await fetchPromptVersions(env, normalizedId, limit)).map((version) => ({
    ...version,
    prompt_template:
      version.prompt_template === '__ENV_DEFAULT_INSTRUCTIONS__'
        ? env.DEFAULT_INSTRUCTIONS || DEFAULT_PROMPT
        : version.prompt_template
  }));
  return jsonResponse({ items });
}

async function handleCallerGroupList(env) {
  return jsonResponse({ items: await fetchCallerGroups(env) });
}

async function handleCallerGroupUpsert(request, env, pathId = null) {
  const payload = await parseJsonPayload(request);
  if (!payload) return errorResponse(400, 'Invalid JSON payload');
  const id = normalizeConfigId(pathId || payload.id || '');
  if (!id) return errorResponse(400, 'id is required and must match [a-zA-Z0-9_-]', 'invalid_id');
  const name = normalizeRequiredText(payload.name, 160);
  if (!name) return errorResponse(400, 'name is required', 'invalid_name');
  const members = Array.isArray(payload.members)
    ? payload.members.map((member) => ({
        caller_number: normalizeE164(member.caller_number || member.phone_number || ''),
        label: normalizeOptionalText(member.label, 160)
      }))
    : [];
  const invalidMember = members.find((member) => !member.caller_number);
  if (invalidMember) return errorResponse(400, 'caller group members must be E.164 numbers', 'invalid_member');

  try {
    const group = await upsertCallerGroup(env, {
      id,
      name,
      description: normalizeOptionalText(payload.description, 500),
      members
    });
    return jsonResponse({ ok: true, group }, request.method === 'POST' ? 201 : 200);
  } catch (err) {
    const message = err?.message || String(err);
    if (message.includes('UNIQUE constraint failed')) {
      return errorResponse(409, 'Caller group already exists', 'conflict');
    }
    return errorResponse(500, 'Failed to save caller group', 'caller_group_save_failed', message);
  }
}

async function getLatestOrCreatePromptVersion(env, route) {
  if (!route?.id) return null;
  const latest = await env.DB.prepare(
    'SELECT id, version FROM prompt_versions WHERE route_id = ? ORDER BY version DESC LIMIT 1'
  )
    .bind(route.id)
    .first();
  if (latest) return latest;
  return createPromptVersion(env, route, { changedBy: 'worker', changeNote: 'Initial route version' });
}

async function recordWebhookEvent(env, request, event) {
  const webhookId = request.headers.get('webhook-id') || crypto.randomUUID();
  const result = await env.DB.prepare(
    'INSERT OR IGNORE INTO webhook_events (webhook_id, event_type, call_id, received_at) VALUES (?, ?, ?, ?)'
  )
    .bind(webhookId, event?.type || 'unknown', event?.data?.call_id || event?.data?.id || null, nowSeconds())
    .run();
  const changes = result?.meta?.changes || result?.meta?.changed_db || result?.changes || 0;
  return changes > 0;
}

async function handleOpenAIWebhook(request, env, ctx) {
  if (request.method !== 'POST') {
    return errorResponse(405, 'Method not allowed', 'method_not_allowed');
  }

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > 1024 * 1024) {
    return errorResponse(413, 'Webhook payload is too large', 'payload_too_large');
  }

  const body = await request.text();
  try {
    await verifyOpenAIWebhookSignature(body, request.headers, env.OPENAI_WEBHOOK_SECRET);
  } catch (err) {
    if (err?.name === 'InvalidWebhookSignatureError') {
      return new Response('Invalid signature', { status: 400 });
    }
    return errorResponse(500, 'Webhook verification failed', 'webhook_verification_failed', err?.message || String(err));
  }

  let event;
  try {
    event = JSON.parse(body);
  } catch (_err) {
    return errorResponse(400, 'Invalid webhook JSON', 'invalid_json');
  }

  const isNew = await recordWebhookEvent(env, request, event);
  if (!isNew) {
    return jsonResponse({ ok: true, duplicate: true });
  }

  if (event?.type === 'realtime.call.incoming') {
    ctx.waitUntil(handleOpenAIIncoming(event, env));
    return jsonResponse({ ok: true, accepted: true }, 202);
  }

  if (event?.type === 'realtime.call.ended' || event?.type === 'realtime.call.disconnected') {
    ctx.waitUntil(handleOpenAIEnded(event, env));
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ ok: true, ignored: true });
}

async function handleOpenAIIncoming(event, env) {
  const identity = extractCallIdentity(event);
  if (!identity.call_id) {
    throw new Error('Incoming OpenAI call webhook is missing data.call_id');
  }

  const route = await resolvePromptRoute(env, {
    calledNumber: identity.called_number,
    callerNumber: identity.caller_number
  });
  if (!route) {
    const ts = nowSeconds();
    await upsertCall(env, {
      ...identity,
      event: 'end',
      status: 'rejected',
      ts,
      started_at: ts,
      ended_at: ts,
      last_seq: 0
    });
    await insertCallEvent(env, {
      call_id: identity.call_id,
      ts,
      type: 'route_resolution_failed',
      summary: 'No enabled prompt route matched incoming call',
      raw_json: JSON.stringify({ called_number: identity.called_number, caller_number: identity.caller_number })
    });
    await rejectOpenAICall(identity.call_id, env, 486);
    return;
  }
  const promptVersion = await getLatestOrCreatePromptVersion(env, route);
  const transferTarget = normalizeReferTargetUri(
    route?.transfer_target_uri || env.DEFAULT_TRANSFER_TARGET_URI || env.HUMAN_AGENT_NUMBER || ''
  );
  const ts = nowSeconds();
  const call = {
    ...identity,
    event: 'start',
    status: 'incoming',
    ts,
    started_at: ts,
    route_id: route?.id || null,
    prompt_version_id: promptVersion?.id || null,
    transfer_target_uri: transferTarget,
    template_id: identity.launch_id ? null : undefined,
    last_seq: 0
  };

  await upsertCall(env, call);
  await insertCallEvent(env, {
    call_id: identity.call_id,
    ts,
    type: 'openai.incoming',
    summary: 'Incoming OpenAI Realtime call',
    raw_json: JSON.stringify({ type: event.type, data: event.data })
  });

  const id = env.CALL_ROOM.idFromName(identity.call_id);
  const stub = env.CALL_ROOM.get(id);
  const response = await stub.fetch('https://call-room/start', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-call-id': identity.call_id
    },
    body: JSON.stringify({ event, call, route })
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`CallRoom start failed (${response.status}): ${text}`);
  }

  async function rejectOpenAICall(callId, env, statusCode = 486) {
    const response = await fetch(`https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/reject`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status_code: statusCode })
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`OpenAI reject failed (${response.status}): ${text}`);
    }
  }
}

async function handleOpenAIEnded(event, env) {
  const callId = event?.data?.call_id || event?.data?.id;
  if (!callId) return;
  const endedAt = nowSeconds();
  await upsertCall(env, {
    call_id: callId,
    event: 'end',
    status: 'ended',
    ts: endedAt,
    ended_at: endedAt
  });
  await insertCallEvent(env, {
    call_id: callId,
    ts: endedAt,
    type: event.type,
    summary: 'OpenAI reported call ended',
    raw_json: JSON.stringify(event)
  });
  await broadcastToRoom(env, callId, {
    type: 'call.status',
    call_id: callId,
    status: 'ended',
    ended_at: endedAt
  });
}

async function handleTwilioInboundVoice(request, env) {
  let destinationSipUri;
  try {
    destinationSipUri = openAiSipUri(env);
  } catch (err) {
    return new Response(err.message, { status: 503 });
  }
  if (!destinationSipUri) {
    return new Response('OPENAI_SIP_URI or OPENAI_PROJECT_ID is not configured.', { status: 503 });
  }
  const body = request.method === 'POST' ? await request.text() : '';
  const form = parseFormEncoded(body);
  const sipUri = buildSipUriWithParams(destinationSipUri, {
    'X-Twilio-CallSid': form.CallSid,
    'X-Caller-Number': form.From,
    'X-Called-Number': form.To || env.TWILIO_INBOUND_PHONE_NUMBER
  });
  return new Response(buildSipDialTwiml(sipUri), {
    headers: { 'Content-Type': 'text/xml; charset=utf-8' }
  });
}

async function handleTwilioOutboundStatus(request, env) {
  const url = new URL(request.url);
  const form = parseFormEncoded(await request.text());
  const launchId = String(url.searchParams.get('launch_id') || form.launch_id || '').trim();
  if (!launchId) {
    return new Response(null, { status: 204 });
  }
  const callStatus = form.CallStatus || form.CallStatusCallbackEvent || '';
  const event = mapTwilioCallStatusToOutboundEvent(callStatus) || 'launch.queued';
  const timestampSeconds = nowSeconds();
  const payload = {
    launch_id: launchId,
    event,
    twilio_call_sid: form.CallSid || null,
    twilio_status: callStatus,
    twilio_call_duration: form.CallDuration || null,
    twilio_error_code: form.ErrorCode || null,
    twilio_error_message: form.ErrorMessage || null,
    answered_at: event === 'launch.answered' ? timestampSeconds : undefined,
    ended_at: event === 'launch.completed' || event === 'launch.failed' ? timestampSeconds : undefined
  };
  await handleIngestOutbound(
    new Request('https://worker/ingest/outbound', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.INGEST_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    }),
    env
  );
  return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);

    if (segments.length === 0 && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    if (segments[0] === 'health') {
      return jsonResponse({ status: 'ok', runtime: 'cloudflare-worker' });
    }

    if (segments[0] === 'openai' && segments[1] === 'webhook') {
      return handleOpenAIWebhook(request, env, ctx);
    }

    if (segments[0] === 'twilio' && segments[1] === 'inbound' && segments[2] === 'voice') {
      return handleTwilioInboundVoice(request, env);
    }

    if (segments[0] === 'twilio' && segments[1] === 'outbound' && segments[2] === 'status') {
      if (request.method !== 'POST') return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      return handleTwilioOutboundStatus(request, env);
    }

    if (segments[0] === 'ingest') {
      if (request.method !== 'POST') {
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      if (segments[1] === 'call') {
        return handleIngestCall(request, env);
      }
      if (segments[1] === 'transcript') {
        return handleIngestTranscript(request, env);
      }
      if (segments[1] === 'outbound') {
        return handleIngestOutbound(request, env);
      }
      return errorResponse(404, 'Not found', 'not_found');
    }

    if (segments[0] === 'internal' && segments[1] === 'outbound' && segments[2] === 'launches' && segments[3] && segments[4] === 'context') {
      if (request.method !== 'GET') {
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      return handleInternalLaunchContext(segments[3], request, env);
    }

    if (segments[0] === 'api' && segments[1] === 'calls') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      if (segments.length === 3 && segments[2] === 'active') {
        if (request.method !== 'GET') {
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        return handleActiveCalls(request, env);
      }
      if (segments.length === 2) {
        if (request.method !== 'GET') {
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        return handleCallsList(request, env);
      }
      const callId = segments[2];
      if (!callId) {
        return errorResponse(400, 'call_id is required');
      }
      if (segments.length === 5 && segments[3] === 'actions') {
        if (request.method !== 'POST') {
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        return handleCallAction(callId, segments[4], request, env);
      }
      if (segments.length === 4 && (segments[3] === 'transfer' || segments[3] === 'hangup')) {
        if (request.method !== 'POST') {
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        return handleCallAction(callId, segments[3], request, env);
      }
      if (segments.length === 4 && segments[3] === 'instructions') {
        if (request.method !== 'POST') {
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        const id = env.CALL_ROOM.idFromName(callId);
        const stub = env.CALL_ROOM.get(id);
        return stub.fetch('https://call-room/instructions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-call-id': callId
          },
          body: await request.text()
        });
      }
      if (request.method !== 'GET') {
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      if (segments.length === 3) {
        return handleCallDetail(callId, request, env);
      }
      if (segments.length === 4 && segments[3] === 'transcript') {
        return handleTranscript(callId, request, env);
      }
      return errorResponse(404, 'Not found', 'not_found');
    }

    if (segments[0] === 'api' && segments[1] === 'config') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      if (request.method !== 'GET') return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      return handleConfigState(request, env);
    }

    if (segments[0] === 'api' && segments[1] === 'phone-numbers') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      if (segments.length === 2) {
        if (request.method === 'GET') return handlePhoneNumberList(env);
        if (request.method === 'POST') return handlePhoneNumberUpsert(request, env);
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      const phoneId = segments[2];
      if (request.method === 'PUT') return handlePhoneNumberUpsert(request, env, phoneId);
      return errorResponse(405, 'Method not allowed', 'method_not_allowed');
    }

    if (segments[0] === 'api' && segments[1] === 'caller-groups') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      if (segments.length === 2) {
        if (request.method === 'GET') return handleCallerGroupList(env);
        if (request.method === 'POST') return handleCallerGroupUpsert(request, env);
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      const groupId = segments[2];
      if (request.method === 'PUT' || request.method === 'PATCH') return handleCallerGroupUpsert(request, env, groupId);
      return errorResponse(405, 'Method not allowed', 'method_not_allowed');
    }

    if (segments[0] === 'api' && (segments[1] === 'prompt-routes' || segments[1] === 'routes')) {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      if (segments.length === 2) {
        if (request.method === 'GET') return handlePromptRouteList(env);
        if (request.method === 'POST') return handlePromptRouteUpsert(request, env);
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      const routeId = segments[2];
      if (segments.length === 4 && segments[3] === 'versions') {
        if (request.method !== 'GET') return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        return handlePromptRouteVersions(routeId, request, env);
      }
      if (request.method === 'PUT' || request.method === 'PATCH') return handlePromptRouteUpsert(request, env, routeId);
      return errorResponse(405, 'Method not allowed', 'method_not_allowed');
    }

    if (segments[0] === 'api' && segments[1] === 'outbound') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      if (segments[2] === 'templates') {
        if (segments.length === 3) {
          if (request.method === 'GET') return handleTemplateList(request, env);
          if (request.method === 'POST') return handleTemplateCreate(request, env);
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        const templateId = segments[3];
        if (!templateId) {
          return errorResponse(400, 'template_id is required');
        }
        if (request.method === 'PUT') {
          return handleTemplateUpdate(templateId, request, env);
        }
        if (request.method === 'DELETE') {
          return handleTemplateDelete(templateId, env);
        }
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }

      if (segments[2] === 'launches') {
        if (segments.length === 3) {
          if (request.method === 'POST') return handleOutboundLaunchCreate(request, env);
          if (request.method === 'GET') return handleOutboundLaunchList(request, env);
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }

        const launchId = segments[3];
        if (!launchId) {
          return errorResponse(400, 'launch_id is required');
        }
        if (request.method !== 'GET') {
          return errorResponse(405, 'Method not allowed', 'method_not_allowed');
        }
        return handleOutboundLaunchDetail(launchId, env);
      }

      return errorResponse(404, 'Not found', 'not_found');
    }

    if (segments[0] === 'ws' && segments[1] === 'calls' && segments[2]) {
      if (request.method !== 'GET') {
        return errorResponse(405, 'Method not allowed', 'method_not_allowed');
      }
      return handleWebSocket(segments[2], request, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return errorResponse(404, 'Not found', 'not_found');
  }
};

export { CallRoom };
