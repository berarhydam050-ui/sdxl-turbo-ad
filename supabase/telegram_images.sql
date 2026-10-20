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

-- No RLS needed because we only access via service_role from the backend
