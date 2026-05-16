import { insertCallEvent, insertTranscript, nowSeconds, toSeconds, upsertCall } from './db.js';

const SNAPSHOT_LIMIT = 200;
const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const TERMINAL_STATUSES = new Set(['ended', 'failed', 'rejected', 'transferred']);
const DEFAULT_PROMPT =
  'You are a helpful realtime phone agent. Answer in English first unless the caller uses another language. Take a clear message and explain that the owner will respond as soon as possible.';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function normalizeText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => normalizeText(part)).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (Array.isArray(value.text)) return normalizeText(value.text);
    if (typeof value.value === 'string') return value.value;
  }
  return '';
}

function appendText(buffer, fragment) {
  const text = normalizeText(fragment);
  return text ? `${buffer || ''}${text}` : buffer || '';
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

function routeValue(route, key, fallback = null) {
  return route && route[key] !== undefined && route[key] !== null && route[key] !== ''
    ? route[key]
    : fallback;
}

function compileInstructions(route, env, call) {
  const routeTemplate = routeValue(route, 'prompt_template', '__ENV_DEFAULT_INSTRUCTIONS__');
  const base =
    routeTemplate === '__ENV_DEFAULT_INSTRUCTIONS__'
      ? env.DEFAULT_INSTRUCTIONS || DEFAULT_PROMPT
      : routeTemplate || env.DEFAULT_INSTRUCTIONS || DEFAULT_PROMPT;
  const variables = {
    called_number: call.called_number || call.to_uri || '',
    caller_number: call.caller_number || call.from_uri || '',
    route_name: routeValue(route, 'name', ''),
    transfer_target_uri: routeValue(route, 'transfer_target_uri') || env.DEFAULT_TRANSFER_TARGET_URI || env.HUMAN_AGENT_NUMBER || '',
    current_date: new Date().toISOString().slice(0, 10),
    business_name: env.BUSINESS_NAME || '',
    runtime_instructions: call.runtime_instructions || '',
    call_id: call.call_id || ''
  };
  return String(base).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_match, key) => {
    const value = variables[String(key).toLowerCase()];
    return value === undefined || value === null ? '' : String(value);
  });
}

function buildEffectiveInstructions(base, runtimePatch) {
  const patch = normalizeText(runtimePatch).trim();
  if (!patch) return base;
  return `${base}\n\n# Runtime Context Added By Admin\n${patch}`;
}

function buildToolDefinitions(route, env) {
  const hasTransferTarget =
    routeValue(route, 'transfer_target_uri') || env.DEFAULT_TRANSFER_TARGET_URI || env.HUMAN_AGENT_NUMBER;
  if (!hasTransferTarget) return undefined;
  return [
    {
      type: 'function',
      name: 'transfer_to_human',
      description: 'Transfer the active call to a human using OpenAI Realtime SIP REFER.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Optional context for why the caller is being transferred.'
          },
          target_uri: {
            type: 'string',
            description: 'Optional SIP or TEL URI, for example tel:+14155550123.'
          }
        }
      }
    }
  ];
}

function buildAcceptPayload(route, env, call) {
  const transcriptionModel = routeValue(
    route,
    'transcription_model',
    env.INPUT_TRANSCRIPTION_MODEL || 'gpt-realtime-whisper'
  );
  const transcriptionDelay = routeValue(route, 'transcription_delay', 'low');
  const turnDetectionType = routeValue(route, 'turn_detection_type', 'semantic_vad');
  const tools = buildToolDefinitions(route, env);

  return {
    type: 'realtime',
    model: routeValue(route, 'model', env.OPENAI_MODEL || 'gpt-realtime-2'),
    output_modalities: ['audio'],
    reasoning: {
      effort: routeValue(route, 'reasoning_effort', env.OPENAI_REASONING_EFFORT || 'low')
    },
    audio: {
      input: {
        transcription: transcriptionModel
          ? {
              model: transcriptionModel,
              delay: transcriptionDelay,
              ...(env.INPUT_TRANSCRIPTION_LANGUAGE ? { language: env.INPUT_TRANSCRIPTION_LANGUAGE } : {})
            }
          : undefined,
        turn_detection: {
          type: turnDetectionType
        }
      },
      output: {
        voice: routeValue(route, 'voice', env.OPENAI_VOICE || 'marin')
      }
    },
    instructions: buildEffectiveInstructions(compileInstructions(route, env, call), call.runtime_instructions),
    ...(tools ? { tools } : {})
  };
}

