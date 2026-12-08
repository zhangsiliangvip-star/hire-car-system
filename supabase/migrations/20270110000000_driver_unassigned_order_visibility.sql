begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create or replace function public.driver_historical_orders(target_date date)
returns table (
 order_id uuid, service_date date, departure_time text, pickup text,
 destination text, vehicle text, vehicle_number text, order_name text,
 trip_summary text, notes text
) language plpgsql stable security definer set search_path='' as $$
begin
 if target_date is null then
  raise exception 'Service date required' using errcode='22023';
 end if;
 return query
 select o.id,target_date,o.time,o.pickup,o.destination,
  public.service_vehicle_name(o,target_date),public.service_vehicle_plate(o,target_date),
  coalesce(o.customer,''),coalesce(o.finance_by_date->target_date::text->>'tripSummary',''),
  coalesce(o.notes,'')
 from public.driver_identity() di
 join public.drivers d on d.id=di.driver_id and d.region_id=di.region_id
 join public.orders o on o.region_id=di.region_id
 where target_date between o.date and o.end_date
  and (target_date<(now() at time zone 'Asia/Tokyo')::date or o.date>=date '2026-12-01')
  and not(target_date=any(o.off_dates))
  and o.status<>'キャンセル'
  and public.service_driver_name(o,target_date)=di.driver_name
  and d.name=di.driver_name
  and (select count(*) from public.drivers same_name
   where same_name.region_id=di.region_id and same_name.name=di.driver_name)=1
  and not exists(select 1 from public.driver_assignments a
   where a.order_id=o.id and a.service_date=target_date
    and (o.date<date '2026-12-01' or a.status<>'revoked'))
 order by o.time,o.id;
end;
$$;

create function public.driver_historical_orders_v2(target_date date)
returns table (
 order_id uuid, service_date date, departure_time text, pickup text,
 destination text, vehicle text, vehicle_number text, order_name text,
 trip_summary text, notes text, order_start_date date
) language sql stable security definer set search_path='' as $$
 select h.*,o.date from public.driver_historical_orders(target_date) h
 join public.orders o on o.id=h.order_id
 order by h.departure_time,h.order_id;
$$;
revoke all on function public.driver_historical_orders_v2(date) from public,anon;
grant execute on function public.driver_historical_orders_v2(date) to authenticated;

do $patch$
declare definition text; original text;
begin
 definition:=replace(pg_get_functiondef(
  'public.ensure_driver_historical_finance_links(text)'::regprocedure),chr(13),'');
 original:=$old$last_day:=least((first_day+interval '1 month'-interval '1 day')::date,
  (now() at time zone 'Asia/Tokyo')::date-1);$old$;
 if position(original in definition)=0 then raise exception 'Unexpected historical finance date range'; end if;
 execute replace(definition,original,
  $new$last_day:=(first_day+interval '1 month'-interval '1 day')::date;$new$);

 definition:=replace(pg_get_functiondef(
  'public.driver_historical_finance_data_v2(text)'::regprocedure),chr(13),'');
 original:=$old$'date',l.service_date,'orderName',h.order_name,$old$;
 if position(original in definition)=0 then raise exception 'Unexpected historical finance projection'; end if;
 execute replace(definition,original,
  $new$'date',l.service_date,'orderStartDate',o.date,'orderName',h.order_name,$new$);

 definition:=replace(pg_get_functiondef(
  'public.submit_driver_historical_finance(uuid,text,bigint,uuid,jsonb,numeric)'::regprocedure),chr(13),'');
 original:=$old$if target_category is null or target_category not in ('company','trip','overtime')$old$;
 if position(original in definition)=0 then raise exception 'Unexpected historical finance submission'; end if;
 execute replace(definition,original,
  $new$if target_category='overtime' and l.service_date>(now() at time zone 'Asia/Tokyo')::date then
  raise exception 'Future overtime unavailable' using errcode='22023'; end if;
 if target_category is null or target_category not in ('company','trip','overtime')$new$);

 definition:=replace(pg_get_functiondef(
  'public.review_driver_advance(uuid,text,bigint,text,text,uuid)'::regprocedure),chr(13),'');
 original:=$old$and l.service_date<(now() at time zone 'Asia/Tokyo')::date$old$;
 if position(original in definition)=0 then raise exception 'Unexpected historical review date guard'; end if;
 definition:=replace(definition,original,
  $new$and (l.service_date<(now() at time zone 'Asia/Tokyo')::date or eligible.date>=date '2026-12-01')$new$);
 original:=$old$where assignment.order_id=eligible.id and assignment.service_date=l.service_date)
      order by eligible.time,eligible.id
      limit 200$old$;
 if position(original in definition)=0 then raise exception 'Unexpected historical review assignment guard'; end if;
 definition:=replace(definition,original,
  $new$where assignment.order_id=eligible.id and assignment.service_date=l.service_date
         and (eligible.date<date '2026-12-01' or assignment.status<>'revoked'))$new$);
 execute definition;
end;
$patch$;

create or replace function public.driver_finance_claim_json(c public.driver_finance_claims)
returns jsonb language sql stable set search_path='' as $$
 select jsonb_build_object('claimId',c.claim_id,'assignmentId',coalesce(c.assignment_id,c.historical_link_id),
 'historical',c.historical_link_id is not null,
 'displayHistorical',c.historical_link_id is not null and coalesce((
  select o.date<date '2026-12-01' from public.driver_historical_finance_links l
  join public.orders o on o.id=l.order_id and o.region_id=l.region_id
  where l.id=c.historical_link_id and l.driver_id=c.driver_id and l.region_id=c.region_id),true),
 'category',c.category,'version',c.version,'status',c.status,'expenses',c.expenses,
 'overtimeHours',c.overtime_hours,'reviewNote',c.review_note,'submittedAt',c.submitted_at,
 'legacyUnverified',c.legacy_unverified);
$$;

commit;
