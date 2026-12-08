-- Synthetic fixtures only; all changes are rolled back.
begin;
set local statement_timeout='30s';

insert into public.regions(id,name)
 values('f2900900-0000-4000-8000-000000000001','Unassigned finance test');
insert into auth.users(id,email,raw_user_meta_data) values
 ('f1900900-0000-4000-8000-000000000001','unassigned-admin@example.invalid','{}'),
 ('f1900900-0000-4000-8000-000000000002','unassigned-driver@example.invalid','{}');
update public.profiles set account_type='staff',role='admin'
 where id='f1900900-0000-4000-8000-000000000001';
update public.profiles set region_id='f2900900-0000-4000-8000-000000000001'
 where id='f1900900-0000-4000-8000-000000000002';
insert into public.drivers(id,name,region_id) values
 ('f3900900-0000-4000-8000-000000000001','Unassigned finance test driver',
  'f2900900-0000-4000-8000-000000000001');
insert into public.orders(id,date,end_date,status,region_id,driver,finance_by_date) values
 ('f4900900-0000-4000-8000-000000000001',
  (now() at time zone 'Asia/Tokyo')::date,(now() at time zone 'Asia/Tokyo')::date,'予約確定',
  'f2900900-0000-4000-8000-000000000001','Unassigned finance test driver',
  jsonb_build_object(((now() at time zone 'Asia/Tokyo')::date)::text,
   jsonb_build_object('driver','Unassigned finance test driver','fuelCost',0)));

set local role authenticated;
select set_config('request.jwt.claim.sub','f1900900-0000-4000-8000-000000000001',true);
select public.bind_driver_identity('f1900900-0000-4000-8000-000000000002',
 'f3900900-0000-4000-8000-000000000001');
reset role;
delete from public.driver_assignment_events where assignment_id in (
 select id from public.driver_assignments where order_id='f4900900-0000-4000-8000-000000000001');
delete from public.driver_assignments where order_id='f4900900-0000-4000-8000-000000000001';

set local role authenticated;
select set_config('request.jwt.claim.sub','f1900900-0000-4000-8000-000000000002',true);
select public.ensure_driver_historical_finance_links(to_char((now() at time zone 'Asia/Tokyo')::date,'YYYY-MM'));

do $test$
declare
 day date:=(now() at time zone 'Asia/Tokyo')::date;
 target_order_id uuid:='f4900900-0000-4000-8000-000000000001';
 link_id uuid; claim jsonb; fuel jsonb; receipt_path text; request_id uuid:=gen_random_uuid();
 expenses jsonb:=jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'type','company',
  'detail','Test parking','amount',500,'receipts','[]'::jsonb));
begin
 if day<date '2026-12-01' then raise exception 'Test requires a service day from 2026-12-01'; end if;
 if not exists(select 1 from public.driver_historical_orders_v2(day) h
  where h.order_id=target_order_id and h.order_start_date=day) then raise exception 'Unassigned order missing'; end if;
 select (item->>'assignmentId')::uuid into link_id
 from jsonb_array_elements(public.driver_historical_finance_data_v2(to_char(day,'YYYY-MM'))->'trips') item
 where item->>'orderStartDate'=day::text;
 if link_id is null then raise exception 'Finance link missing'; end if;
 claim:=public.submit_driver_historical_finance(link_id,'company',0,gen_random_uuid(),expenses,0);
 if claim->>'status'<>'pending' or claim->>'displayHistorical'<>'false' then
  raise exception 'Advance submission mismatch'; end if;
 receipt_path:=auth.uid()::text||'/'||day::text||'/'||gen_random_uuid()::text||'.jpg';
 if not public.can_access_driver_fuel_receipt(receipt_path,true) then raise exception 'Fuel receipt denied'; end if;
 insert into storage.objects(bucket_id,name) values('driver-fuel-receipts',receipt_path);
 fuel:=public.submit_driver_fuel_item(day,link_id,null,0,request_id,1200,jsonb_build_array(receipt_path));
 if fuel->>'status'<>'approved' or fuel->>'assignmentId'<>link_id::text then
  raise exception 'Fuel submission mismatch'; end if;
 if public.submit_driver_fuel_item(day,link_id,null,0,request_id,1200,jsonb_build_array(receipt_path))<>fuel then
  raise exception 'Fuel retry changed result'; end if;
 perform set_config('unassigned_test.link',link_id::text,true);
 perform set_config('unassigned_test.claim',claim->>'claimId',true);
 perform set_config('unassigned_test.receipt',receipt_path,true);
end;
$test$;

select set_config('request.jwt.claim.sub','f1900900-0000-4000-8000-000000000001',true);
do $test$
declare
 day date:=(now() at time zone 'Asia/Tokyo')::date;
 link_id uuid:=current_setting('unassigned_test.link')::uuid;
 claim_id uuid:=current_setting('unassigned_test.claim')::uuid;
 result jsonb;
begin
 if exists(select 1 from public.driver_identity()) then raise exception 'Admin unexpectedly has driver identity'; end if;
 result:=public.review_driver_advance(link_id,'company',1,'approved','',claim_id);
 if result->>'status'<>'approved' then raise exception 'Advance review failed'; end if;
 if not public.can_read_approved_order_receipt('driver-fuel-receipts',current_setting('unassigned_test.receipt')) then
  raise exception 'Staff fuel receipt denied'; end if;
 if not exists(select 1 from jsonb_array_elements(public.staff_order_receipts(
  'f4900900-0000-4000-8000-000000000001',day)) item
  where item->>'path'=current_setting('unassigned_test.receipt')) then
  raise exception 'Fuel receipt missing from order'; end if;
end;
$test$;
reset role;
do $test$
declare
 day date:=(now() at time zone 'Asia/Tokyo')::date;
 finance jsonb;
begin
 select finance_by_date->day::text into finance from public.orders
  where id='f4900900-0000-4000-8000-000000000001';
 if finance->>'fuelCost'<>'1200' or finance->>'driverAdvanceCompanyReport'<>'500' then
  raise exception 'Finance amounts incorrect'; end if;
 if exists(select 1 from public.driver_assignments where order_id='f4900900-0000-4000-8000-000000000001') then
  raise exception 'Financial posting created an assignment'; end if;
end;
$test$;
rollback;
