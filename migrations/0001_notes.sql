-- Notes owns its pages: Markdown text in this database, never a JSON tree of blocks. Rights are not here:
-- OpenFGA decides (space and page objects of the shared model). `space_grants` mirrors what Notes wrote there so
-- the share screen can list it without reading every tuple back.

CREATE EXTENSION IF NOT EXISTS unaccent;

-- unaccent is STABLE, a generated column needs an IMMUTABLE function.
CREATE FUNCTION f_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

CREATE TABLE spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  kind text NOT NULL CHECK (kind IN ('team', 'company', 'personal')),
  restricted boolean NOT NULL DEFAULT false,
  owner_id text,
  team_id text,
  personal_for text,
  home_page_id uuid,
  archived boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- What "exists" means for the idempotent handlers of events: one company space, one per team, one per person.
CREATE UNIQUE INDEX spaces_company ON spaces (kind) WHERE kind = 'company';
CREATE UNIQUE INDEX spaces_team ON spaces (team_id) WHERE kind = 'team' AND team_id IS NOT NULL;
CREATE UNIQUE INDEX spaces_personal ON spaces (personal_for) WHERE kind = 'personal';
CREATE UNIQUE INDEX spaces_name ON spaces (lower(name)) WHERE kind <> 'personal' AND deleted_at IS NULL;

CREATE TABLE space_grants (
  space_id uuid NOT NULL REFERENCES spaces ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'team', 'organization')),
  subject_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('reader', 'commenter', 'editor', 'admin')),
  PRIMARY KEY (space_id, subject_type, subject_id)
);

CREATE TABLE pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES spaces,
  -- No foreign key: a purged parent takes its sub-pages with it, a restore finds the parent gone and goes to the root.
  parent_id uuid,
  title text NOT NULL DEFAULT '',
  icon text,
  kind text NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'meeting', 'quick')),
  position integer NOT NULL DEFAULT 0,
  markdown text NOT NULL DEFAULT '',
  -- Counts every write of the Markdown. The history (page_versions) keeps a snapshot at most every 5 minutes.
  version integer NOT NULL DEFAULT 1,
  author_id text NOT NULL,
  last_editor_id text NOT NULL,
  owner_id text NOT NULL,
  meeting jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by text,
  -- The page whose deletion sent this one to the trash (itself, or an ancestor): a restore brings back the group.
  trash_root uuid,
  -- page.updated is published at most once a minute: what is waiting for the next publication.
  event_dirty boolean NOT NULL DEFAULT false,
  event_editors text[] NOT NULL DEFAULT '{}',
  event_changed text[] NOT NULL DEFAULT '{}',
  event_mentions text[] NOT NULL DEFAULT '{}',
  last_event_at timestamptz,
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('french', f_unaccent(title)), 'A') || to_tsvector('french', f_unaccent(markdown))
  ) STORED
);
CREATE INDEX pages_space ON pages (space_id, parent_id, position) WHERE deleted_at IS NULL;
CREATE INDEX pages_trash ON pages (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX pages_author ON pages (author_id);
CREATE INDEX pages_dirty ON pages (event_dirty) WHERE event_dirty;
CREATE INDEX pages_search ON pages USING gin (search);
ALTER TABLE spaces ADD CONSTRAINT spaces_home FOREIGN KEY (home_page_id) REFERENCES pages ON DELETE SET NULL;

CREATE TABLE page_versions (
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  version integer NOT NULL,
  title text NOT NULL,
  markdown text NOT NULL,
  author_ids text[] NOT NULL DEFAULT '{}',
  summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id, version)
);

-- What a page cites, read again from its Markdown at every write. kind: link (a page URN in a link: the backlinks),
-- card (a URN alone in a paragraph), task (a URN on a checkbox line), attachment (an image), mention (a person).
CREATE TABLE page_links (
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  to_urn text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('link', 'card', 'task', 'attachment', 'mention')),
  PRIMARY KEY (page_id, to_urn, kind)
);
CREATE INDEX page_links_to ON page_links (to_urn);

-- What a page is about, set by hand for the other apps (an account, a project, an event).
CREATE TABLE page_relations (
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  urn text NOT NULL,
  rel text NOT NULL CHECK (rel IN ('account', 'project', 'event', 'source', 'other')),
  PRIMARY KEY (page_id, urn)
);
CREATE INDEX page_relations_urn ON page_relations (urn);

-- The state of the tasks that checkbox lines point to, kept from the tasks events.
CREATE TABLE linked_tasks (
  task_urn text PRIMARY KEY,
  title text,
  status text NOT NULL DEFAULT 'todo',
  due_on date,
  assignee_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Actions the user dismissed (a sent one is the checkbox line itself, which carries the task URN).
CREATE TABLE page_actions (
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  action_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('ignored')),
  PRIMARY KEY (page_id, action_id)
);

CREATE TABLE comment_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  anchor jsonb,
  resolved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX comment_threads_page ON comment_threads (page_id);

CREATE TABLE comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES comment_threads ON DELETE CASCADE,
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  author_id text NOT NULL,
  text text NOT NULL,
  mentions text[] NOT NULL DEFAULT '{}',
  unreachable text[] NOT NULL DEFAULT '{}',
  edited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX comments_thread ON comments (thread_id, created_at);

CREATE TABLE recents (
  user_id text NOT NULL,
  page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, page_id)
);
CREATE INDEX recents_user ON recents (user_id, at DESC);

CREATE TABLE templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL,
  description text NOT NULL DEFAULT '',
  markdown text NOT NULL,
  builtin boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  used_count integer NOT NULL DEFAULT 0
);

-- One row: the admin settings (the contract's AdminSettings, with its defaults filled in by the code).
CREATE TABLE settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  data jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO settings (id) VALUES (1);

-- The journal: facts only, never the text of a page.
CREATE TABLE audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  actor_id text NOT NULL,
  space_id uuid,
  subject text,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit (at DESC);

CREATE TABLE exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  space_id uuid,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  page_count integer NOT NULL DEFAULT 0,
  attachment_count integer NOT NULL DEFAULT 0,
  file_urn text,
  -- Without Drive the ZIP waits here for a day.
  zip bytea,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A departure recorded for a later day: the personal space is archived when it is due, not before.
CREATE TABLE pending_departures (
  user_id text PRIMARY KEY,
  employee_urn text NOT NULL,
  due_at timestamptz NOT NULL,
  successor_id text
);