async function openOpenAISideband(callId, env, wsUrl = null) {
  const url = wsUrl || `https://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`;
  const headers = {
    Authorization: `Bearer ${env.OPENAI_API_KEY}`,
    Upgrade: 'websocket'
  };
  if (env.OPENAI_ORG_ID) headers['OpenAI-Organization'] = env.OPENAI_ORG_ID;
  if (env.OPENAI_PROJECT_ID) headers['OpenAI-Project'] = env.OPENAI_PROJECT_ID;

  const response = await fetch(url.replace(/^wss:/i, 'https:'), { headers });
  if (!response.webSocket) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenAI did not return a sideband WebSocket (${response.status}): ${text}`);
  }
  response.webSocket.accept();
  return response.webSocket;
}

export class CallRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.callId = null;
    this.call = null;
    this.route = null;
    this.openaiWs = null;
    this.currentCallerText = '';
    this.currentAgentText = '';
    this.seq = 0;
    this.runtimeInstructions = '';
    this.baseInstructions = '';
    this.reconnectAttempts = 0;
    this.pendingToolCalls = new Map();

    for (const ws of state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() || {};
      if (attachment.callId && !this.callId) this.callId = attachment.callId;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const callIdHeader = request.headers.get('x-call-id');
    if (callIdHeader && !this.callId) this.callId = callIdHeader;

    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocket(request);
    }

    if (url.pathname.endsWith('/start')) {
      return this.handleStart(request);
    }
    if (url.pathname.endsWith('/broadcast')) {
      return this.handleBroadcast(request);
    }
    if (url.pathname.endsWith('/transfer')) {
      return this.handleTransfer(request);
    }
    if (url.pathname.endsWith('/hangup')) {
      return this.handleHangup();
    }
    if (url.pathname.endsWith('/instructions')) {
      return this.handleInstructions(request);
    }

    return new Response('Not found', { status: 404 });
  }

  async loadRuntimeState() {
    const stored = await this.state.storage.get('runtime');
    if (stored) {
      this.callId = stored.callId || this.callId;
      this.call = stored.call || this.call;
      this.route = stored.route || this.route;
      this.seq = Number(stored.seq || this.seq || 0);
      this.runtimeInstructions = stored.runtimeInstructions || '';
      this.baseInstructions = stored.baseInstructions || this.baseInstructions || '';
      this.reconnectAttempts = Number(stored.reconnectAttempts || 0);
    }
    return stored || null;
  }

  async saveRuntimeState(updates = {}) {
    const previous = (await this.state.storage.get('runtime')) || {};
    const next = {
      ...previous,
      callId: this.callId,
      call: this.call,
      route: this.route,
      seq: this.seq,
      runtimeInstructions: this.runtimeInstructions,
      baseInstructions: this.baseInstructions,
      reconnectAttempts: this.reconnectAttempts,
      updatedAt: Date.now(),
      ...updates
    };
    await this.state.storage.put('runtime', next);
    return next;
  }

  handleWebSocket(request) {
    const url = new URL(request.url);
    const afterSeq = Math.max(0, Number(url.searchParams.get('after_seq') || 0) || 0);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ callId: this.callId, afterSeq });
    this.state.acceptWebSocket(server);
    this.state.waitUntil(this.sendSnapshot(server, afterSeq));

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async sendSnapshot(ws, afterSeq) {
    const callId = this.callId || 'unknown';
    const call = await this.env.DB.prepare(
      `SELECT call_id, status, started_at, ended_at, from_uri, to_uri, called_number,
              caller_number, route_id, prompt_version_id, last_seq, updated_at
       FROM calls
       WHERE call_id = ?`
    )
      .bind(callId)
      .first();

    const segments = await this.env.DB.prepare(
      'SELECT seq, ts, speaker, text FROM transcript_segments WHERE call_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
    )
      .bind(callId, afterSeq, SNAPSHOT_LIMIT)
      .all();

    this.safeSend(ws, {
      type: 'snapshot',
      call: call || { call_id: callId, status: 'unknown', started_at: null, ended_at: null, last_seq: 0 },
      segments: segments?.results || []
    });
  }

  async handleStart(request) {
    const payload = await request.json();
    if (!payload?.call?.call_id) {
      return jsonResponse({ error: { code: 'bad_request', message: 'call.call_id is required' } }, 400);
    }

    const existing = await this.loadRuntimeState();
    const existingStatus = existing?.status || this.call?.status;
    if (existingStatus && !['new', 'incoming'].includes(existingStatus)) {
      return jsonResponse({ ok: true, status: existingStatus, idempotent: true });
    }

    this.callId = payload.call.call_id;
    this.call = payload.call;
    this.route = payload.route || null;
    this.seq = Number(payload.call.last_seq || 0);
    this.runtimeInstructions = payload.call.runtime_instructions || '';
    this.baseInstructions = compileInstructions(this.route, this.env, this.call);

    if (this.openaiWs && this.openaiWs.readyState !== WebSocket.CLOSED) {
      return jsonResponse({ ok: true, status: 'already_started' });
    }

    await this.saveRuntimeState({ status: 'accepting' });
    await this.acceptAndConnect(payload.event || null);
    return jsonResponse({ ok: true });
  }

  async acceptAndConnect(event) {
    const callId = this.callId;
    const acceptPayload = buildAcceptPayload(this.route, this.env, this.call);
    const response = await fetch(`${OPENAI_BASE_URL}/realtime/calls/${encodeURIComponent(callId)}/accept`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(acceptPayload)
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      await this.markStatus('failed', { error_code: 'openai_accept_failed', error_message: errorText });
      throw new Error(`OpenAI accept failed (${response.status})`);
    }

    await this.markStatus('accepted', { accepted_at: nowSeconds() });
    await this.writeEvent('openai.accepted', 'Call accepted by OpenAI');
    const wsUrl = event?.data?.wss_url || event?.data?.sip_wss_url || event?.data?.websocket_url || null;
    await this.saveRuntimeState({ status: 'sideband_connecting', wsUrl });
    this.openaiWs = await openOpenAISideband(callId, this.env, wsUrl);
    this.attachOpenAIWebSocket(this.openaiWs);
  }

  attachOpenAIWebSocket(ws) {
    ws.addEventListener('open', () => {
      this.state.waitUntil((async () => {
        this.reconnectAttempts = 0;
        await this.markStatus('live');
        const welcome = this.call?.direction === 'outbound'
          ? 'Start speaking now. Greet the callee naturally and continue into the objective.'
          : this.env.WELCOME_MESSAGE;
        if (welcome) this.sendSystemResponse(welcome);
      })());
    });

    ws.addEventListener('message', (event) => {
      this.state.waitUntil(this.handleRealtimeMessage(event.data));
    });

    ws.addEventListener('close', () => {
      this.state.waitUntil(this.handleSidebandDisconnect('openai_ws_close'));
    });

    ws.addEventListener('error', () => {
      this.state.waitUntil(this.handleSidebandDisconnect('openai_ws_error'));
    });
  }

  async handleSidebandDisconnect(reason) {
    const status = this.call?.status;
    if (TERMINAL_STATUSES.has(status)) return;
    await this.writeEvent('openai.sideband_disconnected', 'OpenAI sideband disconnected', { reason });

    if (this.reconnectAttempts >= 3) {
      await this.markStatus('failed', { reason });
      return;
    }

    this.reconnectAttempts += 1;
    await this.saveRuntimeState({ status: 'reconnecting', reconnectAttempts: this.reconnectAttempts });
    const delayMs = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 5000);
    await new Promise((resolve) => setTimeout(resolve, delayMs));

    try {
      const stored = (await this.state.storage.get('runtime')) || {};
      const wsUrl = stored.wsUrl || null;
      this.openaiWs = await openOpenAISideband(this.callId, this.env, wsUrl);
      this.attachOpenAIWebSocket(this.openaiWs);
      await this.writeEvent('openai.sideband_reconnected', 'OpenAI sideband reconnected', {
        attempt: this.reconnectAttempts
      });
    } catch (error) {
      await this.writeEvent('openai.sideband_reconnect_failed', error?.message || 'OpenAI sideband reconnect failed', {
        attempt: this.reconnectAttempts
      });
      await this.handleSidebandDisconnect('openai_ws_reconnect_failed');
    }
  }

  async handleBroadcast(request) {
    const payload = await request.json();
    this.broadcast(payload);
    return jsonResponse({ ok: true });
  }

  async handleTransfer(request) {
    const body = await request.json().catch(() => ({}));
    const targetUri = normalizeReferTargetUri(
      body.target_uri ||
        body.targetUri ||
        body.to ||
        body.number ||
        routeValue(this.route, 'transfer_target_uri') ||
        this.env.DEFAULT_TRANSFER_TARGET_URI ||
        this.env.HUMAN_AGENT_NUMBER
    );
    if (!targetUri) {
      return jsonResponse(
        { ok: false, error: { code: 'transfer_target_missing', message: 'No valid transfer target is configured.' } },
        400
      );
    }

    const response = await fetch(`${OPENAI_BASE_URL}/realtime/calls/${encodeURIComponent(this.callId)}/refer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ target_uri: targetUri })
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      await this.writeEvent('transfer.failed', `Transfer to ${targetUri} failed`, { status: response.status, text });
      return jsonResponse(
        { ok: false, error: { code: 'transfer_failed', message: `OpenAI refer failed (${response.status})` } },
        502
      );
    }

    await this.writeEvent('transfer.requested', `Transfer requested to ${targetUri}`, { target_uri: targetUri });
    await this.markStatus('transferred', { target_uri: targetUri, transferred_at: nowSeconds() });
    if (!body.silent) {
      this.sendSystemResponse(body.confirmationMessage || 'Let me connect you to a teammate now.');
    }
    this.broadcast({ type: 'call.transfer', call_id: this.callId, target_uri: targetUri, status: 'requested' });
    return jsonResponse({ ok: true, call_id: this.callId, status: 'ok', target_uri: targetUri });
  }

  async handleHangup() {
    const response = await fetch(`${OPENAI_BASE_URL}/realtime/calls/${encodeURIComponent(this.callId)}/hangup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      }
    });
    await this.markStatus('ended', { reason: 'operator_hangup' });
    if (this.openaiWs && this.openaiWs.readyState === WebSocket.OPEN) {
      this.openaiWs.close(1000, 'operator_hangup');
    }
    return jsonResponse({ ok: true, call_id: this.callId, remote_hangup_ok: response.ok, remote_status: response.status });
  }

  async handleInstructions(request) {
    const body = await request.json().catch(() => ({}));
    const patch = normalizeText(body.instructions || body.patch);
    if (!patch.trim()) {
      return jsonResponse({ error: { code: 'invalid_instructions', message: 'instructions is required' } }, 400);
    }
    const mode = body.mode === 'replace' ? 'replace' : 'append';
    this.baseInstructions = this.baseInstructions || compileInstructions(this.route, this.env, this.call || {});
    this.runtimeInstructions = mode === 'replace'
      ? patch
      : [this.runtimeInstructions, patch].filter(Boolean).join('\n\n');
    const instructions = buildEffectiveInstructions(this.baseInstructions, this.runtimeInstructions);
    this.sendOpenAI({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions
      }
    });
    await this.writeEvent('instructions.updated', 'Runtime instructions updated', { instructions: this.runtimeInstructions, mode });
    await upsertCall(this.env, {
      ...(this.call || {}),
      call_id: this.callId,
      status: this.call?.status || 'live',
      runtime_instructions: this.runtimeInstructions,
      ts: nowSeconds()
    });
    await this.saveRuntimeState();
    this.broadcast({ type: 'call.instructions', call_id: this.callId, instructions: this.runtimeInstructions, mode, updated_at: nowSeconds() });
    return jsonResponse({ ok: true });
  }

  async handleRealtimeMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch (err) {
      await this.writeEvent('openai.parse_error', 'Failed to parse OpenAI event', { message: err?.message || String(err) });
      return;
    }

    if (await this.processCallerTranscript(payload)) return;
    if (await this.processAgentTranscript(payload)) return;

    if (payload.type === 'response.output_tool_call.delta') {
      this.handleToolCallDelta(payload.delta || payload);
    }
    if (payload.type === 'response.output_tool_call.done') {
      this.handleToolCallDone(payload);
    }
    if (payload.type === 'conversation.item.input_audio_transcription.failed') {
      await this.writeEvent('transcript.failed', 'Caller transcription failed', payload);
      this.broadcast({ type: 'transcript.failed', call_id: this.callId, speaker: 'caller', payload });
    }
    if (payload.type === 'conversation.item.done') {
      await this.writeEvent('conversation.item.done', 'Conversation item completed', payload);
      this.broadcast({ type: 'conversation.item.done', call_id: this.callId, item: payload.item || payload });
    }
    if (payload.type === 'session.created' || payload.type === 'session.updated') {
      await this.writeEvent(payload.type, 'Realtime session state updated', payload.session || payload);
    }
    if (payload.type === 'response.created') {
      await this.writeEvent('response.created', 'Realtime response started', payload.response || payload);
    }
    if (payload.type === 'response.done') {
      await this.writeEvent('response.done', 'Realtime response completed', payload.response || payload);
    }
    if (payload.type === 'error') {
      await this.writeEvent('openai.error', 'OpenAI Realtime error', payload);
      this.broadcast({ type: 'call.error', call_id: this.callId, error: payload.error || payload });
    }
  }

  async processCallerTranscript(payload) {
    const type = payload?.type || '';
    if (type === 'conversation.item.input_audio_transcription.delta') {
      const delta = payload.delta || payload.text || '';
      this.currentCallerText = appendText(this.currentCallerText, delta);
      this.broadcast({ type: 'transcript.delta', call_id: this.callId, speaker: 'caller', delta, partial: this.currentCallerText });
      return true;
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      const transcript = payload.transcript || this.currentCallerText;
      await this.recordTranscriptLine('caller', transcript, payload);
      this.currentCallerText = '';
      return true;
    }
    return false;
  }

  async processAgentTranscript(payload) {
    const type = payload?.type || '';
    if (type === 'response.output_audio_transcript.delta') {
      const delta = payload.delta || payload.text || '';
      this.currentAgentText = appendText(this.currentAgentText, delta);
      this.broadcast({ type: 'transcript.delta', call_id: this.callId, speaker: 'agent', delta, partial: this.currentAgentText });
      return true;
    }
    if (type === 'response.output_audio_transcript.done') {
      const transcript = payload.transcript || this.currentAgentText;
      await this.recordTranscriptLine('agent', transcript, payload);
      this.currentAgentText = '';
      return true;
    }
    return false;
  }

  async recordTranscriptLine(speaker, text, raw) {
    const normalized = normalizeText(text).trim();
    if (!normalized) return;
    this.seq += 1;
    const segment = {
      call_id: this.callId,
      seq: this.seq,
      ts: Date.now(),
      speaker,
      text: normalized,
      raw_json: JSON.stringify(raw || {})
    };
    const inserted = await insertTranscript(this.env, segment);
    if (inserted) {
      await this.saveRuntimeState({ seq: this.seq });
      this.broadcast({
        type: 'transcript.segment',
        segment: { seq: segment.seq, ts: segment.ts, speaker: segment.speaker, text: segment.text }
      });
    }
  }

  handleToolCallDelta(delta) {
    const toolCallId = delta.tool_call_id || delta.id || delta.call_id;
    if (!toolCallId) return;
    const entry = this.pendingToolCalls.get(toolCallId) || { id: toolCallId, name: delta.name, arguments: '' };
    if (delta.name) entry.name = delta.name;
    if (typeof delta.arguments === 'string') entry.arguments = `${entry.arguments || ''}${delta.arguments}`;
    if (delta.completed || delta.done || delta.status === 'completed') {
      entry.completed = true;
    }
    this.pendingToolCalls.set(toolCallId, entry);
    if (entry.completed) this.state.waitUntil(this.executeToolCall(toolCallId));
  }

  handleToolCallDone(payload) {
    const toolCallId = payload?.tool_call_id || payload?.id || payload?.call_id;
    if (toolCallId) this.state.waitUntil(this.executeToolCall(toolCallId));
  }

  async executeToolCall(toolCallId) {
    const toolCall = this.pendingToolCalls.get(toolCallId);
    if (!toolCall) return;
    this.pendingToolCalls.delete(toolCallId);
    if (toolCall.name !== 'transfer_to_human') return;
    let args = {};
    if (toolCall.arguments) {
      try {
        args = JSON.parse(toolCall.arguments);
      } catch (_err) {
        args = {};
      }
    }
    await this.handleTransfer(new Request('https://call-room/transfer', {
      method: 'POST',
      body: JSON.stringify({ ...args, silent: false })
    }));
  }

  sendSystemResponse(instructions) {
    if (!instructions) return;
    this.sendOpenAI({
      type: 'response.create',
      response: { instructions }
    });
  }

  sendOpenAI(payload) {
    if (!this.openaiWs || this.openaiWs.readyState !== WebSocket.OPEN) return false;
    this.openaiWs.send(JSON.stringify(payload));
    return true;
  }

  async markStatus(status, extra = {}) {
    const ts = nowSeconds();
    this.call = {
      ...(this.call || {}),
      call_id: this.callId,
      status,
      ts,
      ended_at: status === 'ended' || status === 'failed' ? ts : this.call?.ended_at || null
    };
    await upsertCall(this.env, {
      ...this.call,
      event: status === 'ended' || status === 'failed' ? 'end' : 'status',
      status,
      ts,
      ...extra
    });
    await this.writeEvent(`call.${status}`, `Call status changed to ${status}`, extra);
    await this.saveRuntimeState({ status });
    this.broadcast({ type: 'call.status', call_id: this.callId, status, ended_at: this.call.ended_at || null });
  }

  async writeEvent(type, summary, raw = null) {
    if (!this.callId) return;
    await insertCallEvent(this.env, {
      call_id: this.callId,
      ts: Date.now(),
      type,
      summary,
      raw_json: raw ? JSON.stringify(raw) : null
    });
  }

  webSocketMessage(ws, message) {
    let payload;
    try {
      payload = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    } catch (_err) {
      return;
    }
    if (payload?.type === 'ping') {
      this.safeSend(ws, { type: 'pong', t: payload.t || Date.now() });
    }
  }

  webSocketClose(ws) {
    try {
      ws.close();
    } catch (_err) {
      // The runtime may already have closed it.
    }
  }

  webSocketError(ws) {
    try {
      ws.close(1011, 'WebSocket error');
    } catch (_err) {
      // The runtime may already have closed it.
    }
  }

  broadcast(payload) {
    for (const ws of this.state.getWebSockets()) {
      this.safeSend(ws, payload);
    }
  }

  safeSend(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch (_err) {
      try {
        ws.close();
      } catch (_closeErr) {
        // Nothing else to do.
      }
    }
  }
}
