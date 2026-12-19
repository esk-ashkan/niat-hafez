-- Paid recurring Hafez readings. This is separate from credit payments and their RPCs.
create table if not exists public.faal_subscription_payments (
  invoice_id bigint primary key,
  tgid bigint not null references public.profile(tgid),
  plan text not null check (plan in ('daily', 'weekly')),
  content_type text not null check (content_type in ('traditional', 'ai')),
  amount_rial bigint not null check (amount_rial > 0),
  status text not null default 'PENDING' check (status in ('PENDING', 'PAID', 'FAILED')),
  subscription_id uuid,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create table if not exists public.faal_subscriptions (
  id uuid primary key default gen_random_uuid(),
  tgid bigint not null references public.profile(tgid),
  plan text not null check (plan in ('daily', 'weekly')),
  content_type text not null check (content_type in ('traditional', 'ai')),
  intention text not null default 'general'
    check (intention in ('general', 'love', 'career', 'financial', 'education', 'family', 'migration', 'decision')),
  status text not null default 'active' check (status in ('active', 'expired', 'cancelled')),
  payment_invoice_id bigint not null unique references public.faal_subscription_payments(invoice_id),
  activated_at timestamptz not null,
  expires_at timestamptz not null,
  next_delivery_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expires_at > activated_at)
);

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'faal_subscription_payments_subscription_fk'
      and conrelid = 'public.faal_subscription_payments'::regclass
  ) then
    alter table public.faal_subscription_payments
      add constraint faal_subscription_payments_subscription_fk
      foreign key (subscription_id) references public.faal_subscriptions(id);
  end if;
end;
$$;

create index if not exists faal_subscriptions_due_idx
  on public.faal_subscriptions(next_delivery_at)
  where status = 'active';

create index if not exists faal_subscriptions_user_idx
  on public.faal_subscriptions(tgid, status, expires_at desc);

create table if not exists public.faal_subscription_deliveries (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.faal_subscriptions(id) on delete cascade,
  scheduled_for timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'sent', 'failed')),
  payload jsonb,
  telegram_message_id text,
  error_message text,
  attempt_count integer not null default 0,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (subscription_id, scheduled_for)
);

create index if not exists faal_subscription_deliveries_retry_idx
  on public.faal_subscription_deliveries(status, lease_until, scheduled_for);

-- Payment activation and subscription creation are one transaction and idempotent.
create or replace function public.activate_faal_subscription(
  p_invoice_id bigint,
  p_activated_at timestamptz,
  p_expires_at timestamptz,
  p_next_delivery_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment public.faal_subscription_payments%rowtype;
  v_subscription public.faal_subscriptions%rowtype;
begin
  select * into v_payment
  from public.faal_subscription_payments
  where invoice_id = p_invoice_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'unknown_invoice');
  end if;

  if v_payment.status = 'PAID' then
    select * into v_subscription
    from public.faal_subscriptions
    where id = v_payment.subscription_id;
    return jsonb_build_object(
      'ok', true,
      'already_paid', true,
      'subscription_id', v_subscription.id
    );
  end if;

  if v_payment.status <> 'PENDING' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_payment_status');
  end if;

  if p_activated_at is null or p_expires_at is null or p_next_delivery_at is null
     or p_expires_at <= p_activated_at
     or p_next_delivery_at <= p_activated_at
     or p_next_delivery_at >= p_expires_at then
    return jsonb_build_object('ok', false, 'reason', 'invalid_subscription_schedule');
  end if;

  insert into public.faal_subscriptions (
    tgid, plan, content_type, intention, payment_invoice_id,
    activated_at, expires_at, next_delivery_at
  ) values (
    v_payment.tgid, v_payment.plan, v_payment.content_type, 'general',
    v_payment.invoice_id, p_activated_at, p_expires_at, p_next_delivery_at
  )
  returning * into v_subscription;

  update public.faal_subscription_payments
  set status = 'PAID', paid_at = p_activated_at, subscription_id = v_subscription.id
  where invoice_id = p_invoice_id;

  return jsonb_build_object(
    'ok', true,
    'already_paid', false,
    'subscription_id', v_subscription.id
  );
end;
$$;

-- Atomically reserve a scheduled occurrence and advance the schedule. The unique
-- key on (subscription_id, scheduled_for) is the final duplicate-delivery guard.
create or replace function public.reserve_faal_subscription_delivery(
  p_subscription_id uuid,
  p_scheduled_for timestamptz,
  p_next_delivery_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_subscription public.faal_subscriptions%rowtype;
  v_delivery public.faal_subscription_deliveries%rowtype;
begin
  select * into v_subscription
  from public.faal_subscriptions
  where id = p_subscription_id
  for update;

  if not found or v_subscription.status <> 'active' then
    return jsonb_build_object('ok', false, 'reason', 'inactive_subscription');
  end if;

  if p_scheduled_for is null or p_next_delivery_at is null
     or p_next_delivery_at <= p_scheduled_for
     or v_subscription.next_delivery_at <> p_scheduled_for
     or p_scheduled_for > now()
     or p_scheduled_for >= v_subscription.expires_at then
    return jsonb_build_object('ok', false, 'reason', 'schedule_changed');
  end if;

  insert into public.faal_subscription_deliveries(subscription_id, scheduled_for)
  values (p_subscription_id, p_scheduled_for)
  on conflict (subscription_id, scheduled_for) do nothing
  returning * into v_delivery;

  if v_delivery.id is null then
    select * into v_delivery
    from public.faal_subscription_deliveries
    where subscription_id = p_subscription_id and scheduled_for = p_scheduled_for;
  end if;

  update public.faal_subscriptions
  set next_delivery_at = p_next_delivery_at, updated_at = now()
  where id = p_subscription_id;

  return jsonb_build_object('ok', true, 'delivery_id', v_delivery.id);
end;
$$;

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
      or (status = 'processing' and lease_until < now())
    )
  returning *;
$$;

create or replace function public.update_faal_subscription_intention(
  p_subscription_id uuid,
  p_tgid bigint,
  p_intention text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_intention is null or p_intention not in ('general', 'love', 'career', 'financial', 'education', 'family', 'migration', 'decision') then
    return false;
  end if;

  update public.faal_subscriptions
  set intention = p_intention, updated_at = now()
  where id = p_subscription_id and tgid = p_tgid
    and content_type = 'ai' and status = 'active';

  return found;
end;
$$;

-- Keep the tables inaccessible through the public Data API by default.
alter table public.faal_subscription_payments enable row level security;
alter table public.faal_subscriptions enable row level security;
alter table public.faal_subscription_deliveries enable row level security;

revoke all on public.faal_subscription_payments from public, anon, authenticated;
revoke all on public.faal_subscriptions from public, anon, authenticated;
revoke all on public.faal_subscription_deliveries from public, anon, authenticated;
grant select, insert, update on public.faal_subscription_payments to service_role;
grant select, insert, update on public.faal_subscriptions to service_role;
grant select, insert, update on public.faal_subscription_deliveries to service_role;

revoke all on function public.activate_faal_subscription(bigint, timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.reserve_faal_subscription_delivery(uuid, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.claim_faal_subscription_delivery(uuid) from public, anon, authenticated;
revoke all on function public.update_faal_subscription_intention(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.activate_faal_subscription(bigint, timestamptz, timestamptz, timestamptz) to service_role;
grant execute on function public.reserve_faal_subscription_delivery(uuid, timestamptz, timestamptz) to service_role;
grant execute on function public.claim_faal_subscription_delivery(uuid) to service_role;
grant execute on function public.update_faal_subscription_intention(uuid, bigint, text) to service_role;
