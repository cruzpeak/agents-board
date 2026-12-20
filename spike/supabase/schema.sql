create table if not exists spike_events (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text not null,
  kind text not null,
  card_id text,
  to_actor text,
  nonce text,
  body jsonb not null default '{}'::jsonb
);

create index if not exists spike_events_card_idx on spike_events (card_id, id);
create index if not exists spike_events_nonce_idx on spike_events (nonce);
create index if not exists spike_events_reply_idx on spike_events ((body->>'reply_to'));

-- Service key only: RLS on, no policies.
alter table spike_events enable row level security;

-- Explicit grants for the service key (PostgREST role). No grants to anon or authenticated.
grant usage on schema public to service_role;
grant select, insert, update, delete on table spike_events to service_role;
grant usage, select on sequence spike_events_id_seq to service_role;
