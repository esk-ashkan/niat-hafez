-- Durable, idempotent delivery for the one-tap onboarding Faal.
-- Apply only after reviewing and testing on a disposable PostgreSQL database.

create table if not exists public.free_faal_deliveries (
  id uuid primary key default gen_random_uuid(),
  request_key text not null unique,
  tgid bigint not null references public.profile(tgid),
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'delivered', 'failed', 'uncertain')),
  payload jsonb not null,
  credit_source text not null check (credit_source in ('remained_hafez', 'free_remaining')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  telegram_message_id bigint,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz,
  refunded_at timestamptz
);

create index if not exists free_faal_deliveries_user_idx
  on public.free_faal_deliveries(tgid, created_at desc);

create or replace function public.reserve_free_faal_delivery(
  p_request_key text,
  p_tgid bigint,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_profile public.profile%rowtype;
  v_delivery public.free_faal_deliveries%rowtype;
  v_credit_source text;
begin
  if p_request_key is null or length(p_request_key) < 1 or length(p_request_key) > 200
     or p_tgid is null or p_payload is null then
    raise exception 'invalid_free_faal_delivery_arguments';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_request_key, 0));

  select * into v_delivery
  from public.free_faal_deliveries
  where request_key = p_request_key
  for update;

  if found then
    -- An idempotency key is scoped to its original Telegram user. Do not
    -- disclose another user's saved reading if a key is reused incorrectly.
    if v_delivery.tgid <> p_tgid then
      return jsonb_build_object('ok', false, 'reason', 'request_key_conflict');
    end if;

    -- A Worker may have stopped after claiming the request but before saving
    -- Telegram's response. After the send window, surface it as uncertain;
    -- never auto-send again because Telegram may already have accepted it.
    if v_delivery.status = 'sending'
       and v_delivery.updated_at < now() - interval '10 minutes' then
      update public.free_faal_deliveries
      set status = 'uncertain', updated_at = now(),
          error_message = 'send_attempt_abandoned_outcome_unknown'
      where id = v_delivery.id
      returning * into v_delivery;
    end if;

    -- A Telegram ok:false response refunded the credit. If Telegram retries
    -- this webhook update, reserve one credit again and retry the same payload.
    -- Never reopen delivered or uncertain records.
    if v_delivery.status = 'failed' and v_delivery.refunded_at is not null then
      select * into v_profile
      from public.profile
      where tgid = v_delivery.tgid
      for update;

      if not found then
        return jsonb_build_object('ok', false, 'reason', 'no_profile');
      end if;

      if v_delivery.credit_source = 'remained_hafez' then
        if coalesce(v_profile.remained_hafez, 0) > 0 then
          update public.profile set remained_hafez = remained_hafez - 1, last_visit = now()
          where tgid = v_delivery.tgid;
        elsif coalesce(v_profile.free_remaining, 0) > 0 then
          update public.profile set free_remaining = free_remaining - 1, last_visit = now()
          where tgid = v_delivery.tgid;
          v_delivery.credit_source := 'free_remaining';
        else
          return jsonb_build_object('ok', false, 'reason', 'no_credit');
        end if;
      elsif coalesce(v_profile.remained_hafez, 0) > 0 then
        update public.profile set remained_hafez = remained_hafez - 1, last_visit = now()
        where tgid = v_delivery.tgid;
        v_delivery.credit_source := 'remained_hafez';
      elsif coalesce(v_profile.free_remaining, 0) > 0 then
        update public.profile set free_remaining = free_remaining - 1, last_visit = now()
        where tgid = v_delivery.tgid;
        v_delivery.credit_source := 'free_remaining';
      else
        return jsonb_build_object('ok', false, 'reason', 'no_credit');
      end if;

      update public.free_faal_deliveries
      set status = 'pending', credit_source = v_delivery.credit_source,
          refunded_at = null, error_message = null, updated_at = now()
      where id = v_delivery.id
      returning * into v_delivery;
    end if;

    return jsonb_build_object(
      'ok', true, 'already_exists', true, 'delivery_id', v_delivery.id,
      'status', v_delivery.status, 'payload', v_delivery.payload
    );
  end if;

  select * into v_profile
  from public.profile
  where tgid = p_tgid
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_profile');
  end if;

  if coalesce(v_profile.remained_hafez, 0) > 0 then
    update public.profile
      set remained_hafez = remained_hafez - 1, last_visit = now()
      where tgid = p_tgid;
    v_credit_source := 'remained_hafez';
  elsif coalesce(v_profile.free_remaining, 0) > 0 then
    update public.profile
      set free_remaining = free_remaining - 1, last_visit = now()
      where tgid = p_tgid;
    v_credit_source := 'free_remaining';
  else
    return jsonb_build_object('ok', false, 'reason', 'no_credit');
  end if;

  insert into public.free_faal_deliveries(request_key, tgid, payload, credit_source)
  values (p_request_key, p_tgid, p_payload, v_credit_source)
  returning * into v_delivery;

  return jsonb_build_object(
    'ok', true, 'already_exists', false, 'delivery_id', v_delivery.id,
    'status', v_delivery.status, 'payload', v_delivery.payload
  );
