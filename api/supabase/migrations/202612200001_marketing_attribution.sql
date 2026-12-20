-- First-touch attribution and first-conversion events for paid acquisition campaigns.
-- This migration is additive and safe to re-run.

create table if not exists public.marketing_attributions (
  tgid bigint primary key references public.profile(tgid) on delete cascade,
  source text not null check (source in ('adsgram')),
  campaign text not null check (campaign ~ '^ads_[a-z0-9_-]{1,55}$'),
  start_param text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.marketing_events (
  id bigint generated always as identity primary key,
  tgid bigint not null references public.marketing_attributions(tgid) on delete cascade,
  event_name text not null check (event_name in ('bot_started', 'mini_app_opened', 'first_faal', 'first_payment')),
  metadata jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  constraint marketing_events_one_per_user unique (tgid, event_name)
);

create index if not exists marketing_attributions_campaign_idx
  on public.marketing_attributions(source, campaign, created_at desc);

create index if not exists marketing_events_event_time_idx
  on public.marketing_events(event_name, occurred_at desc);

alter table public.marketing_attributions enable row level security;
alter table public.marketing_events enable row level security;

revoke all on public.marketing_attributions from public, anon, authenticated;
revoke all on public.marketing_events from public, anon, authenticated;
grant select, insert, update on public.marketing_attributions to service_role;
grant select, insert, update on public.marketing_events to service_role;
grant usage, select on sequence public.marketing_events_id_seq to service_role;
