begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create table public.order_advance_manual_amounts (
 order_id uuid not null references public.orders(id) on delete cascade,
 service_date text not null,
 category text not null check(category in ('company','trip')),
 value jsonb not null,
 actor_id uuid not null,
 changed_at timestamptz not null default clock_timestamp(),
 primary key(order_id,service_date,category)
);
alter table public.order_advance_manual_amounts enable row level security;
revoke all on public.order_advance_manual_amounts from public,anon,authenticated;

create function public.record_order_advance_amount_sources(target_order uuid,previous jsonb,current_value jsonb,is_manual boolean)
returns void language plpgsql security definer set search_path='' as $$
declare day text; item_category text; field text; old_value jsonb; new_value jsonb;
begin
 if pg_trigger_depth()=0 or (is_manual and not public.is_admin()) then
  raise exception 'Trigger invocation required' using errcode='42501'; end if;
 for day in select key from jsonb_object_keys(coalesce(previous,'{}'::jsonb)) key
  union select key from jsonb_object_keys(coalesce(current_value,'{}'::jsonb)) key loop
  foreach item_category in array array['company','trip'] loop
   field:=case item_category when 'company' then 'driverAdvanceCompanyReport' else 'driverAdvanceTripReport' end;
   old_value:=coalesce(previous->day->field,'0'::jsonb);
   new_value:=coalesce(current_value->day->field,'0'::jsonb);
   if old_value is distinct from new_value then
    if is_manual then
     insert into public.order_advance_manual_amounts(order_id,service_date,category,value,actor_id)
     values(target_order,day,item_category,new_value,auth.uid())
     on conflict(order_id,service_date,category) do update set value=excluded.value,
      actor_id=excluded.actor_id,changed_at=clock_timestamp();
    else
     delete from public.order_advance_manual_amounts
      where order_id=target_order and service_date=day and order_advance_manual_amounts.category=item_category;
    end if;
   end if;
  end loop;
 end loop;
end;
$$;
revoke all on function public.record_order_advance_amount_sources(uuid,jsonb,jsonb,boolean) from public,anon;
grant execute on function public.record_order_advance_amount_sources(uuid,jsonb,jsonb,boolean) to authenticated;

create function public.capture_order_advance_amount_sources() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if old.finance_by_date is distinct from new.finance_by_date then
  perform public.record_order_advance_amount_sources(new.id,old.finance_by_date,new.finance_by_date,
   current_user='authenticated' and public.is_admin());
 end if;
 return new;
end;
$$;
revoke all on function public.capture_order_advance_amount_sources() from public,anon,authenticated;
create trigger order_advance_amount_sources after update of finance_by_date on public.orders
 for each row execute function public.capture_order_advance_amount_sources();

create or replace function public.staff_order_advance_state(target_order uuid,target_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare o public.orders; f jsonb; manual_company boolean; manual_trip boolean;
begin
 if not public.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
 select * into o from public.orders where id=target_order
  and (public.is_admin() or region_id=(select p.region_id from public.profiles p where p.id=auth.uid()));
 if not found then raise exception 'Order unavailable' using errcode='42501'; end if;
 if target_date is null or target_date<o.date or target_date>o.end_date or target_date=any(o.off_dates) then
  raise exception 'Invalid service date' using errcode='22023'; end if;
 f:=coalesce(o.finance_by_date->target_date::text,'{}');
 select exists(select 1 from public.order_advance_manual_amounts x where x.order_id=target_order
  and x.service_date=target_date::text and x.category='company'
  and x.value=coalesce(f->'driverAdvanceCompanyReport','0'::jsonb)),
 exists(select 1 from public.order_advance_manual_amounts x where x.order_id=target_order
  and x.service_date=target_date::text and x.category='trip'
  and x.value=coalesce(f->'driverAdvanceTripReport','0'::jsonb)) into manual_company,manual_trip;
 return jsonb_build_object('booked',jsonb_build_object(
  'company',coalesce((f->>'driverAdvanceCompanyReport')::numeric,0),
  'trip',coalesce((f->>'driverAdvanceTripReport')::numeric,0)),
  'totals',public.order_advance_totals(target_order,target_date),
  'manual',jsonb_build_object('company',manual_company,'trip',manual_trip));
end;
$$;
commit;
