-- Keep old purchases in history without queuing a new email for them.
alter table public.app_credit_purchases
  add column created_at timestamptz not null default now(),
  add column confirmation_sent_at timestamptz,
  add column confirmation_next_attempt_at timestamptz not null default now();

update public.app_credit_purchases
set created_at = coalesce(to_timestamp(latest_event_at / 1000.0), created_at),
    confirmation_sent_at = now();

create index app_credit_purchase_activity
  on public.app_credit_purchases (user_id, created_at desc);

grant select, update on public.app_credit_purchases to service_role;
