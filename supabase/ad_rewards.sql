-- Run once in the Supabase SQL editor.
-- Idempotent Monetag rewards. A ymid can be spent only once.

create table if not exists public.ad_rewards (
  ymid text primary key,
  telegram_id bigint,
  status text not null default 'valued',
  used_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.ad_rewards enable row level security;

revoke all on table public.ad_rewards from public, anon, authenticated;
grant select, insert, update on table public.ad_rewards to service_role;
