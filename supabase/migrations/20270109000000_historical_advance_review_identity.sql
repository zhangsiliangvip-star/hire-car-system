begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare definition text; original text; replacement text;
begin
 definition:=replace(pg_get_functiondef(
  'public.review_driver_advance(uuid,text,bigint,text,text,uuid)'::regprocedure),chr(13),'');
 original:=$old$not exists(select 1 from public.driver_historical_orders(l.service_date) h
     where h.order_id=l.order_id and h.service_date=l.service_date)$old$;
 replacement:=$new$not exists(
     select 1 from (
      select eligible.id
      from public.orders eligible
      join public.drivers d on d.id=l.driver_id and d.region_id=l.region_id
      where eligible.region_id=l.region_id and l.driver_id=c.driver_id and l.region_id=c.region_id
       and l.service_date<(now() at time zone 'Asia/Tokyo')::date
       and l.service_date between eligible.date and eligible.end_date
       and not(l.service_date=any(eligible.off_dates))
       and eligible.status<>'キャンセル'
       and public.service_driver_name(eligible,l.service_date)=d.name
       and (select count(*) from public.drivers same_name
        where same_name.region_id=l.region_id and same_name.name=d.name)=1
       and not exists(select 1 from public.driver_assignments assignment
        where assignment.order_id=eligible.id and assignment.service_date=l.service_date)
      order by eligible.time,eligible.id
      limit 200
     ) eligible_orders where eligible_orders.id=l.order_id
    )$new$;
 if position(original in definition)=0
  or position(original in substring(definition from position(original in definition)+length(original)))>0 then
  raise exception 'Unexpected historical advance review guard';
 end if;
 execute replace(definition,original,replacement);
end;
$patch$;

commit;
