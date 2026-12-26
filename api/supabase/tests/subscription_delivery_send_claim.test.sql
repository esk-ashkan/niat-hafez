-- Verify atomic send-boundary and stale-attempt fencing.
do $$
declare
  v_id uuid;
  v_claimed public.faal_subscription_deliveries%rowtype;
begin
  insert into public.faal_subscription_deliveries (
    subscription_id, scheduled_for, status, lease_until, attempt_count
  )
  select id, now() - interval '1 minute', 'processing', now() + interval '10 minutes', 1
  from public.faal_subscriptions
  where payment_invoice_id = 900001
  returning * into v_claimed;

  if v_claimed.id is null then
    raise exception 'could not create send-claim test delivery';
  end if;
  v_id := v_claimed.id;

  if public.start_faal_subscription_delivery_send(v_id, 0) then
    raise exception 'invalid attempt count crossed send boundary';
  end if;

  if not public.start_faal_subscription_delivery_send(v_id, 1) then
    raise exception 'current attempt could not cross send boundary';
  end if;

  if (select status from public.faal_subscription_deliveries where id = v_id) <> 'sending' then
    raise exception 'send boundary did not set sending state';
  end if;

  if public.start_faal_subscription_delivery_send(v_id, 1) then
    raise exception 'duplicate send-boundary transition was accepted';
  end if;

  if public.mark_faal_subscription_delivery_uncertain(v_id, 'test uncertain') is not true then
    raise exception 'sending delivery could not become uncertain';
  end if;

  if public.start_faal_subscription_delivery_send(v_id, 1) then
    raise exception 'uncertain delivery crossed send boundary again';
  end if;

  if public.mark_faal_subscription_delivery_uncertain(v_id, 'duplicate') then
    raise exception 'uncertain transition was not terminal';
  end if;

  if has_function_privilege('anon', 'public.start_faal_subscription_delivery_send(uuid,integer)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.start_faal_subscription_delivery_send(uuid,integer)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.start_faal_subscription_delivery_send(uuid,integer)', 'EXECUTE') then
    raise exception 'send-claim RPC grants are incorrect';
  end if;
end;
$$;

select 'subscription delivery send-claim tests passed' as result;
