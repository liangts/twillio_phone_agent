ALTER TABLE calls ADD COLUMN accepted_at INTEGER;
ALTER TABLE calls ADD COLUMN transferred_at INTEGER;
ALTER TABLE calls ADD COLUMN summary TEXT;
ALTER TABLE calls ADD COLUMN metadata_json TEXT;

CREATE INDEX IF NOT EXISTS calls_started_at
  ON calls(started_at DESC);

CREATE INDEX IF NOT EXISTS calls_status_route_started
  ON calls(status, route_id, started_at DESC);

CREATE INDEX IF NOT EXISTS prompt_routes_caller_number
  ON prompt_routes(caller_number);

CREATE INDEX IF NOT EXISTS prompt_routes_caller_group
  ON prompt_routes(caller_group_id);

ALTER TABLE webhook_events ADD COLUMN event_id TEXT;
ALTER TABLE webhook_events ADD COLUMN processed_at INTEGER;
ALTER TABLE webhook_events ADD COLUMN status TEXT DEFAULT 'received';
ALTER TABLE webhook_events ADD COLUMN raw_json TEXT;

INSERT OR IGNORE INTO prompt_routes (
  id, name, called_number, caller_number, caller_group_id, priority, model, voice,
  reasoning_effort, transcription_model, transcription_delay, turn_detection_type,
  prompt_template, transfer_target_uri, enabled, created_at, updated_at
) VALUES (
  'global_default',
  'Global default',
  NULL,
  NULL,
  NULL,
  1000,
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

INSERT OR IGNORE INTO prompt_versions (
  id, route_id, version, prompt_template, changed_by, change_note, created_at
) VALUES (
  'initial_global_default',
  'global_default',
  1,
  '__ENV_DEFAULT_INSTRUCTIONS__',
  'migration',
  'Initial global default route version',
  unixepoch()
);
