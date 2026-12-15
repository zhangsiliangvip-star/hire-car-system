begin;
do $$
declare
 u uuid:='fd000000-0000-4000-8000-000000000001';
 region uuid:='fd000000-0000-4000-8000-000000000002';
 driver uuid:='fd000000-0000-4000-8000-000000000003';
 req uuid:='fd000000-0000-4000-8000-000000000004';
 stop_id uuid:='fd000000-0000-4000-8000-000000000005';
 d jsonb; newer jsonb; payload jsonb; result jsonb; report_id uuid; version bigint;
begin
 if current_setting('app.driver_report_isolated_test',true) is distinct from 'enabled' then
  raise exception 'This test must be explicitly enabled on the isolated test database';
 end if;
 insert into public.regions(id,name) values(region,'Temporary report test');
 insert into auth.users(id,email) values(u,'temporary-report-test@example.invalid');
 insert into public.profiles(id,email,role,account_type,region_id)
 values(u,'temporary-report-test@example.invalid','user','driver',region)
 on conflict(id) do update set email=excluded.email,role=excluded.role,
  account_type=excluded.account_type,region_id=excluded.region_id;
 insert into public.drivers(id,region_id,name) values(driver,region,'Temporary report test');
 perform set_config('request.jwt.claim.sub',u::text,true);
 insert into public.driver_auth_links(driver_id,user_id,region_id,linked_by,updated_by)
 values(driver,u,region,u,u);
 d:=public.driver_report_draft_save_checked('2026-10-27',null,0,'','{}','[]',null);
 payload:=jsonb_build_object(
  'header',jsonb_build_object('serviceDate','2026-10-27','vehicleNumber','','driverName','','passengerCount',null),
  'departure',jsonb_build_object('address','Hotel A','km',100,'departedAt','2026-10-27T09:00:00+09:00'),
  'return',jsonb_build_object('address','Hotel B','km',130,'returnedAt','2026-10-27T18:00:00+09:00'),
  'stops',jsonb_build_array(jsonb_build_object('id',stop_id,'address','Tour stop',
   'arrivedAt','2026-10-27T12:00:00+09:00','arrivedKm',115,
   'departedAt','2026-10-27T13:00:00+09:00','departedKm',115)));
 begin
  perform public.driver_report_submit_complete(null,0,req,'2026-10-27',d,
   jsonb_set(payload,'{return,km}','90'));
  raise exception 'Invalid submission unexpectedly succeeded';
 exception when sqlstate '22023' then null;
 end;
 if exists(select 1 from public.driver_daily_reports where driver_id=driver)
  or not exists(select 1 from public.driver_report_drafts where driver_id=driver) then
  raise exception 'Invalid submission changed report or draft';
 end if;
 result:=public.driver_report_submit_complete(null,0,req,'2026-10-27',d,payload);
 report_id:=(result->>'id')::uuid; version:=(result->>'version')::bigint;
 if result->>'departureAddress'<>'Hotel A' or result->>'returnAddress'<>'Hotel B'
  or jsonb_array_length(result->'stops')<>1 then raise exception 'Wrong submitted result'; end if;
 newer:=public.driver_report_draft_save_checked('2026-10-27',report_id,version,'',
  '{"report-header/driverName":"new edit"}','[]',null);
 result:=public.driver_report_submit_complete(null,0,req,'2026-10-27',d,payload);
 if not exists(select 1 from public.driver_report_drafts where driver_id=driver and fields=newer->'fields') then
  raise exception 'Retry deleted the newer draft';
 end if;
 begin
  perform public.driver_report_draft_save_checked('2026-10-27',report_id,version,'','{}','[]',null);
  raise exception 'Stale draft unexpectedly overwrote new draft';
 exception when sqlstate '40001' then null;
 end;
 if (select count(*) from public.driver_daily_reports where driver_id=driver)<>1 then
  raise exception 'Retry created duplicate report';
 end if;
 begin
  perform public.driver_report_submit_complete(report_id,version,gen_random_uuid(),'2026-10-27',newer,
   jsonb_set(payload,'{return,km}','90'));
  raise exception 'Invalid update unexpectedly succeeded';
 exception when sqlstate '22023' then null;
 end;
 if (select return_km from public.driver_daily_reports where id=report_id)<>130
  or not exists(select 1 from public.driver_report_drafts where driver_id=driver and fields=newer->'fields') then
  raise exception 'Invalid update changed submitted report or draft';
 end if;
 result:=public.driver_report_submit_complete(report_id,version,gen_random_uuid(),'2026-10-27',newer,
  jsonb_set(payload,'{stops}','[]'));
 if jsonb_array_length(result->'stops')<>0 then raise exception 'Stop deletion was not submitted'; end if;
 d:=public.driver_report_draft_save_checked('2026-10-28',null,0,'','{}','[]',null);
 result:=public.driver_report_command(null,0,gen_random_uuid(),'checkout',jsonb_build_object(
  'useDefault',false,'address','Garage','km',130,'departedAt','2026-10-28T09:00:00+09:00',
  'header',jsonb_build_object('serviceDate','2026-10-28','vehicleNumber','','driverName','','passengerCount',null)));
 report_id:=(result->>'id')::uuid; version:=(result->>'version')::bigint;
 newer:=public.driver_report_draft_save_checked('2026-10-28',report_id,version,'','{}','[]',d);
 d:=public.driver_report_draft_save_checked('2026-10-29',null,0,'','{}','[]',null);
 payload:=jsonb_set(jsonb_set(jsonb_set(payload,'{header,serviceDate}','"2026-10-29"'),
  '{departure}',jsonb_build_object('address','Hotel C','km',200,'departedAt','2026-10-29T09:00:00+09:00')),
  '{return}',jsonb_build_object('address','Hotel D','km',230,'returnedAt','2026-10-29T18:00:00+09:00'));
 payload:=jsonb_set(payload,'{stops}','[]');
 result:=public.driver_report_submit_complete(null,0,gen_random_uuid(),'2026-10-29',d,payload);
 if result->>'departureAddress'<>'Hotel C'
  or not exists(select 1 from public.driver_daily_reports where id=report_id and returned_at is null) then
  raise exception 'Historical open report prevented new day or disappeared';
 end if;
 payload:=jsonb_set(jsonb_set(jsonb_set(payload,'{header,serviceDate}','"2026-10-28"'),
  '{departure}',jsonb_build_object('address','Hotel B','km',130,'departedAt','2026-10-28T09:00:00+09:00')),
  '{return}',jsonb_build_object('address','Garage','km',150,'returnedAt','2026-10-28T18:00:00+09:00'));
 result:=public.driver_report_submit_complete(report_id,version,gen_random_uuid(),'2026-10-28',newer,payload);
 if result->>'departureAddress'<>'Hotel B' or result->>'returnAddress'<>'Garage' then
  raise exception 'Historical open report was not completed';
 end if;
 raise notice 'report_submit_checks_passed';
end;
$$;
rollback;
