begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

alter table public.driver_daily_fuel alter column assignment_id drop not null;
alter table public.driver_daily_fuel add column historical_link_id uuid;
alter table public.driver_daily_fuel add constraint driver_daily_fuel_subject_check
 check ((assignment_id is not null) <> (historical_link_id is not null));
alter table public.driver_daily_fuel add constraint driver_daily_fuel_historical_link_fkey
 foreign key(historical_link_id,driver_id,region_id)
 references public.driver_historical_finance_links(id,driver_id,region_id) on delete restrict;

create or replace function public.driver_daily_fuel_json(f public.driver_daily_fuel)
returns jsonb language sql stable set search_path='' as $$
 select jsonb_build_object('id',f.id,'date',f.service_date,
 'assignmentId',coalesce(f.assignment_id,f.historical_link_id),'version',f.version,'status',f.status,
 'amount',f.amount,'receipts',f.receipts,'reviewNote',f.review_note,'legacyUnverified',f.legacy_unverified,
 'firstSubmittedAt',coalesce(f.first_submitted_at,
  (select min(e.occurred_at) from public.driver_daily_fuel_events e where e.fuel_id=f.id)));
$$;

do $patch$
declare definition text; original text; replacement text; prefix text;
begin
 definition:=replace(pg_get_functiondef(
  'public.has_driver_fuel_day(uuid,uuid,date)'::regprocedure),chr(13),'');
 original:=$old$select target_date<=(now() at time zone 'Asia/Tokyo')::date and exists($old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel day guard'; end if;
 definition:=replace(definition,original,
  $new$select target_date<=(now() at time zone 'Asia/Tokyo')::date and (exists($new$);
 original:=$old$not(a.service_date=any(o.off_dates)));$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel day eligibility'; end if;
 replacement:=$new$not(a.service_date=any(o.off_dates))) or exists(
  select 1 from public.driver_identity() identity
  cross join lateral public.driver_historical_orders(target_date) h
  join public.orders o on o.id=h.order_id and o.region_id=identity.region_id
  where identity.driver_id=target_driver and identity.region_id=target_region
   and o.date>=date '2026-12-01'));$new$;
 execute replace(definition,original,replacement);

 definition:=replace(pg_get_functiondef(
  'public.submit_driver_fuel_item(date,uuid,uuid,bigint,uuid,bigint,jsonb)'::regprocedure),chr(13),'');
 original:=$old$identity record; a public.driver_assignments; o public.orders; f public.driver_daily_fuel;$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel declaration'; end if;
 definition:=replace(definition,original,
  $new$identity record; a public.driver_assignments; l public.driver_historical_finance_links;
 history boolean:=false; o public.orders; f public.driver_daily_fuel;$new$);
 original:=$old$select * into a from public.driver_assignments where id=target_assignment
  and driver_id=identity.driver_id and region_id=identity.region_id for share;$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel subject selection'; end if;
 replacement:=$new$select * into a from public.driver_assignments where id=target_assignment
  and driver_id=identity.driver_id and region_id=identity.region_id for share;
 if a.id is null and not exists(select 1 from public.driver_assignments where id=target_assignment) then
  select ord.* into o from public.orders ord
   join public.driver_historical_finance_links x on x.order_id=ord.id
   where x.id=target_assignment and x.driver_id=identity.driver_id and x.region_id=identity.region_id
   for update of ord;
  select * into l from public.driver_historical_finance_links where id=target_assignment
   and driver_id=identity.driver_id and region_id=identity.region_id for share;
  if l.id is not null and o.date>=date '2026-12-01'
   and exists(select 1 from public.driver_historical_orders(target_date) h
    where h.order_id=l.order_id and h.service_date=l.service_date) then
   history:=true;
   a.id:=l.id; a.order_id:=l.order_id; a.driver_id:=l.driver_id; a.region_id:=l.region_id;
   a.service_date:=l.service_date; a.status:='assigned';
  end if;
 end if;$new$;
 definition:=replace(definition,original,replacement);
 original:=$old$f.assignment_id<>target_assignment$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel edit subject'; end if;
 definition:=replace(definition,original,$new$coalesce(f.assignment_id,f.historical_link_id)<>target_assignment$new$);

 foreach prefix in array array['old','pending','existing'] loop
  original:='join public.driver_assignments '||prefix||'_a on '||prefix||'_a.id='||prefix||
   case when prefix='existing' then '.assignment_id' else '_f.assignment_id' end;
  if position(original in definition)=0 then raise exception 'Unexpected fuel account join: %',prefix; end if;
  replacement:='left '||original||E'\n   left join public.driver_historical_finance_links '||prefix||'_l on '||
   prefix||'_l.id='||prefix||case when prefix='existing' then '.historical_link_id' else '_f.historical_link_id' end;
  definition:=replace(definition,original,replacement);
  original:=prefix||'_a.order_id=o.id';
  if position(original in definition)=0 then raise exception 'Unexpected fuel account order: %',prefix; end if;
  definition:=replace(definition,original,'coalesce('||prefix||'_a.order_id,'||prefix||'_l.order_id)=o.id');
 end loop;

 original:=$old$service_date,assignment_id,baseline,status,amount,receipts,$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel insert columns'; end if;
 definition:=replace(definition,original,
  $new$service_date,assignment_id,historical_link_id,baseline,status,amount,receipts,$new$);
 original:=$old$target_date,target_assignment,jsonb_build_object('fuelCost',day_finance->'fuelCost'),$old$;
 if position(original in definition)=0 then raise exception 'Unexpected fuel insert values'; end if;
 definition:=replace(definition,original,
  $new$target_date,case when history then null else target_assignment end,
   case when history then target_assignment else null end,jsonb_build_object('fuelCost',day_finance->'fuelCost'),$new$);
 execute definition;

 definition:=replace(pg_get_functiondef('public.sync_driver_order(uuid)'::regprocedure),chr(13),'');
 original:=$old$if target is not null and day>=today then$old$;
 if position(original in definition)=0 then raise exception 'Unexpected driver synchronization guard'; end if;
 replacement:=$new$if target is not null and day>=today and not exists(
     select 1 from public.driver_historical_finance_links existing_link
     where existing_link.order_id=item.id and existing_link.service_date=day
      and existing_link.driver_id=target and existing_link.region_id=item.region_id
      and (exists(select 1 from public.driver_finance_claims claim where claim.historical_link_id=existing_link.id)
       or exists(select 1 from public.driver_daily_fuel fuel where fuel.historical_link_id=existing_link.id))
    ) then$new$;
 execute replace(definition,original,replacement);
end;
$patch$;

commit;
