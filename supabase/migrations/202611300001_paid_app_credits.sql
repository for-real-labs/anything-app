alter table public.app_accounts add column paid_credits integer not null default 0;
alter table public.app_jobs
  add column generation_provider text not null default 'anthropic'
    check (generation_provider in ('anthropic','openai')),
  add column reserved_paid_credits integer not null default 0,
  add column spent_paid_credits integer,
  add column provider_cost_nano_usd bigint;

create or replace function public.fail_app_job(jid uuid, reason text) returns void
language plpgsql security definer set search_path=public as $$
declare job app_jobs; uid uuid;
begin
  select user_id into uid from app_jobs where id=jid;
  perform 1 from app_accounts where user_id=uid for update;
  select * into job from app_jobs where id=jid for update;
  if job.status='pending' then
    update app_jobs set status='failed',error=reason where id=jid;
    update app_accounts set credits=credits+case when job.charged then 1 else 0 end,
      paid_credits=paid_credits+job.reserved_paid_credits where user_id=uid;
  end if;
end $$;

create function public.reserve_metered_app_job(
  uid uuid, jid uuid, gid uuid, instruction text, paid_limit integer
) returns public.app_jobs
language plpgsql security definer set search_path=public as $$
declare account app_accounts; job app_jobs;
begin
  perform ensure_app_account(uid);
  select * into account from app_accounts where user_id=uid for update;
  for job in select * from app_jobs where user_id=uid and status='pending'
      and created_at < now()-interval '10 minutes' loop
    perform fail_app_job(job.id,'Generation interrupted. Your credits were returned.');
  end loop;
  select * into job from app_jobs where id=jid;
  if found then
    if job.user_id<>uid then raise exception 'Request ID unavailable'; end if;
    return job;
  end if;
  if exists(select 1 from app_jobs where user_id=uid and status='pending') then
    raise exception 'An app is already generating';
  end if;
  if gid is not null and not exists(select 1 from created_apps where id=gid and user_id=uid) then
    raise exception 'App not found';
  end if;
  select * into account from app_accounts where user_id=uid;
  -- The legacy RPC still owns starter-credit admission and validation.
  if account.unlimited or account.credits>0 then
    job:=reserve_app_job(uid,jid,gid,instruction);
    update app_jobs set generation_provider='openai' where id=jid returning * into job;
    return job;
  end if;
  if paid_limit is null or paid_limit<=0 then raise exception 'Confirm the credit limit before generating'; end if;
  if account.paid_credits<paid_limit then raise exception 'Add credits to continue'; end if;
  update app_accounts set paid_credits=paid_credits-paid_limit where user_id=uid;
  insert into app_jobs(id,user_id,app_id,prompt,charged,reserved_paid_credits,generation_provider)
    values(jid,uid,gid,instruction,false,paid_limit,'openai') returning * into job;
  return job;
end $$;

create function public.complete_metered_app_job(
  jid uuid, app_title text, app_html text, provider_cost bigint
) returns void
language plpgsql security definer set search_path=public as $$
declare job app_jobs; uid uuid; charged_credits integer;
begin
  select user_id into uid from app_jobs where id=jid;
  perform 1 from app_accounts where user_id=uid for update;
  select * into job from app_jobs where id=jid for update;
  if not found or job.status<>'pending' or job.generation_provider<>'openai' then return; end if;
  if provider_cost is null or provider_cost<=0 then raise exception 'Invalid generation cost'; end if;
  charged_credits:=case when job.reserved_paid_credits>0
    then ceil(provider_cost::numeric/5000000)::integer else 0 end;
  if charged_credits>job.reserved_paid_credits then raise exception 'Generation exceeded credit limit'; end if;
  perform complete_app_job(jid,app_title,app_html);
  update app_jobs set spent_paid_credits=charged_credits,provider_cost_nano_usd=provider_cost where id=jid;
  if job.reserved_paid_credits>0 then
    update app_accounts set paid_credits=paid_credits+job.reserved_paid_credits-charged_credits where user_id=uid;
  end if;
end $$;

