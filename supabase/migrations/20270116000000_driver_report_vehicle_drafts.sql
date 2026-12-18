begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

lock table public.driver_report_drafts in access exclusive mode;
lock table public.driver_daily_reports in access exclusive mode;

create table public.driver_report_vehicle_migration_backup (
 report_id uuid primary key,
 original_report jsonb not null,
 displayed_header jsonb not null,
 saved_at timestamptz not null default clock_timestamp()
);
alter table public.driver_report_vehicle_migration_backup enable row level security;
revoke all on public.driver_report_vehicle_migration_backup from public,anon,authenticated;
insert into public.driver_report_vehicle_migration_backup(report_id,original_report,displayed_header)
select r.id,to_jsonb(r),public.linked_report_header(r) from public.driver_daily_reports r;

alter table public.driver_daily_reports add column vehicle_id uuid;

with matches as (
 select r.id,r.driver_id,r.region_id,r.service_date,b.displayed_header,
  nullif(btrim(b.displayed_header->>'vehicleNumber'),'') as plate
 from public.driver_daily_reports r
 join public.driver_report_vehicle_migration_backup b on b.report_id=r.id
), candidates as (
 select m.id,m.displayed_header,
  case when m.plate is not null
   and (select count(*) from matches same_day
    where same_day.driver_id=m.driver_id and same_day.region_id=m.region_id
     and same_day.service_date=m.service_date and same_day.plate=m.plate)=1
   and (select count(*) from public.vehicles v where v.region_id=m.region_id and btrim(v.plate)=m.plate)=1
   then (select v.id from public.vehicles v where v.region_id=m.region_id and btrim(v.plate)=m.plate)
  end as vehicle_id
 from matches m
)
update public.driver_daily_reports r set
 header=(c.displayed_header-'assignmentId')||jsonb_build_object('assignmentId',null),
 vehicle_id=c.vehicle_id,version=r.version+1,updated_at=clock_timestamp()
from candidates c where c.id=r.id;

create unique index driver_report_vehicle_unique
 on public.driver_daily_reports(driver_id,service_date,vehicle_id) where vehicle_id is not null;

create function public.check_driver_report_vehicle() returns trigger
language plpgsql security definer set search_path='' as $$
declare target_plate text:=nullif(btrim(new.header->>'vehicleNumber'),''); vehicle public.vehicles%rowtype;
 count_matches integer; matched_id uuid;
begin
 if tg_op='UPDATE' and (new.driver_id,new.region_id,new.service_date,new.vehicle_id,target_plate)
  is not distinct from
  (old.driver_id,old.region_id,old.service_date,old.vehicle_id,nullif(btrim(old.header->>'vehicleNumber'),'')) then
  return new;
 end if;
 perform pg_advisory_xact_lock(hashtextextended('report-vehicle:'||new.driver_id::text,0));
 if tg_op='INSERT' and new.vehicle_id is null then
  raise exception 'Select an active vehicle' using errcode='PVS04';
 end if;
 if tg_op='UPDATE' and target_plate is distinct from nullif(btrim(old.header->>'vehicleNumber'),'')
  and new.vehicle_id is not distinct from old.vehicle_id then
  select count(*),min(v.id::text)::uuid into count_matches,matched_id
   from public.vehicles v where v.region_id=new.region_id and v.status='运营中'
    and target_plate is not null and btrim(v.plate)=target_plate;
  if count_matches<>1 then raise exception 'Select an active vehicle with a unique plate' using errcode='PVS04'; end if;
  new.vehicle_id:=matched_id;
 end if;
 if tg_op='INSERT' or new.vehicle_id is distinct from old.vehicle_id then
  select * into vehicle from public.vehicles v
   where v.id=new.vehicle_id and v.region_id=new.region_id and v.status='运营中' for share;
  if not found or nullif(btrim(vehicle.plate),'') is distinct from target_plate then
   raise exception 'Select an active vehicle in the driver region' using errcode='PVS04';
  end if;
 end if;
 if exists(select 1 from public.driver_daily_reports r
  where r.id<>new.id and r.driver_id=new.driver_id and r.region_id=new.region_id
   and r.service_date=new.service_date and (
    (new.vehicle_id is not null and r.vehicle_id=new.vehicle_id) or
    (target_plate is not null and nullif(btrim(r.header->>'vehicleNumber'),'')=target_plate))) then
  raise exception 'Report already exists for this driver, date and vehicle' using errcode='23505';
 end if;
 return new;
