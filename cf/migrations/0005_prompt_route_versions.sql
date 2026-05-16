INSERT OR IGNORE INTO prompt_versions (
  id, route_id, version, prompt_template, changed_by, change_note, created_at
)
SELECT
  'initial_' || id,
  id,
  1,
  prompt_template,
  'migration',
  'Initial prompt route version',
  updated_at
FROM prompt_routes
WHERE NOT EXISTS (
  SELECT 1 FROM prompt_versions pv WHERE pv.route_id = prompt_routes.id
);