end;
$$;

create or replace function public.claim_free_faal_delivery(p_delivery_id uuid)
returns setof public.free_faal_deliveries
language sql
security definer
set search_path = ''
as $$
  update public.free_faal_deliveries
  set status = 'sending', attempt_count = attempt_count + 1, updated_at = now()
  where id = p_delivery_id and status = 'pending'
  returning *;
$$;

create or replace function public.complete_free_faal_delivery(
  p_delivery_id uuid,
  p_telegram_message_id bigint
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_delivery_id is null or p_telegram_message_id is null or p_telegram_message_id <= 0 then
    return false;
  end if;

  update public.free_faal_deliveries
  set status = 'delivered', telegram_message_id = p_telegram_message_id,
      delivered_at = now(), updated_at = now(), error_message = null
  where id = p_delivery_id and status = 'sending';
  return found;
end;
$$;

-- Only call this after Telegram has explicitly returned ok=false.
-- A network exception or malformed response is not proof of non-delivery.
create or replace function public.fail_free_faal_delivery(
  p_delivery_id uuid,
  p_error_message text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_delivery public.free_faal_deliveries%rowtype;
begin
  select * into v_delivery
  from public.free_faal_deliveries
  where id = p_delivery_id
  for update;

  if not found or v_delivery.status <> 'sending' then
    return false;
  end if;

  update public.profile
  set
    remained_hafez = case when v_delivery.credit_source = 'remained_hafez'
      then coalesce(remained_hafez, 0) + 1 else remained_hafez end,
    free_remaining = case when v_delivery.credit_source = 'free_remaining'
      then coalesce(free_remaining, 0) + 1 else free_remaining end,
    last_visit = now()
  where tgid = v_delivery.tgid;

  update public.free_faal_deliveries
  set status = 'failed', refunded_at = now(), updated_at = now(),
      error_message = left(coalesce(p_error_message, 'telegram_rejected_request'), 1000)
  where id = p_delivery_id;

  return true;
end;
$$;

create or replace function public.mark_free_faal_delivery_uncertain(
  p_delivery_id uuid,
  p_error_message text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.free_faal_deliveries
  set status = 'uncertain', updated_at = now(),
      error_message = left(coalesce(p_error_message, 'delivery_outcome_unknown'), 1000)
  where id = p_delivery_id and status = 'sending';
  return found;
end;
$$;

alter table public.free_faal_deliveries enable row level security;
revoke all on public.free_faal_deliveries from public, anon, authenticated;
grant select, insert, update on public.free_faal_deliveries to service_role;

revoke all on function public.reserve_free_faal_delivery(text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.claim_free_faal_delivery(uuid) from public, anon, authenticated;
revoke all on function public.complete_free_faal_delivery(uuid, bigint) from public, anon, authenticated;
revoke all on function public.fail_free_faal_delivery(uuid, text) from public, anon, authenticated;
revoke all on function public.mark_free_faal_delivery_uncertain(uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_free_faal_delivery(text, bigint, jsonb) to service_role;
grant execute on function public.claim_free_faal_delivery(uuid) to service_role;
grant execute on function public.complete_free_faal_delivery(uuid, bigint) to service_role;
grant execute on function public.fail_free_faal_delivery(uuid, text) to service_role;
grant execute on function public.mark_free_faal_delivery_uncertain(uuid, text) to service_role;
