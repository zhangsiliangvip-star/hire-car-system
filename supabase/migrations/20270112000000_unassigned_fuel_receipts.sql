begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare definition text; original text; replacement text;
begin
 definition:=replace(pg_get_functiondef(
  'public.staff_order_driver_receipts(uuid,date)'::regprocedure),chr(13),'');
 original:=$old$  where a.order_id=target_order and a.service_date=target_date and f.service_date=target_date and f.status='approved'
 ) x;$old$;
 if position(original in definition)=0 then raise exception 'Unexpected order fuel receipts'; end if;
 replacement:=$new$  where a.order_id=target_order and a.service_date=target_date and f.service_date=target_date and f.status='approved'
  union all
  select 'fuel',p.path,jsonb_build_object('bucket','driver-fuel-receipts','path',p.path,'category','fuel','detail','燃油费')
  from public.driver_daily_fuel f
  join public.driver_historical_finance_links l on l.id=f.historical_link_id
   and l.region_id=f.region_id and l.driver_id=f.driver_id
  cross join lateral jsonb_array_elements_text(f.receipts) p(path)
  where l.order_id=target_order and l.service_date=target_date and f.service_date=target_date and f.status='approved'
 ) x;$new$;
 execute replace(definition,original,replacement);

 definition:=replace(pg_get_functiondef(
  'public.can_read_approved_order_receipt(text,text)'::regprocedure),chr(13),'');
 original:=$old$   where target_bucket='driver-fuel-receipts' and f.status='approved' and f.receipts ? target_path
  ) allowed$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel receipt permission'; end if;
 replacement:=$new$   where target_bucket='driver-fuel-receipts' and f.status='approved' and f.receipts ? target_path
   union all
   select l.region_id from public.driver_daily_fuel f
   join public.driver_historical_finance_links l on l.id=f.historical_link_id
    and l.region_id=f.region_id and l.driver_id=f.driver_id and l.service_date=f.service_date
   join public.orders o on o.id=l.order_id and o.region_id=l.region_id
   where target_bucket='driver-fuel-receipts' and f.status='approved' and f.receipts ? target_path
  ) allowed$new$;
 execute replace(definition,original,replacement);

 definition:=replace(pg_get_functiondef(
  'public.admin_driver_daily_fuel(text)'::regprocedure),chr(13),'');
 original:=$old$join public.driver_assignments a on a.id=f.assignment_id join public.orders o on o.id=a.order_id$old$;
 if position(original in definition)=0 then raise exception 'Unexpected administrator fuel list'; end if;
 replacement:=$new$left join public.driver_assignments a on a.id=f.assignment_id
 left join public.driver_historical_finance_links l on l.id=f.historical_link_id
  and l.driver_id=f.driver_id and l.region_id=f.region_id and l.service_date=f.service_date
 join public.orders o on o.id=coalesce(a.order_id,l.order_id)$new$;
 execute replace(definition,original,replacement);

 definition:=replace(pg_get_functiondef(
  'public.delete_orders_with_related_data(uuid[])'::regprocedure),chr(13),'');
 original:=$old$where fuel.assignment_id = any(assignment_ids)$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel receipt deletion'; end if;
 definition:=replace(definition,original,
  $new$where fuel.assignment_id = any(assignment_ids) or fuel.historical_link_id = any(historical_link_ids)$new$);
 original:=$old$select f.id from public.driver_daily_fuel f where f.assignment_id = any(assignment_ids)$old$;
 if position(original in definition)>0 then
  definition:=replace(definition,original,
   $new$select f.id from public.driver_daily_fuel f
            where f.assignment_id = any(assignment_ids) or f.historical_link_id = any(historical_link_ids)$new$);
 elsif position('public.business_recovery_snapshots' in definition)>0
    or position('delete from public.driver_daily_fuel_events' in definition)=0
    or (length(definition)-length(replace(definition,'public.driver_daily_fuel_events','')))
      <> length('public.driver_daily_fuel_events') then
  raise exception 'Unexpected fuel event snapshot';
 end if;
 original:=$old$select id from public.driver_daily_fuel where assignment_id = any(assignment_ids)$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel event deletion'; end if;
 definition:=replace(definition,original,
  $new$select id from public.driver_daily_fuel
        where assignment_id = any(assignment_ids) or historical_link_id = any(historical_link_ids)$new$);
 original:=$old$delete from public.driver_daily_fuel where assignment_id = any(assignment_ids);$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel deletion'; end if;
 definition:=replace(definition,original,
  $new$delete from public.driver_daily_fuel where assignment_id = any(assignment_ids)
   or historical_link_id = any(historical_link_ids);$new$);
 execute definition;
end;
$patch$;

commit;
