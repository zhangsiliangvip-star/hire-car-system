begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $migration$
declare definition text; updated text;
begin
 definition:=pg_get_functiondef('public.driver_report_draft_save(date,uuid,bigint,text,jsonb,jsonb)'::regprocedure);
 updated:=replace(definition,
  'and service_date=target_service_date and returned_at is null for update;',
  'and service_date=target_service_date for update;');
 if updated=definition then raise exception 'Unexpected report draft save definition'; end if;
 definition:=updated;
 updated:=replace(definition,
  'select * into identity from public.driver_identity();',
  'perform 1 from public.driver_auth_links where user_id=(select auth.uid()) and status=''active'' for update;
 select * into identity from public.driver_identity();');
 if updated=definition then raise exception 'Unexpected report draft identity'; end if;
 definition:=updated;
 updated:=replace(definition,
  'where driver_id=identity.driver_id and region_id=identity.region_id and returned_at is null) then',
  'where driver_id=identity.driver_id and region_id=identity.region_id
    and service_date=target_service_date) then');
 if updated=definition then raise exception 'Unexpected report draft conflict check'; end if;
 execute updated;
end;
$migration$;

create function public.driver_report_draft_save_checked(
 target_service_date date, target_report uuid, target_version bigint, target_assignment text,
 target_fields jsonb, target_stop_ids jsonb, expected_draft jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare identity record; previous public.driver_report_drafts%rowtype; actual jsonb;
begin
 perform 1 from public.driver_auth_links where user_id=(select auth.uid()) and status='active' for update;
 select * into identity from public.driver_identity();
 if not found then raise exception 'Active driver required' using errcode='42501'; end if;
 select * into previous from public.driver_report_drafts
  where driver_id=identity.driver_id and region_id=identity.region_id and service_date=target_service_date for update;
 if found then
  actual:=jsonb_build_object('serviceDate',previous.service_date,'reportId',previous.report_id,
   'version',previous.report_version,'assignment',previous.assignment,'fields',previous.fields,'stopIds',previous.stop_ids);
 end if;
 if actual is distinct from expected_draft then
  raise exception 'Draft changed; refresh before saving' using errcode='40001';
 end if;
 return public.driver_report_draft_save(target_service_date,target_report,target_version,
  target_assignment,target_fields,target_stop_ids);
end;
$$;
revoke all on function public.driver_report_draft_save_checked(date,uuid,bigint,text,jsonb,jsonb,jsonb) from public,anon;
grant execute on function public.driver_report_draft_save_checked(date,uuid,bigint,text,jsonb,jsonb,jsonb) to authenticated;

create function public.driver_report_submit_complete(
 target_report uuid, expected_version bigint, target_request uuid, target_draft_date date,
 expected_draft jsonb, payload jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 link public.driver_auth_links%rowtype;
 r public.driver_daily_reports%rowtype;
 previous public.driver_report_events%rowtype;
 draft public.driver_report_drafts%rowtype;
 command jsonb; fingerprint jsonb; stop jsonb;
 stop_ids uuid[]:='{}'; stop_id uuid; stamp timestamptz:=clock_timestamp();
begin
 select * into link from public.driver_auth_links
  where user_id=(select auth.uid()) and status='active' for update;
 if not found or not exists(select 1 from public.driver_identity()) then
  raise exception 'Active driver required' using errcode='42501';
 end if;
 if target_request is null or target_draft_date is null or expected_version is null
  or expected_version<0 or expected_version>=9007199254740991
  or jsonb_typeof(expected_draft) is distinct from 'object'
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
 command:=jsonb_build_object('action','submit_complete','reportId',target_report,'version',expected_version,
  'draftDate',target_draft_date,'draft',expected_draft,'payload',payload);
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
 select * into draft from public.driver_report_drafts
  where driver_id=link.driver_id and region_id=link.region_id and service_date=target_draft_date for update;
 if not found or jsonb_build_object('serviceDate',draft.service_date,'reportId',draft.report_id,
  'version',draft.report_version,'assignment',draft.assignment,'fields',draft.fields,'stopIds',draft.stop_ids)
  is distinct from expected_draft or draft.report_id is distinct from target_report
  or draft.report_version<>expected_version then
  raise exception 'Draft changed; refresh before submitting' using errcode='40001';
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
  if expected_version<>0 then raise exception 'Invalid report version' using errcode='22023'; end if;
  if exists(select 1 from public.driver_daily_reports
   where driver_id=link.driver_id and region_id=link.region_id and service_date=target_draft_date) then
   raise exception 'Report already exists for this date' using errcode='40001';
  end if;
  insert into public.driver_daily_reports(driver_id,region_id,service_date,departed_at,departure_address,
   departure_km,returned_at,return_address,return_km,stops,created_by,updated_by)
  values(link.driver_id,link.region_id,target_draft_date,(payload->'departure'->>'departedAt')::timestamptz,
   btrim(payload->'departure'->>'address'),(payload->'departure'->>'km')::numeric,
   (payload->'return'->>'returnedAt')::timestamptz,btrim(payload->'return'->>'address'),
   (payload->'return'->>'km')::numeric,payload->'stops',(select auth.uid()),(select auth.uid()))
  returning * into r;
  r:=public.apply_driver_report_header(r,payload->'header',stamp);
 else
  select * into r from public.driver_daily_reports
   where id=target_report and driver_id=link.driver_id and region_id=link.region_id for update;
  if not found then raise exception 'Report not available' using errcode='P0002'; end if;
  if r.version<>expected_version then raise exception 'Report version changed' using errcode='40001'; end if;
  r:=public.apply_driver_report_header(r,payload->'header',stamp);
 end if;
 if r.service_date<>target_draft_date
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
 update public.driver_daily_reports set header=r.header,service_date=r.service_date,
  departed_at=r.departed_at,departure_address=r.departure_address,departure_km=r.departure_km,
  returned_at=r.returned_at,return_address=r.return_address,return_km=r.return_km,
  stops=r.stops,rests=r.rests,version=version+1,updated_at=stamp,updated_by=(select auth.uid())
  where id=r.id returning * into r;
 insert into public.driver_report_events(report_id,actor_user_id,request_id,command,before_data,after_data)
  values(r.id,(select auth.uid()),target_request,fingerprint,null,'{}'::jsonb);
 perform public.driver_report_draft_delete(target_draft_date);
 return public.driver_report_projection(r);
end;
$$;
revoke all on function public.driver_report_submit_complete(uuid,bigint,uuid,date,jsonb,jsonb) from public,anon;
grant execute on function public.driver_report_submit_complete(uuid,bigint,uuid,date,jsonb,jsonb) to authenticated;

commit;
