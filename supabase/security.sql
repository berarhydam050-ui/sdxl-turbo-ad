-- Run once in the Supabase SQL editor.
-- Locks tables the anon key must not touch, fixes storage writes,
-- and adds Stars payment + rate-limit functions used by the API.

alter table public.wallets enable row level security;
alter table public.telegram_images enable row level security;
alter table public.generation_costs enable row level security;

revoke all on table public.wallets from public, anon, authenticated;
revoke all on table public.telegram_images from public, anon, authenticated;
revoke all on table public.generation_costs from public, anon, authenticated;
grant select, insert, update, delete on table public.wallets to service_role;
grant select, insert, update, delete on table public.telegram_images to service_role;
grant select, insert, update, delete on table public.generation_costs to service_role;

do $$
begin
  if to_regclass('public.profiles') is not null then
    execute 'revoke all on table public.profiles from anon, authenticated';
  end if;
  if to_regclass('public.images') is not null then
    execute 'revoke all on table public.images from anon, authenticated';
  end if;
end $$;

create table if not exists public.payment_claims (
  id uuid primary key default gen_random_uuid(),
  telegram_id bigint not null,
  pack_id text not null,
  payload text not null unique,
  charge_id text not null unique,
  credits_added integer not null check (credits_added > 0 and credits_added <= 2000),
  created_at timestamptz not null default now()
);

alter table public.payment_claims enable row level security;
revoke all on table public.payment_claims from public, anon, authenticated;
grant select, insert, update, delete on table public.payment_claims to service_role;

create or replace function public.grant_credits(p_id bigint, p_amount integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  new_balance integer;
begin
  if p_amount < 1 or p_amount > 2000 then
    raise exception 'bad amount';
  end if;
  perform public.ensure_wallet(p_id);
  update public.wallets
  set balance = balance + p_amount
  where telegram_id = p_id
  returning balance into new_balance;
  if new_balance is null then
    raise exception 'wallet missing';
  end if;
  return new_balance;
end;
$$;

revoke all on function public.grant_credits(bigint, integer) from public, anon, authenticated;
grant execute on function public.grant_credits(bigint, integer) to service_role;

create table if not exists public.api_rate_limits (
  bucket text primary key,
  hits integer not null,
  window_start timestamptz not null
);

alter table public.api_rate_limits enable row level security;
revoke all on table public.api_rate_limits from public, anon, authenticated;
grant select, insert, update, delete on table public.api_rate_limits to service_role;

create or replace function public.bump_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  now_ts timestamptz := now();
  row public.api_rate_limits;
begin
  if p_limit < 1 or p_window_seconds < 1 or p_bucket is null or length(p_bucket) < 3 or length(p_bucket) > 200 then
    return false;
  end if;
  insert into public.api_rate_limits as limits (bucket, hits, window_start)
  values (p_bucket, 1, now_ts)
  on conflict (bucket) do update
    set hits = case
          when limits.window_start < now_ts - make_interval(secs => p_window_seconds) then 1
          else limits.hits + 1
        end,
        window_start = case
          when limits.window_start < now_ts - make_interval(secs => p_window_seconds) then now_ts
          else limits.window_start
        end
  returning * into row;
  return row.hits <= p_limit;
end;
$$;

revoke all on function public.bump_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.bump_rate_limit(text, integer, integer) to service_role;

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
