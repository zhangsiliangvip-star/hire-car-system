begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.admin_order_advance_history_snapshot(value jsonb,deleted boolean) returns jsonb
language sql immutable set search_path='' as $$
 select case when value is null then null else jsonb_build_object(
  'version',(value->>'version')::bigint+case when deleted then 1 else 0 end,
  'status',case when deleted then 'rejected' else 'approved' end,
  'category',value->'category','note',case when deleted then '后台削除立替明细' else '后台录入或修改立替明细' end,
  'items',case when deleted then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
   'id',value->'id','detail',value->'detail','amount',value->'amount',
   'receiptCount',jsonb_array_length(value->'receipts'))) end)
 end;
$$;
revoke all on function public.admin_order_advance_history_snapshot(jsonb,boolean) from public,anon,authenticated;

create or replace function public.admin_advance_history(target_month text,target_region uuid,page_number integer) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not public.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
 if target_month is null or target_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
  or page_number is null or page_number<1 or page_number>100000 then
  raise exception 'Invalid history filter' using errcode='22023'; end if;
 with claim_entries as (
  select e.id,e.occurred_at,jsonb_build_object(
   'id',e.id,'occurredAt',e.occurred_at,
   'actor',coalesce(e.actor_label,nullif(p.full_name,''),nullif(actor_driver.name,''),nullif(p.email,''),
    case when e.actor_id is null then '系统/数据库操作' else '未知账号' end),
   'actorHistorical',e.actor_label is null,'orderId',o.id,'orderName',o.customer,
   'date',coalesce(a.service_date,l.service_date),'driver',d.name,
   'beforeKnown',e.before_captured or coalesce(prev.prior_count=1 and cur.current_count=1,false),
   'before',public.advance_history_snapshot(case when e.before_captured then e.before_snapshot
    when prev.prior_count=1 and cur.current_count=1 then prev.prior else null end),
   'after',public.advance_history_snapshot(e.snapshot)) entry
  from public.driver_finance_events e
  left join public.driver_assignments a on a.id=e.assignment_id
  left join public.driver_historical_finance_links l on l.id=e.historical_link_id
  join public.orders o on o.id=coalesce(a.order_id,l.order_id) and o.region_id=coalesce(a.region_id,l.region_id)
  join public.drivers d on d.id=(e.snapshot->>'driver_id')::uuid and d.region_id=o.region_id
  left join public.profiles p on p.id=e.actor_id
  left join public.driver_auth_links actor_link on actor_link.user_id=e.actor_id
  left join public.drivers actor_driver on actor_driver.id=actor_link.driver_id and actor_driver.region_id=actor_link.region_id
  left join lateral (
   select count(*) prior_count,(jsonb_agg(prior.snapshot)->0) prior from public.driver_finance_events prior
   where prior.snapshot->>'claim_id'=e.snapshot->>'claim_id'
    and prior.snapshot->>'version'=case when e.snapshot->>'version' ~ '^[0-9]{1,15}$'
     then ((e.snapshot->>'version')::bigint-1)::text else null end
    and prior.occurred_at<=e.occurred_at and prior.id<>e.id
  ) prev on not e.before_captured
  left join lateral (
   select count(*) current_count from public.driver_finance_events current_event
   where current_event.snapshot->>'claim_id'=e.snapshot->>'claim_id'
    and current_event.snapshot->>'version'=e.snapshot->>'version'
  ) cur on not e.before_captured
  where e.snapshot->>'category' in ('company','trip')
   and to_char(coalesce(a.service_date,l.service_date),'YYYY-MM')=target_month
   and (target_region is null or o.region_id=target_region)
 ), manual_entries as (
  select e.id,e.occurred_at,jsonb_build_object(
   'id',e.id,'occurredAt',e.occurred_at,'actor',e.actor_label,'actorHistorical',false,
   'orderId',o.id,'orderName',o.customer,'date',e.service_date,'driver',e.driver_label,'beforeKnown',true,
   'before',public.admin_order_advance_history_snapshot(e.before_snapshot,false),
   'after',case when e.after_snapshot is null then public.admin_order_advance_history_snapshot(e.before_snapshot,true)
    else public.admin_order_advance_history_snapshot(e.after_snapshot,false) end) entry
  from public.admin_order_advance_events e join public.orders o on o.id=e.order_id
  where to_char(e.service_date,'YYYY-MM')=target_month and (target_region is null or o.region_id=target_region)
 ), selected as (
  select * from (select * from claim_entries union all select * from manual_entries) combined
  order by occurred_at desc,id desc limit 51 offset ((page_number-1)*50)
 )
 select jsonb_build_object('rows',coalesce(jsonb_agg(x.entry order by x.occurred_at desc,x.id desc)
  filter(where x.row_number<=50),'[]'::jsonb),'hasNext',count(*)>50,'page',page_number) into result
 from (select selected.*,row_number() over(order by occurred_at desc,id desc) row_number from selected) x;
 return result;
end;
$$;
commit;