end;
$$;
create trigger check_driver_report_vehicle before insert or update on public.driver_daily_reports
 for each row execute function public.check_driver_report_vehicle();
revoke all on function public.check_driver_report_vehicle() from public,anon,authenticated;

create or replace function public.apply_driver_report_header(r public.driver_daily_reports,h jsonb,stamp timestamptz)
returns public.driver_daily_reports language plpgsql set search_path='' as $$
declare result public.driver_daily_reports;
begin
 if h->>'assignmentId' is not null then
  raise exception 'Report order linking is no longer supported; refresh the application' using errcode='PVS01';
 end if;
 result:=public.apply_driver_report_header_fields(r,h-'assignmentId'-'vehicleBaseline',stamp);
 result.header:=result.header||jsonb_build_object('assignmentId',null);
 return result;
end;
$$;
revoke all on function public.apply_driver_report_header(public.driver_daily_reports,jsonb,timestamptz)
 from public,anon,authenticated;

do $migration$
declare definition text; updated text;
begin
 definition:=pg_get_functiondef('public.driver_report_projection(public.driver_daily_reports)'::regprocedure);
 updated:=replace(definition,
  '''header'',public.linked_report_header(r),''orderOptions'',public.report_order_options(r)',
  '''header'',r.header,''vehicleId'',r.vehicle_id');
 if updated=definition then raise exception 'Unexpected report projection'; end if;
 execute updated;
 definition:=pg_get_functiondef('public.staff_operation_report_command(jsonb)'::regprocedure);
 updated:=replace(definition,'''orderOptions'',''departureAddress'',''departureKm'',''returnedAt''',
  '''orderOptions'',''vehicleId'',''departureAddress'',''departureKm'',''returnedAt''');
 if updated=definition then raise exception 'Unexpected staff report command'; end if;
 execute updated;
end;
$migration$;

create table public.driver_report_vehicle_drafts (
 id uuid primary key default gen_random_uuid(),
 driver_id uuid not null,
 region_id uuid not null,
 service_date date not null,
 report_id uuid,
 report_version bigint not null default 0 check(report_version>=0),
 assignment text not null default '' check(length(assignment)<=100),
 fields jsonb not null default '{}'::jsonb
  check(jsonb_typeof(fields)='object' and octet_length(fields::text)<=120000),
 stop_ids jsonb not null default '[]'::jsonb
  check(jsonb_typeof(stop_ids)='array' and jsonb_array_length(stop_ids)<=100),
 legacy_base jsonb check(legacy_base is null or jsonb_typeof(legacy_base)='object'),
 updated_at timestamptz not null default clock_timestamp(),
 updated_by uuid not null references auth.users(id),
 foreign key(driver_id,region_id) references public.drivers(id,region_id) on delete cascade,
 check((report_id is null and report_version=0) or report_id is not null)
);
alter table public.driver_report_vehicle_drafts enable row level security;
revoke all on public.driver_report_vehicle_drafts from public,anon,authenticated;
create index driver_report_vehicle_drafts_driver
 on public.driver_report_vehicle_drafts(driver_id,region_id,updated_at desc,id);

create function public.driver_report_vehicles()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare identity record;
begin
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'plate',v.plate)
  order by v.name,v.plate,v.id) from public.vehicles v
  where v.region_id=identity.region_id and v.status='运营中'),'[]'::jsonb);
end;
$$;

insert into public.driver_report_vehicle_drafts(
 driver_id,region_id,service_date,report_id,report_version,assignment,fields,stop_ids,legacy_base,updated_at,updated_by)
select d.driver_id,d.region_id,d.service_date,d.report_id,
 case when d.report_version=(b.original_report->>'version')::bigint then r.version else d.report_version end,
 d.assignment,d.fields,d.stop_ids,jsonb_build_object('serviceDate',d.service_date,'reportId',d.report_id,
  'version',d.report_version,'assignment',d.assignment,'fields',d.fields,'stopIds',d.stop_ids),
 d.updated_at,d.updated_by
