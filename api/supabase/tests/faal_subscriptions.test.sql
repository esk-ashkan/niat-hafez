-- Integration checks for 202612190001_faal_subscriptions.sql.
-- Run only against the disposable PostgreSQL service created by CI.
do $$
declare
  v_activation jsonb;
  v_again jsonb;
  v_subscription_id uuid;
  v_delivery_id uuid;
  v_scheduled_for timestamptz;
  v_claimed integer;
begin
  if not exists (select 1 from pg_tables where schemaname='public' and tablename='faal_subscription_payments')
     or not exists (select 1 from pg_tables where schemaname='public' and tablename='faal_subscriptions')
     or not exists (select 1 from pg_tables where schemaname='public' and tablename='faal_subscription_deliveries') then
    raise exception 'subscription tables were not created';
  end if;

  if not (select relrowsecurity from pg_class where oid='public.faal_subscriptions'::regclass) then
    raise exception 'RLS is not enabled on faal_subscriptions';
  end if;

  if not (select relrowsecurity from pg_class where oid='public.marketing_attributions'::regclass)
     or not (select relrowsecurity from pg_class where oid='public.marketing_events'::regclass) then
    raise exception 'marketing attribution RLS is not enabled';
  end if;

  insert into public.marketing_attributions(tgid, source, campaign, start_param)
  values (424242, 'adsgram', 'ads_iran_traditional', 'ads_iran_traditional')
  on conflict (tgid) do nothing;
  insert into public.marketing_attributions(tgid, source, campaign, start_param)
  values (424242, 'adsgram', 'ads_diaspora_ai', 'ads_diaspora_ai')
  on conflict (tgid) do nothing;
  if (select campaign from public.marketing_attributions where tgid=424242) <> 'ads_iran_traditional' then
    raise exception 'first-touch attribution was overwritten';
  end if;

  insert into public.marketing_attributions(tgid, source, campaign, start_param)
  values (424243, 'telegram_ads', 'ads_telegram_iran_traditional', 'ads_telegram_iran_traditional');
  if (select source from public.marketing_attributions where tgid=424243) <> 'telegram_ads' then
    raise exception 'official Telegram Ads source was not stored';
  end if;

  insert into public.marketing_events(tgid, event_name, metadata)
  values (424242, 'bot_started', '{"campaign":"ads_iran_traditional"}'::jsonb)
  on conflict (tgid, event_name) do nothing;
  insert into public.marketing_events(tgid, event_name, metadata)
  values (424242, 'bot_started', '{"campaign":"ads_diaspora_ai"}'::jsonb)
  on conflict (tgid, event_name) do nothing;
  if (select count(*) from public.marketing_events where tgid=424242 and event_name='bot_started') <> 1 then
    raise exception 'marketing first-event idempotency failed';
  end if;

  if has_function_privilege('anon', 'public.activate_faal_subscription(bigint,timestamp with time zone,timestamp with time zone,timestamp with time zone)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.activate_faal_subscription(bigint,timestamp with time zone,timestamp with time zone,timestamp with time zone)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.activate_faal_subscription(bigint,timestamp with time zone,timestamp with time zone,timestamp with time zone)', 'EXECUTE') then
    raise exception 'activation RPC grants are incorrect';
  end if;

  insert into public.faal_subscription_payments(invoice_id, tgid, plan, content_type, amount_rial)
  values (900001, 424242, 'daily', 'ai', 3990000);

  v_activation := public.activate_faal_subscription(
    900001, now() - interval '1 day', now() + interval '29 days', now() - interval '1 minute'
  );
  if coalesce((v_activation->>'ok')::boolean, false) is not true then
    raise exception 'activation failed: %', v_activation;
  end if;
  v_subscription_id := (v_activation->>'subscription_id')::uuid;

  v_again := public.activate_faal_subscription(
    900001, now(), now() + interval '30 days', now() + interval '1 day'
  );
  if coalesce((v_again->>'already_paid')::boolean, false) is not true
     or (v_again->>'subscription_id')::uuid <> v_subscription_id then
    raise exception 'activation is not idempotent: %', v_again;
  end if;

  if not public.update_faal_subscription_intention(v_subscription_id, 424242, 'career') then
    raise exception 'valid AI intention update failed';
  end if;
  if public.update_faal_subscription_intention(v_subscription_id, 424243, 'love') then
    raise exception 'intention update accepted a different user';
  end if;
  if public.update_faal_subscription_intention(v_subscription_id, 424242, 'not_valid') then
    raise exception 'invalid intention was accepted';
  end if;

  select next_delivery_at into v_scheduled_for
  from public.faal_subscriptions where id = v_subscription_id;

  v_activation := public.reserve_faal_subscription_delivery(
    v_subscription_id, v_scheduled_for, now() + interval '1 day'
  );
  if coalesce((v_activation->>'ok')::boolean, false) is not true then
    raise exception 'delivery reservation failed: %', v_activation;
  end if;
  v_delivery_id := (v_activation->>'delivery_id')::uuid;

  v_again := public.reserve_faal_subscription_delivery(
    v_subscription_id, v_scheduled_for, now() + interval '1 day'
  );
  if coalesce((v_again->>'ok')::boolean, false) is not false then
    raise exception 'stale schedule was allowed to reserve a duplicate occurrence';
  end if;

  select count(*) into v_claimed
  from public.claim_faal_subscription_delivery(v_delivery_id);
  if v_claimed <> 1 then
    raise exception 'pending delivery could not be claimed';
  end if;

  update public.faal_subscription_deliveries
  set status='failed', lease_until=now() + interval '10 minutes'
  where id=v_delivery_id;

  select count(*) into v_claimed
  from public.claim_faal_subscription_delivery(v_delivery_id);
  if v_claimed <> 0 then
    raise exception 'failed delivery was reclaimed before its retry lease expired';
  end if;

  update public.faal_subscription_deliveries
  set lease_until=now() - interval '1 second'
  where id=v_delivery_id;

  select count(*) into v_claimed
  from public.claim_faal_subscription_delivery(v_delivery_id);
  if v_claimed <> 1 then
    raise exception 'failed delivery was not reclaimed after its retry lease expired';
  end if;

  if (select attempt_count from public.faal_subscription_deliveries where id=v_delivery_id) <> 2 then
    raise exception 'delivery attempt counter is incorrect';
  end if;
end;
$$;

select 'subscription migration integration tests passed' as result;
