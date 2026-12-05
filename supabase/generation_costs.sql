-- Run once in Supabase SQL Editor
-- Tracks real wall-clock cost per image for the owner dashboard

create table if not exists public.generation_costs (
  id uuid primary key default gen_random_uuid(),
  job_id text not null unique,
  telegram_id bigint not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_sec numeric(10, 2),
  estimated_usd numeric(10, 6),
  cold_start boolean,
  status text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  prompt text not null default '',
  style text not null default 'none',
  ratio text not null default '1:1',
  mode text not null default 'fast',
  image_url text,
  created_at timestamptz not null default now()
);

create index if not exists generation_costs_telegram_id_idx
  on public.generation_costs(telegram_id);

create index if not exists generation_costs_started_at_idx
  on public.generation_costs(started_at desc);

create index if not exists generation_costs_status_idx
  on public.generation_costs(status);

alter table public.generation_costs enable row level security;
revoke all on table public.generation_costs from public, anon, authenticated;
grant select, insert, update, delete on table public.generation_costs to service_role;
