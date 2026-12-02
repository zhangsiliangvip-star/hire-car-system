begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare definition text; needle text;
begin
 definition:=replace(pg_get_functiondef(
  'public.submit_driver_daily_fuel(date,uuid,bigint,uuid,bigint,jsonb)'::regprocedure),chr(13),'');
 needle:='if (f.id is null and expected_version<>0)';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel submission guard'; end if;
 definition:=replace(definition,needle,
  E'if jsonb_array_length(receipts)=0 then raise exception ''Fuel receipt required'' using errcode=''22023''; end if;\n '||needle);
 execute definition;

 definition:=replace(pg_get_functiondef(
  'public.apply_driver_fuel_revision(uuid,public.driver_daily_fuel)'::regprocedure),chr(13),'');
 needle:=E' if previous.status=''approved'' then\n  old_amount:=previous.amount;';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel revision guard'; end if;
 definition:=replace(definition,needle,
  E' if previous.status is distinct from ''approved'' and coalesce((f->>''fuelCost'')::numeric,0)<>0 then\n'||
  E'  raise exception ''Fuel account changed; contact staff'' using errcode=''40001''; end if;\n'||needle);
 needle:='if coalesce((old_f->>''fuelCost'')::numeric,0)<old_amount then';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel booked guard'; end if;
 definition:=replace(definition,needle,'if coalesce((old_f->>''fuelCost'')::numeric,0)<>old_amount then');
 needle:='if old_order.id<>o.id then';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel order switch'; end if;
 definition:=replace(definition,needle,
  E'if old_order.id<>o.id and coalesce((f->>''fuelCost'')::numeric,0)<>0 then\n'||
  E'   raise exception ''Fuel account changed; contact staff'' using errcode=''40001''; end if;\n  '||needle);
 execute definition;
end;
$patch$;
commit;
