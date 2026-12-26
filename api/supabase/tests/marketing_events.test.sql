-- Disposable integration test for repeatable marketing engagement events.
begin;

insert into public.marketing_attributions (tgid, source, campaign, start_param)
values (424242, 'telegram_ads', 'ads_telegram_test', 'ads_telegram_test')
on conflict (tgid) do nothing;

insert into public.marketing_events (tgid, event_name, metadata)
values
  (424242, 'faal_generated', '{"content_type":"traditional"}'),
  (424242, 'faal_generated', '{"content_type":"traditional"}'),
  (424242, 'ai_faal_generated', '{"content_type":"ai"}'),
  (424242, 'ai_faal_generated', '{"content_type":"ai"}');

do $$
begin
  if (select count(*) from public.marketing_events where tgid = 424242 and event_name = 'faal_generated') <> 2 then
    raise exception 'Expected two repeatable traditional reading events';
  end if;
  if (select count(*) from public.marketing_events where tgid = 424242 and event_name = 'ai_faal_generated') <> 2 then
    raise exception 'Expected two repeatable AI reading events';
  end if;

  insert into public.marketing_events (tgid, event_name)
  values (424242, 'first_ai_faal');

  begin
    insert into public.marketing_events (tgid, event_name)
    values (424242, 'first_ai_faal');
    raise exception 'Expected first_ai_faal to be unique per user';
  exception when unique_violation then
    null;
  end;
end;
$$;

rollback;
