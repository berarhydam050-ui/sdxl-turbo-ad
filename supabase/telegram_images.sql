-- Run this once in Supabase SQL Editor

create table if not exists public.telegram_images (
  id uuid primary key default gen_random_uuid(),
  telegram_id bigint not null,
  prompt text not null default '',
  url text not null,
  created_at timestamptz not null default now()
);

create index if not exists telegram_images_telegram_id_idx 
  on public.telegram_images(telegram_id);

create index if not exists telegram_images_created_at_idx 
  on public.telegram_images(created_at desc);

alter table public.telegram_images enable row level security;
revoke all on table public.telegram_images from public, anon, authenticated;
grant select, insert, update, delete on table public.telegram_images to service_role;
