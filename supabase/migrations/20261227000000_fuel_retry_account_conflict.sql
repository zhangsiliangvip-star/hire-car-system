begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare definition text; needle text;
begin
 definition:=replace(pg_get_functiondef(
  'public.submit_driver_daily_fuel(date,uuid,bigint,uuid,bigint,jsonb)'::regprocedure),chr(13),'');
 needle:=E'\n  return public.driver_daily_fuel_json(f);';
 if position(needle in definition)=0 then raise exception 'Unexpected fuel retry result'; end if;
 definition:=replace(definition,needle,
  E'\n  if f.status=''approved'' and coalesce((o.finance_by_date->target_date::text->>''fuelCost'')::numeric,0)<>f.amount then\n'||
  E'   raise exception ''Fuel account changed; contact staff'' using errcode=''40001''; end if;'||needle);
 execute definition;
end;
$patch$;
commit;
