PRAGMA foreign_keys = ON;

ALTER TABLE calls ADD COLUMN called_number TEXT;
ALTER TABLE calls ADD COLUMN caller_number TEXT;
ALTER TABLE calls ADD COLUMN openai_call_id TEXT;
ALTER TABLE calls ADD COLUMN sip_call_id TEXT;
ALTER TABLE calls ADD COLUMN route_id TEXT;
ALTER TABLE calls ADD COLUMN prompt_version_id TEXT;
ALTER TABLE calls ADD COLUMN runtime_instructions TEXT;
ALTER TABLE calls ADD COLUMN transfer_target_uri TEXT;

CREATE INDEX IF NOT EXISTS calls_called_started
  ON calls(called_number, started_at DESC);

CREATE INDEX IF NOT EXISTS calls_caller_started
  ON calls(caller_number, started_at DESC);

CREATE INDEX IF NOT EXISTS calls_route_started
  ON calls(route_id, started_at DESC);

CREATE TABLE IF NOT EXISTS phone_numbers (
  id TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  default_route_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS caller_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS caller_group_members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  caller_number TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(group_id, caller_number),
  FOREIGN KEY(group_id) REFERENCES caller_groups(id)
);

CREATE TABLE IF NOT EXISTS prompt_routes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  called_number TEXT,
  caller_number TEXT,
  caller_group_id TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  model TEXT NOT NULL DEFAULT 'gpt-realtime-2',
  voice TEXT,
  reasoning_effort TEXT DEFAULT 'low',
  transcription_model TEXT DEFAULT 'gpt-realtime-whisper',
  transcription_delay TEXT DEFAULT 'low',
  turn_detection_type TEXT DEFAULT 'semantic_vad',
  prompt_template TEXT NOT NULL,
  transfer_target_uri TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(caller_group_id) REFERENCES caller_groups(id)
);

CREATE INDEX IF NOT EXISTS prompt_routes_exact
  ON prompt_routes(enabled, called_number, caller_number, priority);

CREATE INDEX IF NOT EXISTS prompt_routes_called_default
  ON prompt_routes(enabled, called_number, priority);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id TEXT PRIMARY KEY,
  route_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  prompt_template TEXT NOT NULL,
  changed_by TEXT,
  change_note TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(route_id, version),
  FOREIGN KEY(route_id) REFERENCES prompt_routes(id)
);

CREATE TABLE IF NOT EXISTS call_events (
  event_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  summary TEXT,
  raw_json TEXT,
  FOREIGN KEY(call_id) REFERENCES calls(call_id)
);

CREATE INDEX IF NOT EXISTS call_events_call_ts
  ON call_events(call_id, ts);

CREATE TABLE IF NOT EXISTS webhook_events (
  webhook_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  call_id TEXT,
  received_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO phone_numbers (
  id, phone_number, display_name, enabled, notes, created_at, updated_at
) VALUES (
  'personal_forwarding_number',
  '+16313491666',
  'Personal forwarding number',
  1,
  'Primary Twilio number for forwarded personal calls.',
  unixepoch(),
  unixepoch()
);

INSERT OR IGNORE INTO prompt_routes (
  id, name, called_number, priority, model, voice, reasoning_effort,
  transcription_model, transcription_delay, turn_detection_type,
  prompt_template, transfer_target_uri, enabled, created_at, updated_at
) VALUES (
  'personal_forwarding_default',
  'Personal forwarding default',
  '+16313491666',
  10,
  'gpt-realtime-2',
  'marin',
  'low',
  'gpt-realtime-whisper',
  'low',
  'semantic_vad',
  '__ENV_DEFAULT_INSTRUCTIONS__',
  NULL,
  1,
  unixepoch(),
  unixepoch()
);

UPDATE phone_numbers
SET default_route_id = 'personal_forwarding_default',
    updated_at = unixepoch()
WHERE phone_number = '+16313491666'
  AND default_route_id IS NULL;
