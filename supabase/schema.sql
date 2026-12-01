-- ============================================================
-- Stillframe / PicLumen-style schema
-- Run this once in the Supabase SQL Editor
-- ============================================================

-- 1. Wallets (keep existing Telegram support)
create table if not exists public.wallets (
  telegram_id bigint primary key,
  balance integer not null default 10 check (balance >= 0),
  day date not null,
  rewards_today integer not null default 0 check (rewards_today >= 0),
  last_reward_at timestamptz
);

alter table public.wallets enable row level security;

create or replace function public.ensure_wallet(p_id bigint)
returns public.wallets
language plpgsql
security definer
set search_path = public
as $$
declare
  today date := (now() at time zone 'utc')::date;
  row public.wallets;
begin
  insert into public.wallets (telegram_id, balance, day)
  values (p_id, 10, today)
  on conflict (telegram_id) do nothing;

  update public.wallets
  set balance = 10,
      day = today,
      rewards_today = 0,
      last_reward_at = null
  where telegram_id = p_id
    and day < today;

  select * into row from public.wallets where telegram_id = p_id;
  return row;
end;
$$;

create or replace function public.spend_credits(p_id bigint, p_cost integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  new_balance integer;
begin
  if p_cost < 1 then
    raise exception 'bad cost';
  end if;
  perform public.ensure_wallet(p_id);
  update public.wallets
  set balance = balance - p_cost
  where telegram_id = p_id
    and balance >= p_cost
  returning balance into new_balance;
  if new_balance is null then
    raise exception 'insufficient';
  end if;
  return new_balance;
end;
$$;

create or replace function public.refund_credits(p_id bigint, p_cost integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  new_balance integer;
begin
  update public.wallets
  set balance = balance + p_cost
  where telegram_id = p_id
  returning balance into new_balance;
  return coalesce(new_balance, 0);
end;
$$;

create or replace function public.grant_reward(p_id bigint)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  new_balance integer;
begin
  perform public.ensure_wallet(p_id);
  update public.wallets
  set balance = balance + 3,
      rewards_today = rewards_today + 1,
      last_reward_at = now()
  where telegram_id = p_id
    and rewards_today < 20
    and (last_reward_at is null or last_reward_at < now() - interval '20 seconds')
  returning balance into new_balance;
  if new_balance is null then
    raise exception 'reward rejected';
  end if;
  return new_balance;
end;
$$;

revoke all on function public.ensure_wallet(bigint) from public, anon, authenticated;
revoke all on function public.spend_credits(bigint, integer) from public, anon, authenticated;
revoke all on function public.refund_credits(bigint, integer) from public, anon, authenticated;
revoke all on function public.grant_reward(bigint) from public, anon, authenticated;
grant execute on function public.ensure_wallet(bigint) to service_role;
grant execute on function public.spend_credits(bigint, integer) to service_role;
grant execute on function public.refund_credits(bigint, integer) to service_role;
grant execute on function public.grant_reward(bigint) to service_role;

-- ============================================================
-- 2. NEW: Google / email users + image gallery
-- ============================================================

-- Profiles (linked to Supabase Auth)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  display_name text,
  avatar_url text,
  credits integer not null default 20 check (credits >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Users can view own profile"
  on public.profiles for select
  using (auth.uid() = id);

create policy "Users can update own profile"
  on public.profiles for update
  using (auth.uid() = id);

-- Auto-create profile on signup
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name, avatar_url)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email, '@', 1)),
    new.raw_user_meta_data->>'avatar_url'
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- Images table
create table if not exists public.images (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  prompt text not null,
  style text not null default 'none',
  ratio text not null default '1:1',
  storage_path text not null,
  public_url text,
  created_at timestamptz not null default now()
);

create index if not exists images_user_id_idx on public.images(user_id);
create index if not exists images_created_at_idx on public.images(created_at desc);

alter table public.images enable row level security;

create policy "Users can view own images"
  on public.images for select
  using (auth.uid() = user_id);

create policy "Users can insert own images"
  on public.images for insert
  with check (auth.uid() = user_id);

create policy "Users can delete own images"
  on public.images for delete
  using (auth.uid() = user_id);

-- ============================================================
-- 3. Storage bucket for generated images (CRITICAL for image display)
-- ============================================================
-- Create the public bucket if it does not exist
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'creations',
  'creations',
  true,  -- MUST be public so <img src=".../public/creations/..."> works
  10485760,  -- 10 MB
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update
set public = true;

-- Public read so generated image URLs can load. Writes are service_role only.
drop policy if exists "Anyone can view creations" on storage.objects;
drop policy if exists "Public read creations" on storage.objects;
create policy "Public read creations"
  on storage.objects for select
  to public
  using (bucket_id = 'creations');

drop policy if exists "Service can upload creations" on storage.objects;
drop policy if exists "Service role writes creations" on storage.objects;
create policy "Service role writes creations"
  on storage.objects for insert
  to service_role
  with check (bucket_id = 'creations');

drop policy if exists "Service can update creations" on storage.objects;
drop policy if exists "Service role updates creations" on storage.objects;
create policy "Service role updates creations"
  on storage.objects for update
  to service_role
  using (bucket_id = 'creations');

drop policy if exists "Service can delete creations" on storage.objects;
drop policy if exists "Service role deletes creations" on storage.objects;
create policy "Service role deletes creations"
  on storage.objects for delete
  to service_role
  using (bucket_id = 'creations');
