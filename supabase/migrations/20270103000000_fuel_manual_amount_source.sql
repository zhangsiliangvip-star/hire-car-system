begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create table public.order_fuel_manual_amounts (
 order_id uuid not null references public.orders(id) on delete cascade,
 service_date text not null,
 value jsonb not null,
 actor_id uuid not null,
 changed_at timestamptz not null default clock_timestamp(),
 primary key(order_id,service_date)
);
alter table public.order_fuel_manual_amounts enable row level security;
revoke all on public.order_fuel_manual_amounts from public,anon,authenticated;
create function public.record_order_fuel_amount_sources(target_order uuid,previous jsonb,current_value jsonb,is_manual boolean)
returns void language plpgsql security definer set search_path='' as $$
declare day text; old_value jsonb; new_value jsonb;
begin
 if pg_trigger_depth()=0 or (is_manual and not public.is_admin()) then
  raise exception 'Trigger invocation required' using errcode='42501'; end if;
 for day in select key from jsonb_object_keys(coalesce(previous,'{}'::jsonb)) key
  union select key from jsonb_object_keys(coalesce(current_value,'{}'::jsonb)) key loop
  old_value:=coalesce(previous->day->'fuelCost','0'::jsonb);
  new_value:=coalesce(current_value->day->'fuelCost','0'::jsonb);
  if old_value is distinct from new_value then
   if is_manual then
    insert into public.order_fuel_manual_amounts(order_id,service_date,value,actor_id)
    values(target_order,day,new_value,auth.uid())
    on conflict(order_id,service_date) do update set value=excluded.value,
     actor_id=excluded.actor_id,changed_at=clock_timestamp();
   else
    delete from public.order_fuel_manual_amounts where order_id=target_order and service_date=day;
   end if;
  end if;
 end loop;
end;
$$;
revoke all on function public.record_order_fuel_amount_sources(uuid,jsonb,jsonb,boolean) from public,anon;
grant execute on function public.record_order_fuel_amount_sources(uuid,jsonb,jsonb,boolean) to authenticated;
create function public.capture_order_fuel_amount_sources() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if old.finance_by_date is distinct from new.finance_by_date then
  perform public.record_order_fuel_amount_sources(new.id,old.finance_by_date,new.finance_by_date,
   current_user='authenticated' and public.is_admin());
 end if;
 return new;
end;
$$;
revoke all on function public.capture_order_fuel_amount_sources() from public,anon,authenticated;
create trigger order_fuel_amount_sources after update of finance_by_date on public.orders
 for each row execute function public.capture_order_fuel_amount_sources();

do $patch$
declare definition text; needle text;
begin
 definition:=replace(pg_get_functiondef(
  'public.apply_driver_fuel_revision(uuid,public.driver_daily_fuel)'::regprocedure),chr(13),'');
 needle:='if previous.status is distinct from ''approved'' and coalesce((f->>''fuelCost'')::numeric,0)<>0 then';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel manual guard'; end if;
 definition:=replace(definition,needle,
  E'if exists(select 1 from public.order_fuel_manual_amounts marker where marker.order_id=o.id and marker.service_date=c.service_date::text) then\n'||
  E'  raise exception ''Fuel account changed; contact staff'' using errcode=''40001''; end if;\n '||needle);
 needle:='old_f:=coalesce(old_order.finance_by_date->c.service_date::text,''{}'');';
 if position(needle in definition)=0 then raise exception 'Unexpected original fuel guard'; end if;
 definition:=replace(definition,needle,needle||
  E'\n  if exists(select 1 from public.order_fuel_manual_amounts marker where marker.order_id=old_order.id and marker.service_date=c.service_date::text) then\n'||
  E'   raise exception ''Fuel account changed; contact staff'' using errcode=''40001''; end if;');
 execute definition;
 definition:=replace(pg_get_functiondef(
  'public.submit_driver_daily_fuel(date,uuid,bigint,uuid,bigint,jsonb)'::regprocedure),chr(13),'');
 needle:='if f.status=''approved'' and coalesce((o.finance_by_date->target_date::text->>''fuelCost'')::numeric,0)<>f.amount then';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel retry guard'; end if;
 definition:=replace(definition,needle,
  'if f.status=''approved'' and (coalesce((o.finance_by_date->target_date::text->>''fuelCost'')::numeric,0)<>f.amount '||
  'or exists(select 1 from public.order_fuel_manual_amounts marker where marker.order_id=o.id and marker.service_date=target_date::text)) then');
 execute definition;
end;
$patch$;
commit;
