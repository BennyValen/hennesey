-- Hennesey control plane schema (v1).
-- Runs unchanged on Supabase Postgres and on PGlite (local mode).
-- Everything lives in the `hennesey` schema, which Supabase does NOT expose
-- through its public Data API. RLS is enabled with no policies as a second
-- line of defense; the control plane connects as the table owner.

create schema if not exists hennesey;

-- ------------------------------------------------------------ helpers

create or replace function hennesey.forbid_mutation() returns trigger
language plpgsql as $$
begin
  raise exception 'hennesey: table % is append-only (% is not allowed)', TG_TABLE_NAME, TG_OP;
end;
$$;

-- ------------------------------------------------------------ tenancy & auth

create table hennesey.projects (
  project_id  text primary key,
  name        text not null,
  created_at  timestamptz not null default now()
);

create table hennesey.api_keys (
  key_id      text primary key,
  project_id  text not null references hennesey.projects(project_id),
  key_hash    text not null unique,
  key_prefix  text not null,
  label       text,
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);

-- ------------------------------------------------------------ runs

create table hennesey.runs (
  project_id          text not null references hennesey.projects(project_id),
  run_id              text not null,
  status              text not null default 'running'
                      check (status in ('running','waiting_approval','halted_by_policy','completed','failed')),
  current_lease_id    text,
  halted_reason       text,
  compensation_status text not null default 'none' check (compensation_status in ('none','pending','done')),
  compensation_scope  jsonb,
  authority_version   integer not null default 1,
  journal_seq         integer not null default 0,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  primary key (project_id, run_id)
);

-- ------------------------------------------------------------ leases

create table hennesey.leases (
  lease_id                 text primary key,
  project_id               text not null references hennesey.projects(project_id),
  sandbox_id               text not null,
  provider                 text not null,
  worker_id                text not null,
  agent_run_id             text not null,
  acquired_at              timestamptz not null,
  expires_at               timestamptz not null,
  state                    text not null check (state in ('active','transferring','expired','released')),
  heartbeat_interval_ms    integer not null,
  ttl_ms                   integer not null,
  transfer_grace_period_ms integer not null,
  snapshot_ref             jsonb,
  process_manifest         jsonb,
  transfer_target          text,
  owner_since_version      integer not null,
  version                  integer not null,
  signature                text not null,
  created_at               timestamptz not null,
  updated_at               timestamptz not null
);

-- THE invariant: at most one live (active or transferring) lease per sandbox.
-- Two simultaneous acquires: the second INSERT fails on this index -> LeaseConflict.
create unique index leases_one_live_per_sandbox
  on hennesey.leases (project_id, sandbox_id)
  where state in ('active','transferring');
create index leases_by_sandbox on hennesey.leases (project_id, sandbox_id, created_at desc);
create index leases_by_run on hennesey.leases (project_id, agent_run_id, created_at desc);

create table hennesey.lease_history (
  history_id  text primary key,
  project_id  text not null,
  lease_id    text not null,
  sandbox_id  text not null,
  event       text not null,
  version     integer not null,
  worker_id   text not null,
  state       text not null,
  lease       jsonb not null,
  at          timestamptz not null
);
create index lease_history_by_lease on hennesey.lease_history (project_id, lease_id, at);
create trigger lease_history_append_only before update or delete on hennesey.lease_history
  for each row execute function hennesey.forbid_mutation();
create trigger lease_history_no_truncate before truncate on hennesey.lease_history
  for each statement execute function hennesey.forbid_mutation();

-- ------------------------------------------------------------ intent journal

create table hennesey.journal_entries (
  entry_id         text primary key,
  project_id       text not null,
  run_id           text not null,
  seq              integer not null,
  name             text not null,
  effect_type      text not null,
  params           jsonb,
  params_hash      text not null,
  idempotency_key  text,
  state            text not null check (state in ('pending','confirmed','failed','unknown','compensated')),
  outcome          jsonb,
  error            text,
  compensable      boolean not null default false,
  irreversible     boolean not null default false,
  worker_id        text not null,
  lease_id         text,
  lease_version    integer,
  approval_id      text,
  attempts         integer not null default 1,
  resolved_by      text,
  created_at       timestamptz not null,
  updated_at       timestamptz not null,
  unique (project_id, run_id, seq)
);
create unique index journal_idempotency on hennesey.journal_entries (project_id, idempotency_key)
  where idempotency_key is not null;
create index journal_by_state on hennesey.journal_entries (project_id, run_id, state);

-- ------------------------------------------------------------ checkpoints & portable snapshots

create table hennesey.workspace_snapshots (
  snapshot_id  text primary key,
  project_id   text not null,
  run_id       text,
  sandbox_id   text not null,
  provider     text not null,
  storage_key  text not null,
  size_bytes   integer not null default 0,
  manifest     jsonb not null,
  state        text not null check (state in ('pending','ready','pruned')),
  created_at   timestamptz not null,
  expires_at   timestamptz
);
create index workspace_snapshots_by_run on hennesey.workspace_snapshots (project_id, run_id, created_at desc);

create table hennesey.checkpoints (
  checkpoint_id        text primary key,
  project_id           text not null,
  run_id               text not null,
  label                text not null,
  lease_id             text,
  sandbox_id           text,
  provider             text,
  snapshot_ref         jsonb,
  portable_snapshot_id text,
  journal_seq          integer not null,
  state                text not null default 'confirmed' check (state in ('confirmed')),
  created_at           timestamptz not null
);
create index checkpoints_by_run on hennesey.checkpoints (project_id, run_id, created_at desc);

-- ------------------------------------------------------------ workspaces & resource locks

