begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare definition text; old text; replacement text; first_pos integer; last_pos integer;
begin
 definition:=replace(pg_get_functiondef(
  'public.staff_switch_advance_item(uuid,date,uuid,bigint,text,uuid)'::regprocedure),chr(13),'');
 first_pos:=position('select * into dest from public.driver_finance_claims' in definition);
 last_pos:=position('select * into o from public.orders where id=target_order for update;' in definition);
 if first_pos=0 or last_pos<=first_pos
  or position('Target claim needs review first' in definition)=0
  or position('Too many expenses' in definition)=0 then
  raise exception 'Unexpected advance destination guard'; end if;
 old:=substring(definition from first_pos for last_pos-first_pos);
 replacement:=$new$ if exists(select 1 from public.driver_finance_claims existing
  cross join lateral jsonb_array_elements(existing.expenses) y,
  jsonb_array_elements(c.expenses) x
  where (existing.assignment_id=c.assignment_id or existing.historical_link_id=c.historical_link_id)
   and existing.category=target_category and existing.status='approved' and x->>'id'=y->>'id') then
  raise exception 'Duplicate expense IDs' using errcode='PT409'; end if;$new$;
 definition:=replace(definition,old,replacement||E'\n ');
 old:=$old$ if source_amount<original_amount then raise exception 'Booked advance changed' using errcode='PT409'; end if;
 if dest.claim_id is not null and dest_amount<(select coalesce(sum((e->>'amount')::numeric),0)
  from jsonb_array_elements(dest.expenses) e) then
  raise exception 'Target booked advance changed' using errcode='PT409'; end if;$old$;
 replacement:=$new$ if source_amount<(select coalesce(sum((e->>'amount')::numeric),0)
  from public.driver_finance_claims x
  left join public.driver_assignments da on da.id=x.assignment_id
  left join public.driver_historical_finance_links hl on hl.id=x.historical_link_id
  cross join lateral jsonb_array_elements(x.expenses) e
  where coalesce(da.order_id,hl.order_id)=target_order
   and coalesce(da.service_date,hl.service_date)=target_date
   and x.region_id=c.region_id and x.status='approved' and x.category=c.category) then
  raise exception 'Booked advance changed' using errcode='PT409'; end if;
 if dest_amount<(select coalesce(sum((e->>'amount')::numeric),0)
  from public.driver_finance_claims x
  left join public.driver_assignments da on da.id=x.assignment_id
  left join public.driver_historical_finance_links hl on hl.id=x.historical_link_id
  cross join lateral jsonb_array_elements(x.expenses) e
  where coalesce(da.order_id,hl.order_id)=target_order
   and coalesce(da.service_date,hl.service_date)=target_date
   and x.region_id=c.region_id and x.status='approved' and x.category=target_category) then
  raise exception 'Target booked advance changed' using errcode='PT409'; end if;$new$;
 if position(old in definition)=0 then raise exception 'Unexpected advance booking guard'; end if;
 definition:=replace(definition,old,replacement);
 execute definition;

 definition:=replace(pg_get_functiondef(
  'public.staff_delete_advance_item(uuid,date,uuid,bigint,uuid)'::regprocedure),chr(13),'');
 old:=$old$ if booked<total+amount then raise exception 'Booked advance changed' using errcode='PT409'; end if;$old$;
 replacement:=$new$ if booked<(select coalesce(sum((e->>'amount')::numeric),0)
  from public.driver_finance_claims x
  left join public.driver_assignments da on da.id=x.assignment_id
  left join public.driver_historical_finance_links hl on hl.id=x.historical_link_id
  cross join lateral jsonb_array_elements(x.expenses) e
  where coalesce(da.order_id,hl.order_id)=target_order
   and coalesce(da.service_date,hl.service_date)=target_date
   and x.region_id=c.region_id and x.status='approved' and x.category=c.category) then
  raise exception 'Booked advance changed' using errcode='PT409'; end if;$new$;
 if position(old in definition)=0 then raise exception 'Unexpected advance deletion guard'; end if;
 execute replace(definition,old,replacement);
end;
$patch$;
commit;
