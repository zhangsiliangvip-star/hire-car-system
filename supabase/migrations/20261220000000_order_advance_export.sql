begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.staff_order_advance_export(target_order uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare o public.orders; result jsonb;
begin
 if not public.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
 select * into o from public.orders where id=target_order and
  (public.is_admin() or region_id=(select p.region_id from public.profiles p where p.id=auth.uid()));
 if not found then raise exception 'Staff order access required' using errcode='42501'; end if;
 select jsonb_build_object('orderName',o.customer,'startDate',o.date,'endDate',o.end_date,
  'pickup',o.pickup,'destination',o.destination,
  'pendingCount',count(distinct x.claim_id) filter(where x.status='pending'),
  'items',coalesce(jsonb_agg(x.item order by x.service_date,x.driver_name,x.category,x.ordinality)
   filter(where x.status='approved' and x.item is not null),'[]'::jsonb)) into result
 from (
  select c.claim_id,c.status,coalesce(a.service_date,l.service_date) service_date,d.name driver_name,c.category,e.ordinality,
   case when e.value is null then null else jsonb_build_object(
    'date',coalesce(a.service_date,l.service_date),'driver',d.name,
    'vehicle',coalesce(nullif(o.finance_by_date->coalesce(a.service_date,l.service_date)::text->>'vehicle',''),o.vehicle),
    'vehiclePlate',case when coalesce(o.finance_by_date->coalesce(a.service_date,l.service_date)::text->>'vehicle','')<>''
     then coalesce(o.finance_by_date->coalesce(a.service_date,l.service_date)::text->>'vehiclePlate','') else o.vehicle_plate end,
    'category',c.category,'detail',e.value->>'detail','amount',(e.value->>'amount')::numeric,
    'legacyAutoApproved',c.reviewed_by is null) end item
  from public.driver_finance_claims c
  left join public.driver_assignments a on a.id=c.assignment_id and a.driver_id=c.driver_id and a.region_id=c.region_id
  left join public.driver_historical_finance_links l on l.id=c.historical_link_id and l.driver_id=c.driver_id and l.region_id=c.region_id
  join public.drivers d on d.id=c.driver_id and d.region_id=c.region_id
  left join lateral jsonb_array_elements(c.expenses) with ordinality e(value,ordinality) on true
  where coalesce(a.order_id,l.order_id)=target_order and c.region_id=o.region_id
   and c.category in ('company','trip') and c.status in ('pending','approved')
 ) x;
 return result;
end;
$$;
revoke all on function public.staff_order_advance_export(uuid) from public,anon;
grant execute on function public.staff_order_advance_export(uuid) to authenticated;

commit;