create table hennesey.workspaces (
  project_id    text not null,
  workspace_id  text not null,
  merge_policy  text not null default 'block-and-notify'
                check (merge_policy in ('last-write-wins','block-and-notify','three-way-text-merge','custom')),
  sandbox_id    text,
  root          text not null default '/workspace',
  created_at    timestamptz not null,
  primary key (project_id, workspace_id)
);

create table hennesey.workspace_files (
  project_id    text not null,
  workspace_id  text not null,
  path          text not null,
  version       integer not null,
  content_hash  text not null,
  updated_by    text,
  updated_at    timestamptz not null,
  primary key (project_id, workspace_id, path)
);

create table hennesey.workspace_file_versions (
  project_id    text not null,
  workspace_id  text not null,
  path          text not null,
  version       integer not null,
  content_hash  text not null,
  content       text,
  updated_by    text,
  created_at    timestamptz not null,
  primary key (project_id, workspace_id, path, version)
);

create table hennesey.resource_locks (
  lock_id         text primary key,
  project_id      text not null,
  workspace_id    text not null,
  pattern         text not null,
  mode            text not null check (mode in ('read','write')),
  agent_id        text not null,
  worker_id       text not null,
  lease_id        text,
  state           text not null check (state in ('held','released','expired')),
  release_reason  text,
  created_at      timestamptz not null,
  released_at     timestamptz
);
create index resource_locks_held on hennesey.resource_locks (project_id, workspace_id) where state = 'held';

-- ------------------------------------------------------------ coordination: tasks & messages

create table hennesey.tasks (
  task_id                text primary key,
  project_id             text not null,
  queue                  text not null,
  group_id               text,
  payload                jsonb,
  state                  text not null check (state in ('queued','claimed','completed','failed','dead')),
  claimed_by             text,
  claim_token            integer not null default 0,
  visible_at             timestamptz not null,
  attempts               integer not null default 0,
  max_attempts           integer not null default 3,
  resources              jsonb not null default '[]'::jsonb,
  depends_on             jsonb not null default '[]'::jsonb,
  result                 jsonb,
  error                  text,
  created_at             timestamptz not null,
  updated_at             timestamptz not null
);
create index tasks_ready on hennesey.tasks (project_id, queue, state, visible_at);
create index tasks_by_group on hennesey.tasks (project_id, group_id);

create table hennesey.messages (
  message_id      text primary key,
  project_id      text not null,
  to_agent        text not null,
  from_agent      text not null,
  run_id          text,
  body            jsonb,
  state           text not null check (state in ('pending','delivered','acked')),
  delivery_count  integer not null default 0,
  visible_at      timestamptz not null,
  created_at      timestamptz not null,
  acked_at        timestamptz
);
create index messages_inbox on hennesey.messages (project_id, to_agent, state, visible_at);

-- ------------------------------------------------------------ human authority

create table hennesey.policies (
  project_id  text not null,
  name        text not null,
  action      text not null,
  config      jsonb not null,
  version     integer not null,
  updated_at  timestamptz not null,
  primary key (project_id, name)
);

create table hennesey.policy_settings (
  project_id   text primary key,
  version      integer not null,
  users        jsonb not null default '{}'::jsonb,
  webhook_url  text,
  updated_at   timestamptz not null
);

create table hennesey.approvals (
  approval_id        text primary key,
  project_id         text not null,
  run_id             text not null,
  action             text not null,
  context            jsonb,
  request_key        text not null,
  policy_name        text not null,
  policy             jsonb not null,
  approvers          jsonb not null,
  quorum             integer not null,
  state              text not null check (state in ('pending','approved','denied','expired','revoked')),
  escalated          boolean not null default false,
  expires_at         timestamptz not null,
  escalate_at        timestamptz,
  lease_id           text,
  worker_id          text,
  resolution_reason  text,
  created_at         timestamptz not null,
  resolved_at        timestamptz
);
create unique index approvals_request_key on hennesey.approvals (project_id, run_id, request_key);
create index approvals_by_state on hennesey.approvals (project_id, state);

create table hennesey.approval_votes (
  approval_id  text not null references hennesey.approvals(approval_id),
  user_id      text not null,
  decision     text not null check (decision in ('approve','deny')),
  reason       text,
  created_at   timestamptz not null,
  primary key (approval_id, user_id)
);

create table hennesey.audit_events (
  event_id    text primary key,
  project_id  text not null,
  run_id      text,
  type        text not null,
  actor       text,
  data        jsonb,
  created_at  timestamptz not null
);
create index audit_by_run on hennesey.audit_events (project_id, run_id, created_at);
create trigger audit_events_append_only before update or delete on hennesey.audit_events
  for each row execute function hennesey.forbid_mutation();
create trigger audit_events_no_truncate before truncate on hennesey.audit_events
  for each statement execute function hennesey.forbid_mutation();

-- ------------------------------------------------------------ lock it down

alter table hennesey.projects enable row level security;
alter table hennesey.api_keys enable row level security;
alter table hennesey.runs enable row level security;
alter table hennesey.leases enable row level security;
alter table hennesey.lease_history enable row level security;
alter table hennesey.journal_entries enable row level security;
alter table hennesey.workspace_snapshots enable row level security;
alter table hennesey.checkpoints enable row level security;
alter table hennesey.workspaces enable row level security;
alter table hennesey.workspace_files enable row level security;
alter table hennesey.workspace_file_versions enable row level security;
alter table hennesey.resource_locks enable row level security;
alter table hennesey.tasks enable row level security;
alter table hennesey.messages enable row level security;
alter table hennesey.policies enable row level security;
alter table hennesey.policy_settings enable row level security;
alter table hennesey.approvals enable row level security;
alter table hennesey.approval_votes enable row level security;
alter table hennesey.audit_events enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema hennesey from anon, authenticated';
    execute 'revoke all on schema hennesey from anon, authenticated';
  end if;
end
$$;
