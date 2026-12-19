/** foreignKeysOff: the migration rebuilds a parent table, so cascades must not fire while the old table is dropped. */
export interface Migration { version: number; sql: string; foreignKeysOff?: boolean; }

export const migrations: Migration[] = [{
  version: 1,
  sql: `
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      profile TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE tunnels (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      name TEXT,
      uuid TEXT UNIQUE,
      hostname TEXT,
      local_url TEXT,
      config_path TEXT,
      credentials_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE workflow_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      current_step TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE workflow_steps (
      id TEXT PRIMARY KEY,
      workflow_run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      effects_json TEXT NOT NULL,
      safe_result_json TEXT NOT NULL,
      error_json TEXT,
      started_at TEXT,
      finished_at TEXT,
      UNIQUE(workflow_run_id, name)
    );
    CREATE TABLE process_sessions (
      id TEXT PRIMARY KEY,
      tunnel_id TEXT REFERENCES tunnels(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      process_key TEXT NOT NULL,
      pid INTEGER,
      executable TEXT,
      argv_fingerprint TEXT,
      state TEXT NOT NULL,
      ephemeral_url TEXT,
      ephemeral_url_expired INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      stopped_at TEXT
    );
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      workflow_run_id TEXT REFERENCES workflow_runs(id) ON DELETE CASCADE,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      safe_data_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE installations (
      id TEXT PRIMARY KEY,
      component TEXT NOT NULL UNIQUE,
      version TEXT NOT NULL,
      checked_at TEXT NOT NULL
    );
  `,
}, {
  version: 2,
  sql: `
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE cloudflare_accounts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      account_tag TEXT,
      cert_path TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unverified',
      last_verified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    ALTER TABLE tunnels ADD COLUMN account_id TEXT REFERENCES cloudflare_accounts(id) ON DELETE SET NULL;
    ALTER TABLE projects ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0;
  `,
}, {
  version: 3,
  sql: `
    ALTER TABLE tunnels ADD COLUMN origin_json TEXT;
    ALTER TABLE tunnels ADD COLUMN allowed_emails_json TEXT;
    ALTER TABLE tunnels ADD COLUMN routed_hostname TEXT;
    CREATE INDEX IF NOT EXISTS events_project_created ON events(project_id, created_at);
  `,
}, {
  version: 4,
  sql: `
    ALTER TABLE tunnels ADD COLUMN access_json TEXT;
  `,
}, {
  version: 5,
  sql: `
    ALTER TABLE cloudflare_accounts ADD COLUMN alerts_json TEXT;
  `,
}, {
  version: 6,
  sql: `
    ALTER TABLE tunnels ADD COLUMN offline_json TEXT;
  `,
}, {
  version: 7,
  sql: `
    ALTER TABLE tunnels ADD COLUMN cache_json TEXT;
  `,
}, {
  version: 8,
  sql: `
    ALTER TABLE tunnels ADD COLUMN waf_json TEXT;
  `,
}, {
  // Several subdomains can share one folder and one local port (nginx picks the site by Host header),
  // so a folder no longer limits a project to one tunnel.
  version: 9,
  foreignKeysOff: true,
  sql: `
    CREATE TABLE projects_next (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      path TEXT NOT NULL,
      profile TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      auto_start INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO projects_next(id, display_name, path, profile, created_at, updated_at, auto_start)
      SELECT id, display_name, path, profile, created_at, updated_at, auto_start FROM projects;
    DROP TABLE projects;
    ALTER TABLE projects_next RENAME TO projects;
    CREATE INDEX projects_path ON projects(path);
  `,
}, {
  version: 10,
  sql: `
    ALTER TABLE projects ADD COLUMN folder TEXT;
    ALTER TABLE projects ADD COLUMN tags_json TEXT;
    CREATE INDEX projects_folder ON projects(folder);
  `,
}];
