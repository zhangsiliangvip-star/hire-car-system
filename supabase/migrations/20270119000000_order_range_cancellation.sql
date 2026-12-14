begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.order_date_range_preview(target_order uuid,start_date date,end_date date)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare o public.orders; dispatches jsonb; claims jsonb; fuels jsonb; blocked jsonb; snapshot jsonb;
begin
 if not public.is_staff() or auth.uid() is null then raise exception 'Staff required' using errcode='42501'; end if;
 select * into o from public.orders where id=target_order;
 if not found or (not public.is_admin() and o.region_id is distinct from
   (select region_id from public.profiles where id=auth.uid())) then
  raise exception 'Order unavailable' using errcode='42501';
 end if;
 if start_date is null or end_date is null or end_date<start_date or end_date-start_date>3659 then
  raise exception 'Invalid range' using errcode='22023';
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'date',a.service_date,'status',a.status,'version',a.version)
  order by a.service_date,a.id),'[]') into dispatches from public.driver_assignments a
  where a.order_id=o.id and a.service_date between o.date and o.end_date
   and (a.service_date<start_date or a.service_date>end_date);
 select coalesce(jsonb_agg(jsonb_build_object('id',c.claim_id,'date',coalesce(a.service_date,l.service_date),
  'category',c.category,'status',c.status,'version',c.version,'hours',c.overtime_hours,
  'amount',(select coalesce(sum((item->>'amount')::numeric),0) from jsonb_array_elements(c.expenses) item))
  order by c.claim_id),'[]') into claims from public.driver_finance_claims c
  left join public.driver_assignments a on a.id=c.assignment_id
  left join public.driver_historical_finance_links l on l.id=c.historical_link_id
  where coalesce(a.order_id,l.order_id)=o.id and coalesce(a.service_date,l.service_date) between o.date and o.end_date
   and (coalesce(a.service_date,l.service_date)<start_date or coalesce(a.service_date,l.service_date)>end_date);
 select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'date',f.service_date,'status',f.status,
  'version',f.version,'amount',f.amount) order by f.id),'[]') into fuels from public.driver_daily_fuel f
  left join public.driver_assignments a on a.id=f.assignment_id
  left join public.driver_historical_finance_links l on l.id=f.historical_link_id
  where coalesce(a.order_id,l.order_id)=o.id and f.service_date between o.date and o.end_date
   and (f.service_date<start_date or f.service_date>end_date);
 select coalesce(jsonb_agg(jsonb_build_object('date',day,'reason',reason) order by day,reason),'[]') into blocked
 from (
  select value->>'date' as day,'已入账申报' as reason from jsonb_array_elements(claims||fuels) where value->>'status'='approved'
  union
  select i.service_date::text,'后台已确认立替明细' from public.admin_order_advance_items i where i.order_id=o.id
   and i.service_date between o.date and o.end_date and (i.service_date<start_date or i.service_date>end_date)
  union
  select day.key,'非零燃油、立替或超时账目' from jsonb_each(coalesce(o.finance_by_date,'{}')) day
   where day.key between o.date::text and o.end_date::text and (day.key<start_date::text or day.key>end_date::text)
    and exists(select 1 from jsonb_each(day.value) amount
     where amount.key in ('fuelCost','driverAdvanceCompanyReport','driverAdvanceTripReport','driverOvertimeHours','driverOvertimeFee')
      and amount.value not in ('0'::jsonb,'null'::jsonb))
  union
  select i.service_date,'手工立替账目尚未清零' from public.order_advance_manual_amounts i where i.order_id=o.id
   and i.service_date between o.date::text and o.end_date::text and (i.service_date<start_date::text or i.service_date>end_date::text)
   and i.value not in ('0'::jsonb,'null'::jsonb)
  union
  select i.service_date,'手工燃油账目尚未清零' from public.order_fuel_manual_amounts i where i.order_id=o.id
   and i.service_date between o.date::text and o.end_date::text and (i.service_date<start_date::text or i.service_date>end_date::text)
   and i.value not in ('0'::jsonb,'null'::jsonb)
  union
  select value->>'date','取消申报需要管理员权限' from jsonb_array_elements(claims||fuels)
   where value->>'status'='pending' and not public.is_admin()
 ) reasons;
 snapshot:=jsonb_build_object('orderId',o.id,'startDate',start_date,'endDate',end_date,
  'orderVersion',o.last_operation,'assignments',dispatches,'claims',claims,'fuels',fuels,'blockers',blocked);
 return (snapshot-'orderVersion')||jsonb_build_object('token',md5(snapshot::text));
end;
$$;
revoke all on function public.order_date_range_preview(uuid,date,date) from public,anon;
grant execute on function public.order_date_range_preview(uuid,date,date) to authenticated;

