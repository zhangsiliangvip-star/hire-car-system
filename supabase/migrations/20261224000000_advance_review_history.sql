begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

alter table public.driver_finance_events
 add column before_snapshot jsonb,
 add column before_captured boolean not null default false,
 add column actor_label text;
create index driver_finance_events_claim_version_idx
 on public.driver_finance_events ((snapshot->>'claim_id'),(snapshot->>'version'));

create or replace function public.record_driver_finance_event() returns trigger
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); actor_name text;
begin
 select coalesce(nullif(p.full_name,''),nullif(d.name,''),nullif(p.email,''))
 into actor_name from public.profiles p
 left join public.driver_auth_links l on l.user_id=p.id
 left join public.drivers d on d.id=l.driver_id and d.region_id=l.region_id
 where p.id=actor;
 actor_name:=coalesce(actor_name,case when actor is null then '系统/数据库操作' else '未知账号' end);
 insert into public.driver_finance_events
  (assignment_id,historical_link_id,actor_id,occurred_at,snapshot,before_snapshot,before_captured,actor_label)
 values(new.assignment_id,new.historical_link_id,actor,clock_timestamp(),to_jsonb(new),
  case when tg_op='UPDATE' then to_jsonb(old) else null end,true,actor_name);
 return new;
end;
$$;

create function public.advance_history_snapshot(value jsonb) returns jsonb
language sql immutable set search_path='' as $$
 select case when value is null then null else jsonb_build_object(
  'version',value->'version','status',value->'status','category',value->'category',
  'note',coalesce(value->>'review_note',''),
  'items',coalesce((select jsonb_agg(jsonb_build_object(
   'id',item->'id','detail',item->'detail','amount',item->'amount',
   'receiptCount',jsonb_array_length(coalesce(item->'receipts','[]'::jsonb))) order by n)
   from jsonb_array_elements(coalesce(value->'expenses','[]'::jsonb)) with ordinality x(item,n)),'[]'::jsonb))
 end;
$$;
revoke all on function public.advance_history_snapshot(jsonb) from public,anon,authenticated;

create function public.admin_advance_history(target_month text,target_region uuid,page_number integer) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not public.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
 if target_month is null or target_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
  or page_number is null or page_number<1 or page_number>100000 then
  raise exception 'Invalid history filter' using errcode='22023'; end if;
 with selected as (
  select e.*,coalesce(a.order_id,l.order_id) order_id,coalesce(a.service_date,l.service_date) service_date,
   coalesce(a.region_id,l.region_id) subject_region
  from public.driver_finance_events e
  left join public.driver_assignments a on a.id=e.assignment_id
  left join public.driver_historical_finance_links l on l.id=e.historical_link_id
  where e.snapshot->>'category' in ('company','trip')
   and to_char(coalesce(a.service_date,l.service_date),'YYYY-MM')=target_month
   and (target_region is null or coalesce(a.region_id,l.region_id)=target_region)
  order by e.occurred_at desc,e.id desc limit 51 offset ((page_number-1)*50)
 ), entries as (
  select s.*,o.customer,d.name driver_name,
   coalesce(s.actor_label,nullif(p.full_name,''),nullif(actor_driver.name,''),nullif(p.email,''),
    case when s.actor_id is null then '系统/数据库操作' else '未知账号' end) actor_name,
   prev.prior,prev.prior_count,cur.current_count
  from selected s
  join public.orders o on o.id=s.order_id and o.region_id=s.subject_region
  join public.drivers d on d.id=(s.snapshot->>'driver_id')::uuid and d.region_id=s.subject_region
  left join public.profiles p on p.id=s.actor_id
  left join public.driver_auth_links actor_link on actor_link.user_id=s.actor_id
  left join public.drivers actor_driver on actor_driver.id=actor_link.driver_id and actor_driver.region_id=actor_link.region_id
  left join lateral (
   select count(*) prior_count,(jsonb_agg(e.snapshot)->0) prior from public.driver_finance_events e
   where e.snapshot->>'claim_id'=s.snapshot->>'claim_id'
    and e.snapshot->>'version'=case when s.snapshot->>'version' ~ '^[0-9]{1,15}$'
     then ((s.snapshot->>'version')::bigint-1)::text else null end
    and e.occurred_at<=s.occurred_at and e.id<>s.id
  ) prev on not s.before_captured
  left join lateral (
   select count(*) current_count from public.driver_finance_events e
   where e.snapshot->>'claim_id'=s.snapshot->>'claim_id'
    and e.snapshot->>'version'=s.snapshot->>'version'
  ) cur on not s.before_captured
 )
 select jsonb_build_object('rows',coalesce(jsonb_agg(jsonb_build_object(
  'id',x.id,'occurredAt',x.occurred_at,'actor',x.actor_name,
  'actorHistorical',x.actor_label is null,'orderId',x.order_id,'orderName',x.customer,
  'date',x.service_date,'driver',x.driver_name,
  'beforeKnown',x.before_captured or coalesce(x.prior_count=1 and x.current_count=1,false),
  'before',public.advance_history_snapshot(case when x.before_captured then x.before_snapshot
    when x.prior_count=1 and x.current_count=1 then x.prior else null end),
  'after',public.advance_history_snapshot(x.snapshot)
 ) order by x.occurred_at desc,x.id desc) filter(where x.row_number<=50),'[]'::jsonb),
 'hasNext',count(*)>50,'page',page_number) into result
 from (select entries.*,row_number() over(order by occurred_at desc,id desc) row_number from entries) x;
 return result;
end;
$$;
revoke all on function public.admin_advance_history(text,uuid,integer) from public,anon;
grant execute on function public.admin_advance_history(text,uuid,integer) to authenticated;

commit;
