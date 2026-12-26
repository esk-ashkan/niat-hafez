-- Integration checks for 202612260003_subscription_delivery_idempotency.sql.
do $$
declare
  v_delivery_id uuid;
  v_claimed integer;
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'faal_subscription_deliveries_status_check'
      and conrelid = 'public.faal_subscription_deliveries'::regclass
  ) then
    raise exception 'subscription delivery status constraint is missing';
  end if;

  if has_function_privilege('anon', 'public.mark_faal_subscription_delivery_uncertain(uuid,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.mark_faal_subscription_delivery_uncertain(uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.mark_faal_subscription_delivery_uncertain(uuid,text)', 'EXECUTE') then
    raise exception 'uncertain transition RPC grants are incorrect';
  end if;

  insert into public.faal_subscription_deliveries (
    subscription_id, scheduled_for, status, lease_until, attempt_count
  )
  select id, now() - interval '1 minute', 'processing', now() - interval '1 second', 1
  from public.faal_subscriptions
  where payment_invoice_id = 900001
  returning id into v_delivery_id;

  if v_delivery_id is null then
    raise exception 'could not create stale processing test delivery';
  end if;

  select count(*) into v_claimed
  from public.claim_faal_subscription_delivery(v_delivery_id);
  if v_claimed <> 0 then
    raise exception 'stale processing delivery was automatically reclaimed';
  end if;

  if public.mark_faal_subscription_delivery_uncertain(
    v_delivery_id, 'processing_lease_expired_unknown_telegram_outcome'
  ) is not true then
    raise exception 'stale processing delivery was not marked uncertain';
  end if;

  if (select status from public.faal_subscription_deliveries where id = v_delivery_id) <> 'uncertain' then
    raise exception 'stale processing delivery did not enter uncertain state';
  end if;

  if public.mark_faal_subscription_delivery_uncertain(v_delivery_id, 'duplicate') is true then
    raise exception 'uncertain transition was not idempotent';
  end if;

  select count(*) into v_claimed
  from public.claim_faal_subscription_delivery(v_delivery_id);
  if v_claimed <> 0 then
    raise exception 'uncertain delivery became claimable';
  end if;

  begin
    update public.faal_subscription_deliveries
    set status = 'unknown_state'
    where id = v_delivery_id;
    raise exception 'invalid delivery status was accepted';
  exception when check_violation then
    null;
  end;
end;
$$;

select 'subscription delivery idempotency integration tests passed' as result;
