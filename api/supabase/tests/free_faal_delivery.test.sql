-- Integration checks for persistent onboarding Faal delivery.
-- Run only on the disposable PostgreSQL database used by CI.

do $$
declare
  v_first jsonb;
  v_duplicate jsonb;
  v_conflict jsonb;
  v_delivery_id uuid;
  v_claimed integer;
  v_completed boolean;
  v_refunded boolean;
  v_uncertain boolean;
  v_before integer;
begin
  if not exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'free_faal_deliveries'
  ) then
    raise exception 'free_faal_deliveries table was not created';
  end if;

  if not (select relrowsecurity from pg_class where oid='public.free_faal_deliveries'::regclass) then
    raise exception 'RLS is not enabled on free_faal_deliveries';
  end if;

  if has_function_privilege('anon', 'public.reserve_free_faal_delivery(text,bigint,jsonb)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.reserve_free_faal_delivery(text,bigint,jsonb)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.reserve_free_faal_delivery(text,bigint,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.claim_free_faal_delivery(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.claim_free_faal_delivery(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.claim_free_faal_delivery(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.complete_free_faal_delivery(uuid,bigint)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.complete_free_faal_delivery(uuid,bigint)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.complete_free_faal_delivery(uuid,bigint)', 'EXECUTE')
     or has_function_privilege('anon', 'public.fail_free_faal_delivery(uuid,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.fail_free_faal_delivery(uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.fail_free_faal_delivery(uuid,text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.mark_free_faal_delivery_uncertain(uuid,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.mark_free_faal_delivery_uncertain(uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.mark_free_faal_delivery_uncertain(uuid,text)', 'EXECUTE') then
    raise exception 'free Faal delivery RPC grants are incorrect';
  end if;

  if has_table_privilege('anon', 'public.free_faal_deliveries', 'SELECT')
     or has_table_privilege('authenticated', 'public.free_faal_deliveries', 'SELECT')
     or not has_table_privilege('service_role', 'public.free_faal_deliveries', 'SELECT')
     or not has_table_privilege('service_role', 'public.free_faal_deliveries', 'INSERT')
     or not has_table_privilege('service_role', 'public.free_faal_deliveries', 'UPDATE') then
    raise exception 'free Faal delivery table grants are incorrect';
  end if;

  update public.profile set free_remaining=3, remained_hafez=0 where tgid=424242;
  update public.profile set free_remaining=3, remained_hafez=0 where tgid=424243;
  v_before := (select free_remaining from public.profile where tgid=424242);

  v_first := public.reserve_free_faal_delivery(
    'test:onboarding:424242:1001', 424242,
    '{"title":"غزل آزمایشی","poem":"متن غزل","interpretation":"تعبیر آزمایشی"}'::jsonb
  );
  if coalesce((v_first->>'ok')::boolean, false) is not true
     or coalesce((v_first->>'already_exists')::boolean, true) is not false then
    raise exception 'first reservation failed: %', v_first;
  end if;
  v_delivery_id := (v_first->>'delivery_id')::uuid;

  if (select free_remaining from public.profile where tgid=424242) <> v_before - 1 then
    raise exception 'credit was not deducted exactly once at reservation';
  end if;

  v_duplicate := public.reserve_free_faal_delivery(
    'test:onboarding:424242:1001', 424242,
    '{"title":"different payload","poem":"different","interpretation":"different"}'::jsonb
  );
  if coalesce((v_duplicate->>'already_exists')::boolean, false) is not true
     or (v_duplicate->>'delivery_id')::uuid <> v_delivery_id then
    raise exception 'duplicate reservation was not idempotent: %', v_duplicate;
  end if;
  if v_duplicate->'payload'->>'title' <> 'غزل آزمایشی' then
    raise exception 'duplicate request replaced the original saved payload';
  end if;
  if (select free_remaining from public.profile where tgid=424242) <> v_before - 1 then
    raise exception 'duplicate reservation consumed a second credit';
  end if;

  -- Reusing another user's request key must not reveal the saved payload or
  -- delivery identifier, and must not consume the second user's credit.
  v_conflict := public.reserve_free_faal_delivery(
    'test:onboarding:424242:1001', 424243,
    '{"title":"cross-user payload","poem":"x","interpretation":"x"}'::jsonb
  );
  if coalesce((v_conflict->>'ok')::boolean, true) is not false
     or v_conflict->>'reason' <> 'request_key_conflict'
     or v_conflict ? 'payload'
     or v_conflict ? 'delivery_id' then
    raise exception 'cross-user request-key reuse was not rejected safely: %', v_conflict;
  end if;
  if (select free_remaining from public.profile where tgid=424243) <> 3 then
    raise exception 'cross-user request-key conflict consumed a credit';
  end if;

  select count(*) into v_claimed
  from public.claim_free_faal_delivery(v_delivery_id);
  if v_claimed <> 1 then raise exception 'pending delivery could not be claimed'; end if;

  select count(*) into v_claimed
  from public.claim_free_faal_delivery(v_delivery_id);
  if v_claimed <> 0 then raise exception 'sending delivery was claimed more than once'; end if;

  v_completed := public.complete_free_faal_delivery(v_delivery_id, 88001);
  if v_completed is not true then raise exception 'delivery completion failed'; end if;
  if public.complete_free_faal_delivery(v_delivery_id, 88002) is true then
    raise exception 'delivered record was completed twice';
  end if;
  if (select free_remaining from public.profile where tgid=424242) <> v_before - 1 then
    raise exception 'successful delivery was refunded';
  end if;
  if public.complete_free_faal_delivery(v_delivery_id, null) is true then
    raise exception 'completion accepted a null Telegram message id';
  end if;

  -- Explicit Telegram rejection refunds the exact credit bucket once.
  v_first := public.reserve_free_faal_delivery(
    'test:onboarding:424242:1002', 424242,
    '{"title":"second","poem":"poem","interpretation":"interpretation"}'::jsonb
  );
  v_delivery_id := (v_first->>'delivery_id')::uuid;
  perform * from public.claim_free_faal_delivery(v_delivery_id);
  v_refunded := public.fail_free_faal_delivery(v_delivery_id, 'telegram_rejected_request');
  if v_refunded is not true then raise exception 'confirmed failure did not refund'; end if;
  if public.fail_free_faal_delivery(v_delivery_id, 'duplicate_refund') is true then
    raise exception 'confirmed failure refunded twice';
  end if;
  if (select free_remaining from public.profile where tgid=424242) <> v_before - 1 then
    raise exception 'confirmed failure refund did not restore exactly one credit';
  end if;

  -- A replay after an explicit rejection may safely reserve again and reuse
  -- the original reading payload, without charging twice for the failed try.
  v_duplicate := public.reserve_free_faal_delivery(
    'test:onboarding:424242:1002', 424242,
    '{"title":"should not replace saved payload","poem":"x","interpretation":"x"}'::jsonb
  );
  if coalesce((v_duplicate->>'ok')::boolean, false) is not true
     or v_duplicate->>'status' <> 'pending'
     or v_duplicate->'payload'->>'title' <> 'second' then
    raise exception 'confirmed failure retry did not reuse the saved payload: %', v_duplicate;
  end if;
  if (select free_remaining from public.profile where tgid=424242) <> v_before - 2 then
    raise exception 'confirmed failure retry did not reserve exactly one new credit';
  end if;

  -- An uncertain network outcome must not refund or become automatically claimable.
  v_first := public.reserve_free_faal_delivery(
    'test:onboarding:424242:1003', 424242,
    '{"title":"third","poem":"poem","interpretation":"interpretation"}'::jsonb
  );
  v_delivery_id := (v_first->>'delivery_id')::uuid;
  perform * from public.claim_free_faal_delivery(v_delivery_id);
  v_uncertain := public.mark_free_faal_delivery_uncertain(v_delivery_id, 'network_timeout');
  if v_uncertain is not true then raise exception 'uncertain state transition failed'; end if;
  if public.mark_free_faal_delivery_uncertain(v_delivery_id, 'retry') is true then
    raise exception 'uncertain state was changed twice';
  end if;
  if (select free_remaining from public.profile where tgid=424242) <> v_before - 2 then
    raise exception 'uncertain delivery was incorrectly refunded';
  end if;
  select count(*) into v_claimed
  from public.claim_free_faal_delivery(v_delivery_id);
  if v_claimed <> 0 then raise exception 'uncertain delivery was claimable for duplicate send'; end if;

  -- Purchased credits are used before free credits and refunded to the same bucket.
  update public.profile set free_remaining=3, remained_hafez=2 where tgid=424243;
  v_first := public.reserve_free_faal_delivery(
    'test:onboarding:424243:2001', 424243,
    '{"title":"purchased","poem":"poem","interpretation":"interpretation"}'::jsonb
  );
  v_delivery_id := (v_first->>'delivery_id')::uuid;
  if (select remained_hafez from public.profile where tgid=424243) <> 1
     or (select free_remaining from public.profile where tgid=424243) <> 3 then
    raise exception 'reservation did not prioritize purchased credit';
  end if;
  perform * from public.claim_free_faal_delivery(v_delivery_id);
  perform public.fail_free_faal_delivery(v_delivery_id, 'telegram_rejected_request');
  if (select remained_hafez from public.profile where tgid=424243) <> 2
     or (select free_remaining from public.profile where tgid=424243) <> 3 then
    raise exception 'refund did not restore purchased credit bucket';
  end if;

  -- No-credit requests do not create a delivery row.
  update public.profile set free_remaining=0, remained_hafez=0 where tgid=424243;
  v_first := public.reserve_free_faal_delivery(
    'test:onboarding:424243:2002', 424243,
    '{"title":"no credit","poem":"poem","interpretation":"interpretation"}'::jsonb
  );
  if v_first->>'reason' <> 'no_credit' then
    raise exception 'no-credit reservation returned an unexpected result: %', v_first;
  end if;
  if exists (select 1 from public.free_faal_deliveries where request_key='test:onboarding:424243:2002') then
    raise exception 'no-credit request unexpectedly created a delivery';
  end if;
end;
$$;

select 'persistent free Faal delivery integration tests passed' as result;
