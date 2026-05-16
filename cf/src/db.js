export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export function toSeconds(value) {
  if (!value) return nowSeconds();
  const num = Number(value);
  if (!Number.isFinite(num)) return nowSeconds();
  if (num > 1e12) return Math.floor(num / 1000);
  return Math.floor(num);
}

export function toInteger(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.floor(num);
}

export function clamp(value, min, max, fallback) {
  const num = toInteger(value, fallback);
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

export function toFlag(value, fallback = 0) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value ? 1 : 0;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === '1' || lowered === 'true' || lowered === 'yes') return 1;
    if (lowered === '0' || lowered === 'false' || lowered === 'no') return 0;
  }
  return fallback ? 1 : 0;
}

export function encodeCursor(payload) {
  return btoa(JSON.stringify(payload));
}

export function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    return JSON.parse(atob(cursor));
  } catch (_err) {
    return null;
  }
}

export async function fetchCalls(env, { status, statuses, limit, cursor, direction, from, to, calledNumber, callerNumber, routeId }) {
  const params = [];
  const where = [];

  if (Array.isArray(statuses) && statuses.length) {
    where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  } else if (status) {
    where.push('status = ?');
    params.push(status);
  }

  if (direction) {
    where.push('direction = ?');
    params.push(direction);
  }

  if (from) {
    where.push('started_at >= ?');
    params.push(toSeconds(from));
  }

  if (to) {
    where.push('started_at <= ?');
    params.push(toSeconds(to));
  }

  if (calledNumber) {
    where.push('called_number = ?');
    params.push(calledNumber);
  }

  if (callerNumber) {
    where.push('caller_number = ?');
    params.push(callerNumber);
  }

  if (routeId) {
    where.push('route_id = ?');
    params.push(routeId);
  }

  if (cursor?.started_at && cursor?.call_id) {
    where.push('(started_at < ? OR (started_at = ? AND call_id < ?))');
    params.push(cursor.started_at, cursor.started_at, cursor.call_id);
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const pageLimit = limit + 1;

  const query = `
    SELECT
      call_id,
      status,
      started_at,
      accepted_at,
      ended_at,
      from_uri,
      to_uri,
      called_number,
      caller_number,
      provider,
      conference_name,
      launch_id,
      template_id,
      route_id,
      prompt_version_id,
      transferred_at,
      summary,
      direction,
      last_seq,
      updated_at
    FROM calls
    ${whereClause}
    ORDER BY started_at DESC, call_id DESC
    LIMIT ?
  `;
  params.push(pageLimit);

  const result = await env.DB.prepare(query).bind(...params).all();
  const rows = result?.results || [];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;

  let nextCursor = null;
  if (hasMore) {
    const last = items[items.length - 1];
    nextCursor = encodeCursor({ started_at: last.started_at, call_id: last.call_id });
  }

  return { items, next_cursor: nextCursor };
}

export async function fetchActiveCalls(env, { limit = 100 } = {}) {
  return fetchCalls(env, {
    statuses: ['incoming', 'accepting', 'accepted', 'sideband_connecting', 'live', 'active', 'transferring', 'reconnecting'],
    limit,
    cursor: null
  });
}

export async function fetchCall(env, callId) {
  const result = await env.DB.prepare(
    `SELECT
      call_id,
      status,
      started_at,
      accepted_at,
      ended_at,
      from_uri,
      to_uri,
      called_number,
      caller_number,
      openai_call_id,
      sip_call_id,
      provider,
      conference_name,
      call_token,
      launch_id,
      template_id,
      route_id,
      prompt_version_id,
      runtime_instructions,
      transfer_target_uri,
      transferred_at,
      summary,
      metadata_json,
      direction,
      last_seq,
      created_at,
      updated_at
    FROM calls
    WHERE call_id = ?`
  )
    .bind(callId)
    .first();
  return result || null;
}

export async function fetchCallRoute(env, routeId) {
  if (!routeId) return null;
  const result = await env.DB.prepare(
    `SELECT id, name, called_number, caller_number, caller_group_id, priority, model, voice,
            reasoning_effort, transcription_model, transcription_delay, turn_detection_type,
            prompt_template, transfer_target_uri, enabled, created_at, updated_at
     FROM prompt_routes
     WHERE id = ?`
  )
    .bind(routeId)
    .first();
  return result || null;
}

export async function fetchPromptVersion(env, promptVersionId) {
  if (!promptVersionId) return null;
  const result = await env.DB.prepare(
    `SELECT id, route_id, version, prompt_template, changed_by, change_note, created_at
     FROM prompt_versions
     WHERE id = ?`
  )
    .bind(promptVersionId)
    .first();
  return result || null;
}

export async function fetchCallEvents(env, callId, limit = 100) {
  const result = await env.DB.prepare(
    `SELECT event_id, call_id, ts, type, summary, raw_json
     FROM call_events
     WHERE call_id = ?
     ORDER BY ts ASC
     LIMIT ?`
  )
    .bind(callId, limit)
    .all();
  return result?.results || [];
}

export async function fetchTranscript(env, callId, afterSeq, limit) {
  const result = await env.DB.prepare(
    'SELECT seq, ts, speaker, text FROM transcript_segments WHERE call_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
  )
    .bind(callId, afterSeq, limit)
    .all();
  return result?.results || [];
}

export async function upsertCall(env, payload) {
  const status = payload.status || 'incoming';
  const ts = toSeconds(payload.ts);
  const startedAt = payload.event === 'start' ? ts : payload.started_at ? toSeconds(payload.started_at) : null;
  const endedAt = payload.event === 'end' ? ts : payload.ended_at ? toSeconds(payload.ended_at) : null;
  const createdAt = payload.created_at ? toSeconds(payload.created_at) : ts;

  const query = `
    INSERT INTO calls (
      call_id,
      status,
      started_at,
      accepted_at,
      ended_at,
      from_uri,
      to_uri,
      called_number,
      caller_number,
      openai_call_id,
      sip_call_id,
      provider,
      conference_name,
      call_token,
      launch_id,
      template_id,
      route_id,
      prompt_version_id,
      runtime_instructions,
      transfer_target_uri,
      transferred_at,
      summary,
      metadata_json,
      direction,
      last_seq,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(call_id) DO UPDATE SET
      status = excluded.status,
      started_at = COALESCE(calls.started_at, excluded.started_at),
      accepted_at = COALESCE(excluded.accepted_at, calls.accepted_at),
      ended_at = COALESCE(excluded.ended_at, calls.ended_at),
      from_uri = COALESCE(excluded.from_uri, calls.from_uri),
      to_uri = COALESCE(excluded.to_uri, calls.to_uri),
      called_number = COALESCE(excluded.called_number, calls.called_number),
      caller_number = COALESCE(excluded.caller_number, calls.caller_number),
      openai_call_id = COALESCE(excluded.openai_call_id, calls.openai_call_id),
      sip_call_id = COALESCE(excluded.sip_call_id, calls.sip_call_id),
      provider = COALESCE(excluded.provider, calls.provider),
      conference_name = COALESCE(excluded.conference_name, calls.conference_name),
      call_token = COALESCE(excluded.call_token, calls.call_token),
      launch_id = COALESCE(excluded.launch_id, calls.launch_id),
      template_id = COALESCE(excluded.template_id, calls.template_id),
      route_id = COALESCE(excluded.route_id, calls.route_id),
      prompt_version_id = COALESCE(excluded.prompt_version_id, calls.prompt_version_id),
      runtime_instructions = COALESCE(excluded.runtime_instructions, calls.runtime_instructions),
      transfer_target_uri = COALESCE(excluded.transfer_target_uri, calls.transfer_target_uri),
      transferred_at = COALESCE(excluded.transferred_at, calls.transferred_at),
      summary = COALESCE(excluded.summary, calls.summary),
      metadata_json = COALESCE(excluded.metadata_json, calls.metadata_json),
      direction = COALESCE(excluded.direction, calls.direction),
      last_seq = MAX(calls.last_seq, excluded.last_seq),
      updated_at = excluded.updated_at
  `;

  await env.DB.prepare(query)
    .bind(
      payload.call_id,
      status,
      startedAt,
      payload.accepted_at ? toSeconds(payload.accepted_at) : null,
      endedAt,
      payload.from_uri || null,
      payload.to_uri || null,
      payload.called_number || null,
      payload.caller_number || null,
      payload.openai_call_id || payload.call_id,
      payload.sip_call_id || null,
      payload.provider || null,
      payload.conference_name || null,
      payload.call_token || null,
      payload.launch_id || null,
      payload.template_id || null,
      payload.route_id || null,
      payload.prompt_version_id || null,
      payload.runtime_instructions || null,
      payload.transfer_target_uri || null,
      payload.transferred_at ? toSeconds(payload.transferred_at) : null,
      payload.summary || null,
      payload.metadata_json || null,
      payload.direction || null,
      payload.last_seq || 0,
      createdAt,
      ts
    )
    .run();

  return { status, ts, ended_at: endedAt };
}

export async function insertTranscript(env, payload) {
  const query = `
    INSERT OR IGNORE INTO transcript_segments (call_id, seq, ts, speaker, text, raw_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `;
  const result = await env.DB.prepare(query)
    .bind(
      payload.call_id,
      payload.seq,
      payload.ts,
      payload.speaker,
      payload.text,
      payload.raw_json || null
    )
    .run();

  const changes = result?.meta?.changes || result?.meta?.changed_db || result?.changes || 0;
  const inserted = changes > 0;

  if (inserted) {
    await env.DB.prepare(
      'UPDATE calls SET last_seq = MAX(last_seq, ?), updated_at = ? WHERE call_id = ?'
    )
      .bind(payload.seq, toSeconds(payload.ts), payload.call_id)
      .run();
  }

  return inserted;
}

export async function insertCallEvent(env, payload) {
    await env.DB.prepare(
      `INSERT INTO call_events (event_id, call_id, ts, type, summary, raw_json)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        payload.event_id || crypto.randomUUID(),
        payload.call_id,
        toSeconds(payload.ts),
        payload.type,
        payload.summary || null,
        payload.raw_json || null
      )
      .run();
}

export async function fetchCallerGroups(env) {
  const groups = await env.DB.prepare(
    `SELECT id, name, description, created_at, updated_at
     FROM caller_groups
     ORDER BY name ASC`
  ).all();
  const members = await env.DB.prepare(
    `SELECT id, group_id, caller_number, label, created_at
     FROM caller_group_members
     ORDER BY caller_number ASC`
  ).all();
  const byGroup = new Map();
  for (const member of members?.results || []) {
    if (!byGroup.has(member.group_id)) byGroup.set(member.group_id, []);
    byGroup.get(member.group_id).push(member);
  }
  return (groups?.results || []).map((group) => ({
    ...group,
    members: byGroup.get(group.id) || []
  }));
}

export async function upsertCallerGroup(env, payload) {
  const existing = await env.DB.prepare('SELECT id, created_at FROM caller_groups WHERE id = ?')
    .bind(payload.id)
    .first();
  const ts = nowSeconds();
  await env.DB.prepare(
    `INSERT INTO caller_groups (id, name, description, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       updated_at = excluded.updated_at`
  )
    .bind(payload.id, payload.name, payload.description || null, existing?.created_at || ts, ts)
    .run();

  if (Array.isArray(payload.members)) {
    await env.DB.prepare('DELETE FROM caller_group_members WHERE group_id = ?').bind(payload.id).run();
    for (const member of payload.members) {
      await env.DB.prepare(
        `INSERT INTO caller_group_members (id, group_id, caller_number, label, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
        .bind(crypto.randomUUID(), payload.id, member.caller_number, member.label || null, ts)
        .run();
    }
  }

  return (await fetchCallerGroups(env)).find((group) => group.id === payload.id) || null;
}

export async function resolvePromptRoute(env, { calledNumber, callerNumber }) {
    const direct = await env.DB.prepare(
      `SELECT pr.*, NULL AS group_name
       FROM prompt_routes pr
       WHERE pr.enabled = 1
         AND pr.called_number = ?
         AND pr.caller_number = ?
       ORDER BY pr.priority ASC, pr.updated_at DESC
       LIMIT 1`
    )
      .bind(calledNumber || null, callerNumber || null)
      .first();
    if (direct) return direct;

    const groupMatch = await env.DB.prepare(
      `SELECT pr.*, cg.name AS group_name
       FROM prompt_routes pr
       JOIN caller_group_members cgm ON cgm.group_id = pr.caller_group_id
       JOIN caller_groups cg ON cg.id = pr.caller_group_id
       WHERE pr.enabled = 1
         AND pr.called_number = ?
         AND cgm.caller_number = ?
       ORDER BY pr.priority ASC, pr.updated_at DESC
       LIMIT 1`
    )
      .bind(calledNumber || null, callerNumber || null)
      .first();
    if (groupMatch) return groupMatch;

    const calledDefault = await env.DB.prepare(
      `SELECT pr.*, NULL AS group_name
       FROM prompt_routes pr
       WHERE pr.enabled = 1
         AND pr.called_number = ?
         AND pr.caller_number IS NULL
         AND pr.caller_group_id IS NULL
       ORDER BY pr.priority ASC, pr.updated_at DESC
       LIMIT 1`
    )
      .bind(calledNumber || null)
      .first();
    if (calledDefault) return calledDefault;

    const globalDefault = await env.DB.prepare(
      `SELECT pr.*, NULL AS group_name
       FROM prompt_routes pr
       WHERE pr.enabled = 1
         AND pr.called_number IS NULL
         AND pr.caller_number IS NULL
         AND pr.caller_group_id IS NULL
       ORDER BY pr.priority ASC, pr.updated_at DESC
       LIMIT 1`
    ).first();
    return globalDefault || null;
}

export async function createPromptVersion(env, route, { changedBy = 'system', changeNote = 'route update' } = {}) {
    const latest = await env.DB.prepare(
      'SELECT COALESCE(MAX(version), 0) AS version FROM prompt_versions WHERE route_id = ?'
    )
      .bind(route.id)
      .first();
    const nextVersion = Number(latest?.version || 0) + 1;
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO prompt_versions (id, route_id, version, prompt_template, changed_by, change_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, route.id, nextVersion, route.prompt_template, changedBy, changeNote, nowSeconds())
      .run();
    return { id, version: nextVersion };
}

export async function fetchPhoneNumbers(env) {
  const result = await env.DB.prepare(
    `SELECT
      pn.id,
      pn.phone_number,
      pn.display_name,
      pn.default_route_id,
      pr.name AS default_route_name,
      pn.enabled,
      pn.notes,
      pn.created_at,
      pn.updated_at
    FROM phone_numbers pn
    LEFT JOIN prompt_routes pr ON pr.id = pn.default_route_id
    ORDER BY pn.enabled DESC, pn.phone_number ASC`
  ).all();
  return result?.results || [];
}

export async function upsertPhoneNumber(env, payload) {
  const ts = nowSeconds();
  await env.DB.prepare(
    `INSERT INTO phone_numbers (
      id, phone_number, display_name, default_route_id, enabled, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      phone_number = excluded.phone_number,
      display_name = excluded.display_name,
      default_route_id = excluded.default_route_id,
      enabled = excluded.enabled,
      notes = excluded.notes,
      updated_at = excluded.updated_at`
  )
    .bind(
      payload.id,
      payload.phone_number,
      payload.display_name,
      payload.default_route_id || null,
      toFlag(payload.enabled, 1),
      payload.notes || null,
      ts,
      ts
    )
    .run();

  return env.DB.prepare(
    `SELECT
      pn.id,
      pn.phone_number,
      pn.display_name,
      pn.default_route_id,
      pr.name AS default_route_name,
      pn.enabled,
      pn.notes,
      pn.created_at,
      pn.updated_at
    FROM phone_numbers pn
    LEFT JOIN prompt_routes pr ON pr.id = pn.default_route_id
    WHERE pn.id = ?`
  )
    .bind(payload.id)
    .first();
}

export async function fetchPromptRoutes(env) {
  const result = await env.DB.prepare(
    `SELECT
      pr.id,
      pr.name,
      pr.called_number,
      pn.display_name AS called_number_name,
      pr.caller_number,
      pr.caller_group_id,
      cg.name AS caller_group_name,
      pr.priority,
      pr.model,
      pr.voice,
      pr.reasoning_effort,
      pr.transcription_model,
      pr.transcription_delay,
      pr.turn_detection_type,
      pr.prompt_template,
      pr.transfer_target_uri,
      pr.enabled,
      pr.created_at,
      pr.updated_at,
      COALESCE(MAX(pv.version), 0) AS latest_version
    FROM prompt_routes pr
    LEFT JOIN phone_numbers pn ON pn.phone_number = pr.called_number
    LEFT JOIN caller_groups cg ON cg.id = pr.caller_group_id
    LEFT JOIN prompt_versions pv ON pv.route_id = pr.id
    GROUP BY pr.id
    ORDER BY pr.enabled DESC, pr.priority ASC, pr.updated_at DESC`
  ).all();
  return result?.results || [];
}

export async function fetchPromptRoute(env, routeId) {
  const result = await env.DB.prepare(
    `SELECT
      pr.id,
      pr.name,
      pr.called_number,
      pr.caller_number,
      pr.caller_group_id,
      pr.priority,
      pr.model,
      pr.voice,
      pr.reasoning_effort,
      pr.transcription_model,
      pr.transcription_delay,
      pr.turn_detection_type,
      pr.prompt_template,
      pr.transfer_target_uri,
      pr.enabled,
      pr.created_at,
      pr.updated_at
    FROM prompt_routes pr
    WHERE pr.id = ?`
  )
    .bind(routeId)
    .first();
  return result || null;
}

export async function upsertPromptRoute(env, payload) {
  const existing = await fetchPromptRoute(env, payload.id);
  const ts = nowSeconds();

  await env.DB.prepare(
    `INSERT INTO prompt_routes (
      id, name, called_number, caller_number, caller_group_id, priority, model, voice,
      reasoning_effort, transcription_model, transcription_delay, turn_detection_type,
      prompt_template, transfer_target_uri, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      called_number = excluded.called_number,
      caller_number = excluded.caller_number,
      caller_group_id = excluded.caller_group_id,
      priority = excluded.priority,
      model = excluded.model,
      voice = excluded.voice,
      reasoning_effort = excluded.reasoning_effort,
      transcription_model = excluded.transcription_model,
      transcription_delay = excluded.transcription_delay,
      turn_detection_type = excluded.turn_detection_type,
      prompt_template = excluded.prompt_template,
      transfer_target_uri = excluded.transfer_target_uri,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at`
  )
    .bind(
      payload.id,
      payload.name,
      payload.called_number || null,
      payload.caller_number || null,
      payload.caller_group_id || null,
      payload.priority,
      payload.model,
      payload.voice || null,
      payload.reasoning_effort || null,
      payload.transcription_model || null,
      payload.transcription_delay || null,
      payload.turn_detection_type || null,
      payload.prompt_template,
      payload.transfer_target_uri || null,
      toFlag(payload.enabled, 1),
      existing?.created_at || ts,
      ts
    )
    .run();

  const route = await fetchPromptRoute(env, payload.id);
  return {
    route,
    promptChanged: !existing || existing.prompt_template !== payload.prompt_template
  };
}

export async function fetchPromptVersions(env, routeId, limit = 20) {
  const result = await env.DB.prepare(
    `SELECT id, route_id, version, prompt_template, changed_by, change_note, created_at
     FROM prompt_versions
     WHERE route_id = ?
     ORDER BY version DESC
     LIMIT ?`
  )
    .bind(routeId, limit)
    .all();
  return result?.results || [];
}

export async function ensureDefaultRoute(env, promptTemplate) {
    const existing = await env.DB.prepare(
      `SELECT * FROM prompt_routes
       WHERE called_number IS NULL AND caller_number IS NULL AND caller_group_id IS NULL
       ORDER BY priority ASC
       LIMIT 1`
    ).first();
    if (existing) return existing;

    const ts = nowSeconds();
    const route = {
      id: 'global_default',
      name: 'Global default',
      model: 'gpt-realtime-2',
      voice: 'marin',
      reasoning_effort: 'low',
      transcription_model: 'gpt-realtime-whisper',
      transcription_delay: 'low',
      turn_detection_type: 'semantic_vad',
      prompt_template: promptTemplate,
      transfer_target_uri: null
    };

    await env.DB.prepare(
      `INSERT INTO prompt_routes (
        id, name, priority, model, voice, reasoning_effort, transcription_model,
        transcription_delay, turn_detection_type, prompt_template, transfer_target_uri,
        enabled, created_at, updated_at
      ) VALUES (?, ?, 1000, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
      .bind(
        route.id,
        route.name,
        route.model,
        route.voice,
        route.reasoning_effort,
        route.transcription_model,
        route.transcription_delay,
        route.turn_detection_type,
        route.prompt_template,
        route.transfer_target_uri,
        ts,
        ts
      )
      .run();

    return route;
}

export async function fetchPromptTemplates(env, { includeInactive = true } = {}) {
  const whereClause = includeInactive ? '' : 'WHERE is_active = 1';
  const result = await env.DB.prepare(
    `SELECT
      template_id,
      name,
      description,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      is_active,
      is_default,
      created_at,
      updated_at
    FROM prompt_templates
    ${whereClause}
    ORDER BY is_default DESC, updated_at DESC, template_id ASC`
  ).all();
  return result?.results || [];
}

export async function fetchPromptTemplate(env, templateId) {
  const result = await env.DB.prepare(
    `SELECT
      template_id,
      name,
      description,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      is_active,
      is_default,
      created_at,
      updated_at
    FROM prompt_templates
    WHERE template_id = ?`
  )
    .bind(templateId)
    .first();
  return result || null;
}

export async function fetchDefaultPromptTemplate(env) {
  const result = await env.DB.prepare(
    `SELECT
      template_id,
      name,
      description,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      is_active,
      is_default,
      created_at,
      updated_at
    FROM prompt_templates
    WHERE is_default = 1 AND is_active = 1
    ORDER BY updated_at DESC
    LIMIT 1`
  ).first();
  return result || null;
}

export async function createPromptTemplate(env, payload) {
  const ts = nowSeconds();
  const requestedDefault = toFlag(payload.is_default, 0);
  const isActive = toFlag(payload.is_active, 1);

  const defaults = await env.DB.prepare(
    'SELECT template_id FROM prompt_templates WHERE is_default = 1 AND is_active = 1 LIMIT 1'
  ).first();

  let isDefault = requestedDefault;
  if (!isDefault && !defaults && isActive) {
    isDefault = 1;
  }

  if (isDefault) {
    await env.DB.prepare('UPDATE prompt_templates SET is_default = 0 WHERE is_default = 1').run();
  }

  await env.DB.prepare(
    `INSERT INTO prompt_templates (
      template_id,
      name,
      description,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      is_active,
      is_default,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      payload.template_id,
      payload.name,
      payload.description || null,
      payload.instruction_block,
      payload.opening_script || null,
      payload.voice_override || null,
      payload.model_override || null,
      isActive,
      isDefault,
      ts,
      ts
    )
    .run();

  return fetchPromptTemplate(env, payload.template_id);
}

export async function updatePromptTemplate(env, templateId, payload) {
  const existing = await fetchPromptTemplate(env, templateId);
  if (!existing) {
    return null;
  }

  const ts = nowSeconds();
  const isActive = payload.is_active === undefined ? existing.is_active : toFlag(payload.is_active, existing.is_active);
  let isDefault = payload.is_default === undefined ? existing.is_default : toFlag(payload.is_default, existing.is_default);

  if (isDefault) {
    await env.DB.prepare('UPDATE prompt_templates SET is_default = 0 WHERE is_default = 1').run();
  }

  await env.DB.prepare(
    `UPDATE prompt_templates SET
      name = ?,
      description = ?,
      instruction_block = ?,
      opening_script = ?,
      voice_override = ?,
      model_override = ?,
      is_active = ?,
      is_default = ?,
      updated_at = ?
    WHERE template_id = ?`
  )
    .bind(
      payload.name === undefined ? existing.name : payload.name,
      payload.description === undefined ? existing.description : payload.description,
      payload.instruction_block === undefined ? existing.instruction_block : payload.instruction_block,
      payload.opening_script === undefined ? existing.opening_script : payload.opening_script,
      payload.voice_override === undefined ? existing.voice_override : payload.voice_override,
      payload.model_override === undefined ? existing.model_override : payload.model_override,
      isActive,
      isDefault,
      ts,
      templateId
    )
    .run();

  if (!isDefault || !isActive) {
    const defaultTemplate = await fetchDefaultPromptTemplate(env);
    if (!defaultTemplate) {
      const fallback = await env.DB.prepare(
        'SELECT template_id FROM prompt_templates WHERE is_active = 1 ORDER BY updated_at DESC LIMIT 1'
      ).first();
      if (fallback?.template_id) {
        await env.DB.prepare('UPDATE prompt_templates SET is_default = 1 WHERE template_id = ?')
          .bind(fallback.template_id)
          .run();
      }
    }
  }

  return fetchPromptTemplate(env, templateId);
}

export async function deletePromptTemplate(env, templateId) {
  const existing = await fetchPromptTemplate(env, templateId);
  if (!existing) {
    return false;
  }

  await env.DB.prepare('DELETE FROM prompt_templates WHERE template_id = ?').bind(templateId).run();

  if (existing.is_default) {
    const fallback = await env.DB.prepare(
      'SELECT template_id FROM prompt_templates WHERE is_active = 1 ORDER BY updated_at DESC LIMIT 1'
    ).first();
    if (fallback?.template_id) {
      await env.DB.prepare('UPDATE prompt_templates SET is_default = 1 WHERE template_id = ?')
        .bind(fallback.template_id)
        .run();
    }
  }

  return true;
}

export async function createOutboundLaunch(env, payload) {
  const ts = nowSeconds();

  await env.DB.prepare(
    `INSERT INTO outbound_launches (
      launch_id,
      status,
      template_id,
      target_e164,
      callee_name,
      objective_note,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      created_at,
      updated_at,
      last_event_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      payload.launch_id,
      payload.status || 'requested',
      payload.template_id,
      payload.target_e164,
      payload.callee_name || null,
      payload.objective_note || null,
      payload.instruction_block,
      payload.opening_script || null,
      payload.voice_override || null,
      payload.model_override || null,
      ts,
      ts,
      payload.last_event_json || null
    )
    .run();

  return fetchOutboundLaunch(env, payload.launch_id);
}

export async function fetchOutboundLaunch(env, launchId) {
  const result = await env.DB.prepare(
    `SELECT
      launch_id,
      status,
      template_id,
      target_e164,
      callee_name,
      objective_note,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      twilio_call_sid,
      openai_call_id,
      error_code,
      error_message,
      created_at,
      updated_at,
      answered_at,
      ended_at,
      last_event_json
    FROM outbound_launches
    WHERE launch_id = ?`
  )
    .bind(launchId)
    .first();

  return result || null;
}

export async function fetchOutboundLaunches(env, { status, limit, cursor }) {
  const params = [];
  const where = [];

  if (status) {
    where.push('status = ?');
    params.push(status);
  }

  if (cursor?.created_at && cursor?.launch_id) {
    where.push('(created_at < ? OR (created_at = ? AND launch_id < ?))');
    params.push(cursor.created_at, cursor.created_at, cursor.launch_id);
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const pageLimit = limit + 1;

  const query = `
    SELECT
      launch_id,
      status,
      template_id,
      target_e164,
      callee_name,
      objective_note,
      opening_script,
      voice_override,
      model_override,
      twilio_call_sid,
      openai_call_id,
      error_code,
      error_message,
      created_at,
      updated_at,
      answered_at,
      ended_at
    FROM outbound_launches
    ${whereClause}
    ORDER BY created_at DESC, launch_id DESC
    LIMIT ?
  `;
  params.push(pageLimit);

  const result = await env.DB.prepare(query).bind(...params).all();
  const rows = result?.results || [];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;

  let nextCursor = null;
  if (hasMore) {
    const last = items[items.length - 1];
    nextCursor = encodeCursor({ created_at: last.created_at, launch_id: last.launch_id });
  }

  return { items, next_cursor: nextCursor };
}

export async function updateOutboundLaunch(env, launchId, updates) {
  const existing = await fetchOutboundLaunch(env, launchId);
  if (!existing) {
    return null;
  }

  const ts = nowSeconds();
  const status = updates.status || existing.status;

  const terminalStatuses = new Set(['completed', 'failed', 'busy', 'no-answer', 'canceled']);
  const endedAt =
    updates.ended_at !== undefined
      ? (updates.ended_at ? toSeconds(updates.ended_at) : null)
      : terminalStatuses.has(status)
        ? (existing.ended_at || ts)
        : existing.ended_at;

  const answeredAt =
    updates.answered_at !== undefined
      ? (updates.answered_at ? toSeconds(updates.answered_at) : null)
      : (status === 'answered' || status === 'in-progress')
        ? (existing.answered_at || ts)
        : existing.answered_at;

  await env.DB.prepare(
    `UPDATE outbound_launches SET
      status = ?,
      template_id = ?,
      target_e164 = ?,
      callee_name = ?,
      objective_note = ?,
      instruction_block = ?,
      opening_script = ?,
      voice_override = ?,
      model_override = ?,
      twilio_call_sid = ?,
      openai_call_id = ?,
      error_code = ?,
      error_message = ?,
      updated_at = ?,
      answered_at = ?,
      ended_at = ?,
      last_event_json = ?
    WHERE launch_id = ?`
  )
    .bind(
      status,
      updates.template_id || existing.template_id,
      updates.target_e164 || existing.target_e164,
      updates.callee_name === undefined ? existing.callee_name : updates.callee_name,
      updates.objective_note === undefined ? existing.objective_note : updates.objective_note,
      updates.instruction_block || existing.instruction_block,
      updates.opening_script === undefined ? existing.opening_script : updates.opening_script,
      updates.voice_override === undefined ? existing.voice_override : updates.voice_override,
      updates.model_override === undefined ? existing.model_override : updates.model_override,
      updates.twilio_call_sid || existing.twilio_call_sid,
      updates.openai_call_id || existing.openai_call_id,
      updates.error_code === undefined ? existing.error_code : updates.error_code,
      updates.error_message === undefined ? existing.error_message : updates.error_message,
      ts,
      answeredAt,
      endedAt,
      updates.last_event_json === undefined ? existing.last_event_json : updates.last_event_json,
      launchId
    )
    .run();

  return fetchOutboundLaunch(env, launchId);
}

export async function fetchOutboundLaunchContext(env, launchId) {
  const launch = await env.DB.prepare(
    `SELECT
      launch_id,
      status,
      template_id,
      target_e164,
      callee_name,
      objective_note,
      instruction_block,
      opening_script,
      voice_override,
      model_override,
      twilio_call_sid,
      openai_call_id,
      error_code,
      error_message,
      created_at,
      updated_at,
      answered_at,
      ended_at
    FROM outbound_launches
    WHERE launch_id = ?`
  )
    .bind(launchId)
    .first();

  if (!launch) return null;

  const template = await fetchPromptTemplate(env, launch.template_id);

  return {
    launch,
    template
  };
}
