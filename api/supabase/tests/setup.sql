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
  tgid bigint primary key,
  free_remaining integer not null default 3,
  remained_hafez integer not null default 0,
  ai_free_remaining integer not null default 2,
  remained_ai integer not null default 0,
  last_visit timestamptz
);
insert into public.profile(tgid) values (424242), (424243);
