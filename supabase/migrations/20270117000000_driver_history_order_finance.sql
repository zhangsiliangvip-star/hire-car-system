begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.order_range_has_related_data(target_order uuid, start_date date, end_date date)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare target_region uuid; previous_start date; previous_end date;
begin
 if not public.is_staff() or start_date is null or end_date is null or end_date<start_date then
  raise exception 'Invalid order range' using errcode='42501';
 end if;
 select o.region_id,o.date,o.end_date into target_region,previous_start,previous_end
  from public.orders o where o.id=target_order;
 if not found or (not public.is_admin() and target_region is distinct from
   (select p.region_id from public.profiles p where p.id=auth.uid())) then
  raise exception 'Order unavailable' using errcode='42501';
 end if;
 return exists(
  select 1 from public.driver_assignments a
  where a.order_id=target_order and a.service_date between previous_start and previous_end
   and (a.service_date<start_date or a.service_date>end_date)
   and (a.status<>'revoked'
    or exists(select 1 from public.driver_assignment_events e where e.assignment_id=a.id and e.event_type<>'revoked')
    or exists(select 1 from public.driver_finance_claims c where c.assignment_id=a.id)
    or exists(select 1 from public.driver_daily_fuel f where f.assignment_id=a.id))
 ) or exists(
  select 1 from public.driver_historical_finance_links l
  where l.order_id=target_order and l.service_date between previous_start and previous_end
   and (l.service_date<start_date or l.service_date>end_date)
   and (exists(select 1 from public.driver_finance_claims c where c.historical_link_id=l.id)
    or exists(select 1 from public.driver_daily_fuel f where f.historical_link_id=l.id))
 ) or exists(
  select 1 from public.admin_order_advance_items i where i.order_id=target_order
   and i.service_date between previous_start and previous_end
   and (i.service_date<start_date or i.service_date>end_date)
 ) or exists(
  select 1 from public.order_advance_manual_amounts i where i.order_id=target_order
   and i.service_date between previous_start::text and previous_end::text
   and (i.service_date<start_date::text or i.service_date>end_date::text)
 ) or exists(
  select 1 from public.order_fuel_manual_amounts i where i.order_id=target_order
   and i.service_date between previous_start::text and previous_end::text
   and (i.service_date<start_date::text or i.service_date>end_date::text)
 );
end;
$$;
revoke all on function public.order_range_has_related_data(uuid,date,date) from public,anon;
grant execute on function public.order_range_has_related_data(uuid,date,date) to authenticated;

do $migration$
declare definition text; original text;
begin
 definition:=replace(pg_get_functiondef('public.save_orders_if_unchanged(jsonb)'::regprocedure),chr(13),'');
 original:='CREATE OR REPLACE FUNCTION public.save_orders_if_unchanged(';
 if position(original in definition)=0 then raise exception 'Unexpected order save function'; end if;
 definition:=replace(definition,original,'CREATE FUNCTION public.save_orders_if_unchanged_v2(');
 original:=$old$raise exception 'Order changed since editing' using errcode = 'PT409';
      end if;$old$;
 if position(original in definition)=0 then raise exception 'Unexpected order version guard'; end if;
 definition:=replace(definition,original,original||$new$
      if (incoming.date>existing.date or incoming.end_date<existing.end_date)
       and public.order_range_has_related_data(existing.id,incoming.date,incoming.end_date) then
        raise exception 'ORDER_RANGE_HAS_RECORDS' using errcode = 'PT409';
      end if;$new$);
 execute definition;

 definition:=replace(pg_get_functiondef('public.driver_finance_data_v2(text)'::regprocedure),chr(13),'');
 original:='CREATE OR REPLACE FUNCTION public.driver_finance_data_v2(';
 if position(original in definition)=0 then raise exception 'Unexpected finance function'; end if;
 definition:=replace(definition,original,'CREATE FUNCTION public.driver_finance_data_v3(');
 original:='''assignmentId'',a.id,''date'',a.service_date,';
 if position(original in definition)=0 then raise exception 'Unexpected finance trip projection'; end if;
 definition:=replace(definition,original,'''assignmentId'',a.id,''orderId'',a.order_id,''date'',a.service_date,');
 original:='jsonb_build_object(''date'',a.service_date,';
 if position(original in definition)=0 then raise exception 'Unexpected wage projection'; end if;
 definition:=replace(definition,original,
  'jsonb_build_object(''orderId'',o.id,''orderName'',o.customer,''date'',a.service_date,');
 execute definition;

 definition:=replace(pg_get_functiondef('public.driver_historical_finance_data_v2(text)'::regprocedure),chr(13),'');
 original:='CREATE OR REPLACE FUNCTION public.driver_historical_finance_data_v2(';
 if position(original in definition)=0 then raise exception 'Unexpected historical finance function'; end if;
 definition:=replace(definition,original,'CREATE FUNCTION public.driver_historical_finance_data_v3(');
 original:='''assignmentId'',l.id,''historical'',true,';
 if position(original in definition)=0 then raise exception 'Unexpected historical trip projection'; end if;
 definition:=replace(definition,original,'''assignmentId'',l.id,''orderId'',l.order_id,''historical'',true,');
 execute definition;
end;
$migration$;

revoke all on function public.driver_finance_data_v3(text),
 public.driver_historical_finance_data_v3(text),public.save_orders_if_unchanged_v2(jsonb) from public,anon;
grant execute on function public.driver_finance_data_v3(text),
 public.driver_historical_finance_data_v3(text),public.save_orders_if_unchanged_v2(jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
