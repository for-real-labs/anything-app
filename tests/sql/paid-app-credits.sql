\set ON_ERROR_STOP on
\ir bootstrap.sql
\ir ../../supabase/migrations/202610310001_app_studio.sql
\ir ../../supabase/migrations/202610310002_job_lock_order.sql
\ir ../../supabase/migrations/202610310003_claim_jobs.sql
\ir ../../supabase/migrations/202610310004_unlimited_app_access.sql
\ir ../../supabase/migrations/202610310005_app_safety.sql
\ir ../../supabase/migrations/202611300001_paid_app_credits.sql

begin;
do $$
declare
  buyer uuid := gen_random_uuid();
  other_buyer uuid := gen_random_uuid();
  free_job uuid := gen_random_uuid();
  paid_job uuid := gen_random_uuid();
  revision_job uuid := gen_random_uuid();
  app uuid;
  sku text := 'com.forreallabs.anythingapp.credits.small';
begin
  insert into auth.users(id,email,email_confirmed_at)
    values (buyer,'buyer@example.com',now()),(other_buyer,'other@example.com',now());
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,false);
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,false);
  assert (public.ensure_app_account(buyer)).paid_credits=349;
  begin
    perform public.apply_app_credit_purchase('Production','123',other_buyer,sku,349,false);
    raise exception 'Replay succeeded on another account';
  exception when raise_exception then
    if sqlerrm <> 'Purchase unavailable' then raise; end if;
  end;

  perform public.reserve_metered_app_job(buyer,free_job,null,'use free build first',0);
  perform public.complete_metered_app_job(free_job,'Free','<html></html>',100000000);
  assert (public.ensure_app_account(buyer)).credits=9;
  assert (public.ensure_app_account(buyer)).paid_credits=349;
  update public.app_accounts set credits=0 where user_id=buyer;
  begin
    perform public.reserve_metered_app_job(buyer,paid_job,null,'not confirmed',0);
    raise exception 'Charged an unconfirmed build';
  exception when raise_exception then
    if sqlerrm <> 'Confirm the credit limit before generating' then raise; end if;
  end;

  perform public.reserve_metered_app_job(buyer,paid_job,null,'paid build',130);
  perform public.reserve_metered_app_job(buyer,paid_job,null,'paid build retry',130);
  assert (public.ensure_app_account(buyer)).paid_credits=219;
  perform public.complete_metered_app_job(paid_job,'Paid','<html></html>',31000000);
  perform public.complete_metered_app_job(paid_job,'Paid retry','<html></html>',31000000);
  select app_id into app from public.app_jobs where id=paid_job;
  assert (select title from public.created_apps where id=app)='Paid';
  assert (public.ensure_app_account(buyer)).paid_credits=342, 'Expected a seven-credit charge';

  perform public.reserve_metered_app_job(buyer,revision_job,app,'paid revision',130);
  begin
    perform public.delete_idle_app(buyer,app);
    raise exception 'Deleted an app during a paid job';
  exception when sqlstate '55006' then null;
  end;
  perform public.fail_app_job(revision_job,'test');
  perform public.fail_app_job(revision_job,'test again');
  assert (public.ensure_app_account(buyer)).paid_credits=342;
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,true,1000);
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,true,1000);
  assert (public.ensure_app_account(buyer)).paid_credits=-7;
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,false,2000);
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,false,2000);
  perform public.apply_app_credit_purchase('Production','123',buyer,sku,349,true,1000);
  assert (public.ensure_app_account(buyer)).paid_credits=342;
  perform public.apply_app_credit_purchase('Production','124',buyer,sku,349,true,1000);
  begin
    perform public.apply_app_credit_purchase('Production','124',buyer,sku,349,false);
    raise exception 'A refunded purchase was redeemed';
  exception when raise_exception then
    if sqlerrm <> 'Purchase unavailable' then raise; end if;
  end;
  assert not has_function_privilege('authenticated',
    'public.apply_app_credit_purchase(text,text,uuid,text,integer,boolean,bigint)','EXECUTE');
  assert not has_function_privilege('authenticated',
    'public.complete_metered_app_job(uuid,text,text,bigint)','EXECUTE');
  assert not has_table_privilege('authenticated','public.app_credit_purchases','SELECT');
end $$;
rollback;
\echo 'PASS: paid purchase, replay, hold, settlement, refund, and permissions'
