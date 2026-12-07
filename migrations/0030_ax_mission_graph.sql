-- 0030: AX mission graph (staging/mission branches only).
--
-- Additive and sibling to 0011, never a second mission authority. A graph row only exists for an
-- existing habitat_ax_missions row: the mission aggregate keeps its own id, status, version/CAS token
-- and record_json, and this layer never inserts, updates or re-versions a mission. `command_task_id`
-- points at the existing command engine, which stays the sole authority for claiming, leasing,
-- fencing and completing work; a graph task only records the linkage and the graph's own state.

CREATE TABLE IF NOT EXISTS habitat_ax_mission_graphs (
  mission_id TEXT PRIMARY KEY NOT NULL REFERENCES habitat_ax_missions (id),
  objective_digest TEXT NOT NULL,
  normalized_objective TEXT NOT NULL,
  admitted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habitat_ax_mission_graph_tasks (
  mission_task_id TEXT PRIMARY KEY NOT NULL,
  mission_id TEXT NOT NULL REFERENCES habitat_ax_missions (id),
  command_task_id TEXT REFERENCES habitat_command_tasks (id),
  task_key TEXT NOT NULL,
  capability TEXT NOT NULL,
  depends_on TEXT NOT NULL DEFAULT '[]',
  verification TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'planned',
  ordinal INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (mission_id, task_key),
  UNIQUE (mission_id, ordinal)
);

CREATE INDEX IF NOT EXISTS habitat_ax_mission_graph_tasks_state
  ON habitat_ax_mission_graph_tasks (mission_id, state);

-- Rollback: DROP TABLE IF EXISTS habitat_ax_mission_graph_tasks;
--           DROP INDEX IF EXISTS habitat_ax_mission_graph_tasks_state;
--           DROP TABLE IF EXISTS habitat_ax_mission_graphs;
