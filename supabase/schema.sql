-- Run this once in the Supabase SQL editor.
-- The public anon key cannot call these functions. Only the service role can.
-- Each finished rewarded ad adds 3 credits.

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
