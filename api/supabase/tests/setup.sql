-- Disposable PostgreSQL test database bootstrap. Never run against production.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end;
$$;

create table public.profile (
  tgid bigint primary key
);
insert into public.profile(tgid) values (424242), (424243);

create table public.marketing_attributions (
  tgid bigint primary key references public.profile(tgid) on delete cascade,
  source text not null check (source in ('adsgram')),
  campaign text not null check (campaign ~ '^ads_[a-z0-9_-]{1,55}$'),
  start_param text not null,
  created_at timestamptz not null default now()
);
create table public.marketing_events (
  id bigint generated always as identity primary key,
  tgid bigint not null references public.marketing_attributions(tgid) on delete cascade,
  event_name text not null check (event_name in ('bot_started', 'mini_app_opened', 'first_faal', 'first_payment')),
  metadata jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  constraint marketing_events_one_per_user unique (tgid, event_name)
);