create function public.cancel_order_date_range_records()
returns trigger language plpgsql security definer set search_path='' as $$
declare o public.orders; incoming public.orders; preview jsonb; assignment_ids uuid[]; link_ids uuid[]; item record; context jsonb;
begin
 context:=nullif(current_setting('app.order_range_confirmation',true),'')::jsonb;
 if context is null or context->>'orderId' is distinct from new.id::text then return new; end if;
 if not public.is_staff() or auth.uid() is null then raise exception 'Staff required' using errcode='42501'; end if;
 incoming:=new;
 o:=old;
 if (not public.is_admin() and o.region_id is distinct from
   (select region_id from public.profiles where id=auth.uid()))
  or incoming.region_id is distinct from o.region_id then raise exception 'Order unavailable' using errcode='42501'; end if;
 if o.last_operation is distinct from nullif(context->'version','null'::jsonb) then
  raise exception 'Order changed since editing' using errcode='PT409'; end if;
 if incoming.date<=o.date and incoming.end_date>=o.end_date then
  raise exception 'Range is not shortened' using errcode='22023'; end if;
 if incoming.date is null or incoming.end_date is null or incoming.end_date<incoming.date then
  raise exception 'Invalid range' using errcode='22023'; end if;
 if exists(select 1 from jsonb_object_keys(incoming.finance_by_date) day
   where day<incoming.date::text or day>incoming.end_date::text)
  or exists(select 1 from unnest(incoming.off_dates) day where day<incoming.date or day>incoming.end_date) then
  raise exception 'Excluded daily data remains' using errcode='22023'; end if;

 perform 1 from public.driver_assignments a where a.order_id=o.id order by a.id for update;
 perform 1 from public.driver_historical_finance_links l where l.order_id=o.id order by l.id for update;
 select coalesce(array_agg(id),'{}') into assignment_ids from public.driver_assignments
  where order_id=o.id and service_date between o.date and o.end_date
   and (service_date<incoming.date or service_date>incoming.end_date);
 select coalesce(array_agg(id),'{}') into link_ids from public.driver_historical_finance_links
  where order_id=o.id and service_date between o.date and o.end_date
   and (service_date<incoming.date or service_date>incoming.end_date);
 perform 1 from public.driver_finance_claims c where c.assignment_id=any(assignment_ids) or c.historical_link_id=any(link_ids)
  order by c.claim_id for update;
 perform 1 from public.driver_daily_fuel f where f.assignment_id=any(assignment_ids) or f.historical_link_id=any(link_ids)
  order by f.id for update;
 preview:=public.order_date_range_preview(o.id,incoming.date,incoming.end_date);
 if jsonb_array_length(preview->'blockers')>0 then
  raise exception 'ORDER_RANGE_BOOKED' using errcode='PT409'; end if;
 if context->>'token' is null or context->>'token' is distinct from preview->>'token' then
  raise exception 'ORDER_RANGE_CHANGED' using errcode='PT409'; end if;
 update public.driver_finance_claims set status='rejected',version=version+1,reviewed_at=now(),reviewed_by=auth.uid(),
  review_note='订单缩短日期，管理员确认取消未入账申报；原明细与小票保留'
  where (assignment_id=any(assignment_ids) or historical_link_id=any(link_ids)) and status='pending';
 update public.driver_daily_fuel set status='rejected',version=version+1,reviewed_at=now(),reviewed_by=auth.uid(),
  review_note='订单缩短日期，管理员确认取消未入账燃油申报；原明细与小票保留'
  where (assignment_id=any(assignment_ids) or historical_link_id=any(link_ids)) and status='pending';
 for item in update public.driver_assignments set status='revoked',version=version+1,revoked_at=now()
  where id=any(assignment_ids) and status<>'revoked' returning id loop
  insert into public.driver_assignment_events(assignment_id,actor_user_id,event_type) values(item.id,auth.uid(),'revoked');
 end loop;
 return new;
end;
$$;
revoke all on function public.cancel_order_date_range_records() from public,anon,authenticated;
create trigger order_date_range_cancellation before update on public.orders
 for each row execute function public.cancel_order_date_range_records();

create function public.save_order_date_range(entry jsonb,confirmation text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
 if not public.is_staff() or auth.uid() is null then raise exception 'Staff required' using errcode='42501'; end if;
 if jsonb_typeof(entry->'row') is distinct from 'object' or entry->>'exists' is distinct from 'true'
  or not(entry ? 'version') then raise exception 'Invalid range entry' using errcode='22023'; end if;
 perform set_config('app.order_range_confirmation',jsonb_build_object('orderId',entry->'row'->>'id',
  'version',entry->'version','token',confirmation)::text,true);
 result:=public.save_orders_if_unchanged(jsonb_build_array(entry));
 perform set_config('app.order_range_confirmation','',true);
 return result;
end;
$$;
revoke all on function public.save_order_date_range(jsonb,text) from public,anon;
grant execute on function public.save_order_date_range(jsonb,text) to authenticated;
notify pgrst,'reload schema';
commit;