from public.driver_report_drafts d
left join public.driver_report_vehicle_migration_backup b on b.report_id=d.report_id
left join public.driver_daily_reports r on r.id=d.report_id;

create function public.reject_legacy_driver_report_draft_write() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='DELETE' and not exists(select 1 from public.drivers
  where id=old.driver_id and region_id=old.region_id) then return old; end if;
 raise exception 'Report application is outdated; refresh before saving' using errcode='PVS03';
end;
$$;
create trigger reject_legacy_driver_report_draft_write
 before insert or update or delete on public.driver_report_drafts
 for each row execute function public.reject_legacy_driver_report_draft_write();
drop trigger driver_report_draft_cleanup_after_return on public.driver_daily_reports;
alter table public.driver_report_drafts drop constraint driver_report_drafts_report_id_fkey;
revoke all on function public.reject_legacy_driver_report_draft_write() from public,anon,authenticated;
revoke execute on function public.driver_report_draft_save(date,uuid,bigint,text,jsonb,jsonb),
 public.driver_report_draft_save_checked(date,uuid,bigint,text,jsonb,jsonb,jsonb),
 public.driver_report_draft_delete(date),
 public.driver_report_submit_complete(uuid,bigint,uuid,date,jsonb,jsonb),
 public.driver_report_command(uuid,bigint,uuid,text,jsonb)
 from public,anon,authenticated;

create function public.driver_report_vehicle_draft_json(d public.driver_report_vehicle_drafts)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('draftId',d.id,'serviceDate',d.service_date,'reportId',d.report_id,
  'version',d.report_version,'assignment',d.assignment,'fields',d.fields,'stopIds',d.stop_ids)||
  case when d.legacy_base is null then '{}'::jsonb else jsonb_build_object('legacyBase',d.legacy_base) end;
$$;

create function public.driver_report_vehicle_drafts()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare identity record;
begin
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(public.driver_report_vehicle_draft_json(d)
  order by d.updated_at desc,d.id)
  from public.driver_report_vehicle_drafts d
  where d.driver_id=identity.driver_id and d.region_id=identity.region_id),'[]'::jsonb);
end;
$$;