-- Keep transaction markers after account deletion so StoreKit cannot replay a purchase.
create table public.app_credit_purchases (
  environment text not null,
  transaction_id text not null,
  user_id uuid references auth.users on delete set null,
  product_id text not null,
  credits integer not null check (credits>0),
  refunded boolean not null,
  latest_event_at bigint,
  primary key(environment,transaction_id)
);
alter table public.app_credit_purchases enable row level security;
revoke all on public.app_credit_purchases from anon,authenticated;

create function public.apply_app_credit_purchase(
  store_environment text, purchase_id text, uid uuid, sku text, amount integer, is_refund boolean, event_at bigint default null
) returns void
language plpgsql security definer set search_path=public as $$
declare purchase app_credit_purchases; inserted boolean;
begin
  if not is_refund then perform ensure_app_account(uid); end if;
  perform 1 from app_accounts where user_id=uid for update;
  insert into app_credit_purchases(environment,transaction_id,user_id,product_id,credits,refunded,latest_event_at)
    values(store_environment,purchase_id,(select id from auth.users where id=uid),sku,amount,is_refund,event_at)
    on conflict do nothing;
  inserted:=found;
  select * into purchase from app_credit_purchases
    where environment=store_environment and transaction_id=purchase_id for update;
  if purchase.product_id<>sku or purchase.credits<>amount then raise exception 'Purchase mismatch'; end if;
  if inserted then
    if not is_refund then
      update app_accounts set paid_credits=paid_credits+amount where user_id=uid;
    end if;
  elsif event_at is null then
    if purchase.user_id is distinct from uid or purchase.refunded then raise exception 'Purchase unavailable'; end if;
  elsif purchase.latest_event_at is null or event_at>purchase.latest_event_at then
    update app_credit_purchases set refunded=is_refund,latest_event_at=event_at
      where environment=store_environment and transaction_id=purchase_id;
    if purchase.refunded<>is_refund then
      update app_accounts set paid_credits=paid_credits+case when is_refund then -amount else amount end
        where user_id=purchase.user_id;
    end if;
  end if;
end $$;
revoke execute on function public.reserve_metered_app_job(uuid,uuid,uuid,text,integer),
  public.complete_metered_app_job(uuid,text,text,bigint),
  public.apply_app_credit_purchase(text,text,uuid,text,integer,boolean,bigint) from public,anon,authenticated;
grant execute on function public.reserve_metered_app_job(uuid,uuid,uuid,text,integer),
  public.complete_metered_app_job(uuid,text,text,bigint),
  public.apply_app_credit_purchase(text,text,uuid,text,integer,boolean,bigint) to service_role;

create function public.delete_idle_app(uid uuid, gid uuid) returns boolean
language plpgsql security definer set search_path=public as $$
begin
  perform 1 from app_accounts where user_id=uid for update;
  if exists(select 1 from app_jobs where app_id=gid and user_id=uid and status='pending') then
    raise exception 'Wait for the update to finish before deleting this app.' using errcode='55006';
  end if;
  delete from created_apps where id=gid and user_id=uid;
  return found;
end $$;
revoke execute on function public.delete_idle_app(uuid,uuid) from public,anon,authenticated;
grant execute on function public.delete_idle_app(uuid,uuid) to service_role;

-- Apple reviews the first consumables using sandbox-signed transactions. Limit
-- credits funded by the service during review to one sandbox grant per pack.
create function public.apply_sandbox_app_credit_purchase(
  store_environment text, purchase_id text, uid uuid, sku text, amount integer, is_refund boolean
) returns void
language plpgsql security definer set search_path=public as $$
begin
  if store_environment is distinct from 'Sandbox' or is_refund is distinct from false then
    raise exception 'Invalid sandbox credit purchase';
  end if;
  perform ensure_app_account(uid);
  if exists(select 1 from app_credit_purchases
      where environment='Sandbox' and user_id=uid and product_id=sku and transaction_id<>purchase_id) then
    raise exception 'This pack was already tested on this account.';
  end if;
  perform apply_app_credit_purchase(store_environment,purchase_id,uid,sku,amount,false);
end $$;
revoke execute on function public.apply_sandbox_app_credit_purchase(text,text,uuid,text,integer,boolean)
  from public,anon,authenticated;
grant execute on function public.apply_sandbox_app_credit_purchase(text,text,uuid,text,integer,boolean)
  to service_role;
