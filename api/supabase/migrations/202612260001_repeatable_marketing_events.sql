-- Track every successful reading while preserving one-time acquisition milestones.
-- Existing first-conversion rows remain intact. Safe to re-run.

alter table public.marketing_events
  drop constraint if exists marketing_events_one_per_user;

alter table public.marketing_events
  drop constraint if exists marketing_events_event_name_check;

alter table public.marketing_events
  add constraint marketing_events_event_name_check
  check (event_name in (
    'bot_started',
    'mini_app_opened',
    'first_faal',
    'first_ai_faal',
    'first_payment',
    'faal_generated',
    'ai_faal_generated'
  ));

-- Keep acquisition milestones unique per user, but allow repeatable reading events.
create unique index if not exists marketing_events_one_per_user_first_conversion
  on public.marketing_events(tgid, event_name)
  where event_name in ('bot_started', 'mini_app_opened', 'first_faal', 'first_ai_faal', 'first_payment');

create index if not exists marketing_events_user_activity_idx
  on public.marketing_events(tgid, occurred_at desc);