create function public.driver_report_vehicle_draft_save(
 target_draft uuid,target_service_date date,target_report uuid,target_version bigint,
 target_assignment text,target_fields jsonb,target_stop_ids jsonb,expected_draft jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare identity record; previous public.driver_report_vehicle_drafts%rowtype;
 report public.driver_daily_reports%rowtype; actual jsonb;
begin
 perform 1 from public.driver_auth_links
  where user_id=(select auth.uid()) and status='active' for update;
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtextextended('report-draft:'||identity.driver_id::text,0));
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 if target_draft is null or target_service_date is null or target_version is null or target_version<0
  or target_assignment is null or length(target_assignment)>100
  or jsonb_typeof(target_fields) is distinct from 'object'
  or jsonb_typeof(target_stop_ids) is distinct from 'array'
  or (expected_draft is not null and jsonb_typeof(expected_draft) is distinct from 'object')
  or (select count(*) from jsonb_object_keys(target_fields))>800 or octet_length(target_fields::text)>120000
  or jsonb_array_length(target_stop_ids)>100
  or exists(select 1 from jsonb_each(target_fields) f
   where length(f.key)>150 or jsonb_typeof(f.value) is distinct from 'string' or length(f.value#>>'{}')>400)
  or exists(select 1 from jsonb_array_elements_text(target_stop_ids) s(value)
   where s.value !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
  or (select count(*)<>count(distinct value) from jsonb_array_elements_text(target_stop_ids) s(value)) then
  raise exception 'Invalid report draft' using errcode='22023';
 end if;
 select * into previous from public.driver_report_vehicle_drafts
  where id=target_draft and driver_id=identity.driver_id and region_id=identity.region_id for update;
 if found then actual:=public.driver_report_vehicle_draft_json(previous); end if;
 if actual is distinct from expected_draft then
  raise exception 'Draft changed; refresh before saving' using errcode='40001';
 end if;
 if target_report is null then
  if target_version<>0 then raise exception 'Invalid report version' using errcode='22023'; end if;
 else
  select * into report from public.driver_daily_reports
   where id=target_report and driver_id=identity.driver_id and region_id=identity.region_id for update;
  if not found or report.version<>target_version or report.service_date<>target_service_date then
   raise exception 'Report changed or is unavailable' using errcode='40001';
  end if;
 end if;
 insert into public.driver_report_vehicle_drafts(id,driver_id,region_id,service_date,report_id,
  report_version,assignment,fields,stop_ids,updated_at,updated_by)
 values(target_draft,identity.driver_id,identity.region_id,target_service_date,target_report,
  target_version,target_assignment,target_fields,target_stop_ids,clock_timestamp(),(select auth.uid()))
 on conflict(id) do update set service_date=excluded.service_date,report_id=excluded.report_id,
  report_version=excluded.report_version,assignment=excluded.assignment,fields=excluded.fields,
  stop_ids=excluded.stop_ids,legacy_base=null,updated_at=excluded.updated_at,updated_by=excluded.updated_by
 where public.driver_report_vehicle_drafts.driver_id=identity.driver_id
  and public.driver_report_vehicle_drafts.region_id=identity.region_id
 returning * into previous;
 if not found then raise exception 'Draft unavailable' using errcode='42501'; end if;
 return public.driver_report_vehicle_draft_json(previous);
end;
$$;

create function public.driver_report_vehicle_draft_delete(target_draft uuid,expected_draft jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare identity record; previous public.driver_report_vehicle_drafts%rowtype;
begin
 perform 1 from public.driver_auth_links
  where user_id=(select auth.uid()) and status='active' for update;
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtextextended('report-draft:'||identity.driver_id::text,0));
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 select * into previous from public.driver_report_vehicle_drafts
  where id=target_draft and driver_id=identity.driver_id and region_id=identity.region_id for update;
 if not found or public.driver_report_vehicle_draft_json(previous) is distinct from expected_draft then
  raise exception 'Draft changed; refresh before deleting' using errcode='40001';
 end if;
 delete from public.driver_report_vehicle_drafts where id=target_draft;
end;
$$;

create function public.driver_report_vehicle_submit(
 target_report uuid,expected_version bigint,target_request uuid,target_draft uuid,
 target_vehicle uuid,confirm_no_orders boolean,expected_draft jsonb,payload jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 link public.driver_auth_links%rowtype;
 r public.driver_daily_reports%rowtype;
 previous public.driver_report_events%rowtype;
 draft public.driver_report_vehicle_drafts%rowtype;
 vehicle public.vehicles%rowtype;
 command jsonb; fingerprint jsonb; stop jsonb; target_date date;
 stop_ids uuid[]:='{}'; stop_id uuid; stamp timestamptz:=clock_timestamp();
begin
 select * into link from public.driver_auth_links
  where user_id=(select auth.uid()) and status='active' for update;
 if not found or not exists(select 1 from public.driver_identity()) then
  raise exception 'Active driver required' using errcode='42501';
 end if;
 if target_request is null or target_draft is null or confirm_no_orders is null
  or expected_version is null or expected_version<0 or expected_version>=9007199254740991
  or jsonb_typeof(expected_draft) is distinct from 'object'
  or jsonb_typeof(expected_draft->'serviceDate') is distinct from 'string'
  or expected_draft->>'serviceDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  or jsonb_typeof(payload) is distinct from 'object'
  or not(payload ?& array['header','departure','return','stops'])
  or exists(select 1 from jsonb_object_keys(payload) k where k<>all(array['header','departure','return','stops']))
  or jsonb_typeof(payload->'header') is distinct from 'object'
  or jsonb_typeof(payload->'departure') is distinct from 'object'
  or jsonb_typeof(payload->'return') is distinct from 'object'
  or jsonb_typeof(payload->'stops') is distinct from 'array'
  or jsonb_array_length(payload->'stops')>100 then
  raise exception 'Invalid complete report' using errcode='22023';
 end if;
 target_date:=(expected_draft->>'serviceDate')::date;
 command:=jsonb_build_object('action','submit_vehicle','reportId',target_report,'version',expected_version,
  'draftId',target_draft,'vehicleId',target_vehicle,'confirmNoOrders',confirm_no_orders,
  'draft',expected_draft,'payload',payload);
 fingerprint:=jsonb_build_object('fingerprint',encode(sha256(convert_to(command::text,'UTF8')),'hex'));
 select * into previous from public.driver_report_events
  where actor_user_id=(select auth.uid()) and request_id=target_request;
 if found then
  if previous.command<>fingerprint then raise exception 'Request key conflict' using errcode='40001'; end if;
  select * into r from public.driver_daily_reports
   where id=previous.report_id and driver_id=link.driver_id and region_id=link.region_id;
  if not found then raise exception 'Report not available' using errcode='P0002'; end if;
  return public.driver_report_projection(r);
 end if;
 perform pg_advisory_xact_lock(hashtextextended('report-draft:'||link.driver_id::text,0));
 if not exists(select 1 from public.driver_identity()) then
  raise exception 'Active driver required' using errcode='42501';
 end if;
 select * into draft from public.driver_report_vehicle_drafts
  where id=target_draft and driver_id=link.driver_id and region_id=link.region_id for update;
 if not found or public.driver_report_vehicle_draft_json(draft) is distinct from expected_draft
  or draft.report_id is distinct from target_report or draft.report_version<>expected_version then
  raise exception 'Draft changed; refresh before submitting' using errcode='40001';
 end if;
 if not confirm_no_orders
  and not exists(select 1 from public.driver_orders(target_date,null))
  and not exists(select 1 from public.driver_historical_orders_v2(target_date)) then
  raise exception 'Confirm submission without orders' using errcode='PVS05';
 end if;
 for stop in select value from jsonb_array_elements(payload->'stops') loop
  if jsonb_typeof(stop) is distinct from 'object'
   or not(stop ?& array['id','address','arrivedAt','arrivedKm','departedAt','departedKm'])
   or exists(select 1 from jsonb_object_keys(stop) k where k<>all(array[
    'id','address','arrivedAt','arrivedKm','departedAt','departedKm','plannedKm']))
   or jsonb_typeof(stop->'id') is distinct from 'string'
   or jsonb_typeof(stop->'address') is distinct from 'string'
   or length(btrim(stop->>'address')) not between 1 and 300
   or jsonb_typeof(stop->'arrivedAt') is distinct from 'string'
   or jsonb_typeof(stop->'departedAt') is distinct from 'string'
   or (stop->>'arrivedAt') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
   or (stop->>'departedAt') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
   or jsonb_typeof(stop->'arrivedKm') is distinct from 'number'
   or jsonb_typeof(stop->'departedKm') is distinct from 'number'
   or (stop ? 'plannedKm' and jsonb_typeof(stop->'plannedKm') not in ('number','null'))
   or (stop->>'arrivedKm')::numeric not between 0 and 9999999
   or (stop->>'departedKm')::numeric not between 0 and 9999999 then
   raise exception 'All stops must be complete' using errcode='22023';
  end if;
  stop_id:=(stop->>'id')::uuid;
  if stop_id=any(stop_ids) then raise exception 'Duplicate stop' using errcode='22023'; end if;
  stop_ids:=array_append(stop_ids,stop_id);
 end loop;
 for stop in select payload->'departure' union all select payload->'return' loop
  if jsonb_typeof(stop->'address') is distinct from 'string'
   or length(btrim(stop->>'address')) not between 1 and 300
   or jsonb_typeof(stop->'km') is distinct from 'number'
   or (stop->>'km')::numeric not between 0 and 9999999
   or (stop->>'km')::numeric<>round((stop->>'km')::numeric,1) then
   raise exception 'Invalid report location' using errcode='22023';
  end if;
 end loop;
 if not(payload->'departure' ?& array['address','km','departedAt'])
  or exists(select 1 from jsonb_object_keys(payload->'departure') k where k<>all(array['address','km','departedAt']))
  or jsonb_typeof(payload->'departure'->'departedAt') is distinct from 'string'
  or (payload->'departure'->>'departedAt') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
  or not(payload->'return' ?& array['address','km','returnedAt'])
  or exists(select 1 from jsonb_object_keys(payload->'return') k where k<>all(array['address','km','returnedAt']))
  or jsonb_typeof(payload->'return'->'returnedAt') is distinct from 'string'
  or (payload->'return'->>'returnedAt') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$' then
  raise exception 'Incomplete departure or return' using errcode='22023';
 end if;
 perform set_config('app.driver_report_force','false',true);
 if target_report is null then
  if expected_version<>0 or target_vehicle is null then raise exception 'Select a vehicle' using errcode='PVS04'; end if;
  select * into vehicle from public.vehicles where id=target_vehicle
   and region_id=link.region_id and status='运营中' for share;
  if not found or btrim(vehicle.plate) is distinct from btrim(payload->'header'->>'vehicleNumber') then
   raise exception 'Select an active vehicle in the driver region' using errcode='PVS04';
  end if;
  insert into public.driver_daily_reports(driver_id,region_id,service_date,vehicle_id,header,
   departed_at,departure_address,departure_km,returned_at,return_address,return_km,stops,created_by,updated_by)
  values(link.driver_id,link.region_id,target_date,target_vehicle,jsonb_build_object('vehicleNumber',vehicle.plate),
   (payload->'departure'->>'departedAt')::timestamptz,btrim(payload->'departure'->>'address'),
   (payload->'departure'->>'km')::numeric,(payload->'return'->>'returnedAt')::timestamptz,
   btrim(payload->'return'->>'address'),(payload->'return'->>'km')::numeric,payload->'stops',
   (select auth.uid()),(select auth.uid())) returning * into r;
 else
  select * into r from public.driver_daily_reports
   where id=target_report and driver_id=link.driver_id and region_id=link.region_id for update;
  if not found then raise exception 'Report not available' using errcode='P0002'; end if;
  if r.version<>expected_version then raise exception 'Report version changed' using errcode='40001'; end if;
  r.vehicle_id:=target_vehicle;
 end if;
 r:=public.apply_driver_report_header(r,payload->'header',stamp);
 if r.service_date<>target_date
  or ((payload->'departure'->>'departedAt')::timestamptz at time zone 'Asia/Tokyo')::date<>r.service_date then
  raise exception 'Report date changed' using errcode='22023';
 end if;
 r.departure_address:=btrim(payload->'departure'->>'address');
 r.departure_km:=(payload->'departure'->>'km')::numeric;
 r.departed_at:=(payload->'departure'->>'departedAt')::timestamptz;
 r.return_address:=btrim(payload->'return'->>'address');
 r.return_km:=(payload->'return'->>'km')::numeric;
 r.returned_at:=(payload->'return'->>'returnedAt')::timestamptz;
 r.stops:=payload->'stops';
 select coalesce(jsonb_agg(case when value->>'endedAt' is null then
  value||jsonb_build_object('endedAt',r.returned_at) else value end order by ordinality),'[]'::jsonb)
  into r.rests from jsonb_array_elements(r.rests) with ordinality;
 perform public.validate_driver_report(r);
 update public.driver_daily_reports set header=r.header,service_date=r.service_date,vehicle_id=r.vehicle_id,
  departed_at=r.departed_at,departure_address=r.departure_address,departure_km=r.departure_km,
  returned_at=r.returned_at,return_address=r.return_address,return_km=r.return_km,
  stops=r.stops,rests=r.rests,version=version+1,updated_at=stamp,updated_by=(select auth.uid())
  where id=r.id returning * into r;
 insert into public.driver_report_events(report_id,actor_user_id,request_id,command,before_data,after_data)
  values(r.id,(select auth.uid()),target_request,fingerprint,null,'{}'::jsonb);
 delete from public.driver_report_vehicle_drafts where id=target_draft;
 return public.driver_report_projection(r);
end;
$$;

revoke all on function public.driver_report_vehicle_draft_json(public.driver_report_vehicle_drafts),
 public.driver_report_vehicles(),
 public.driver_report_vehicle_drafts(),
 public.driver_report_vehicle_draft_save(uuid,date,uuid,bigint,text,jsonb,jsonb,jsonb),
 public.driver_report_vehicle_draft_delete(uuid,jsonb),
 public.driver_report_vehicle_submit(uuid,bigint,uuid,uuid,uuid,boolean,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.driver_report_vehicles(),public.driver_report_vehicle_drafts(),
 public.driver_report_vehicle_draft_save(uuid,date,uuid,bigint,text,jsonb,jsonb,jsonb),
 public.driver_report_vehicle_draft_delete(uuid,jsonb),
 public.driver_report_vehicle_submit(uuid,bigint,uuid,uuid,uuid,boolean,jsonb,jsonb) to authenticated;

commit;
