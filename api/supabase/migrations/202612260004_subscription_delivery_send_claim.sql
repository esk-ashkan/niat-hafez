-- Add an atomic pre-send boundary and attempt fencing for recurring readings.
-- Only processing rows can cross into sending; a worker from an older attempt
-- cannot send after a stale pre-send lease has been reclaimed.

alter table public.faal_subscription_deliveries
  drop constraint if exists faal_subscription_deliveries_status_check;

alter table public.faal_subscription_deliveries
  add constraint faal_subscription_deliveries_status_check
  check (status in ('pending', 'processing', 'sending', 'sent', 'failed', 'uncertain'));

create or replace function public.claim_faal_subscription_delivery(p_delivery_id uuid)
returns setof public.faal_subscription_deliveries
language sql
security definer
set search_path = ''
as $$
  update public.faal_subscription_deliveries
  set status = 'processing',
      attempt_count = attempt_count + 1,
      lease_until = now() + interval '10 minutes',
      error_message = null
  where id = p_delivery_id
    and (
      status = 'pending'
      or (status = 'failed' and (lease_until is null or lease_until <= now()))
    )
  returning *;
$$;

create or replace function public.start_faal_subscription_delivery_send(
  p_delivery_id uuid,
  p_attempt_count integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_delivery_id is null or p_attempt_count is null or p_attempt_count <= 0 then
    return false;
  end if;

  update public.faal_subscription_deliveries
  set status = 'sending',
      lease_until = now() + interval '10 minutes'
  where id = p_delivery_id
    and status = 'processing'
    and attempt_count = p_attempt_count;

  return found;
end;
$$;

create or replace function public.mark_faal_subscription_delivery_uncertain(
  p_delivery_id uuid,
  p_error_message text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.faal_subscription_deliveries
  set status = 'uncertain',
      error_message = left(coalesce(p_error_message, 'telegram_delivery_outcome_uncertain'), 1000),
      lease_until = null
  where id = p_delivery_id
    and status = 'sending';

  return found;
end;
$$;

revoke all on function public.claim_faal_subscription_delivery(uuid) from public, anon, authenticated;
revoke all on function public.start_faal_subscription_delivery_send(uuid, integer) from public, anon, authenticated;
revoke all on function public.mark_faal_subscription_delivery_uncertain(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_faal_subscription_delivery(uuid) to service_role;
grant execute on function public.start_faal_subscription_delivery_send(uuid, integer) to service_role;
grant execute on function public.mark_faal_subscription_delivery_uncertain(uuid, text) to service_role;
