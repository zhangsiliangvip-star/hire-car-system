begin;

set local lock_timeout = '3s';
set local statement_timeout = '30s';

do $patch$
declare
  definition text;
  normalized_definition text;
  original text;
  replacement text;
begin
  definition := replace(
    pg_get_functiondef('public.delete_orders_with_related_data(uuid[])'::regprocedure),
    chr(13),
    ''
  );

  original := $old$where fuel.assignment_id = any(assignment_ids)$old$;
  replacement := $new$where fuel.assignment_id = any(assignment_ids)
    or fuel.historical_link_id = any(historical_link_ids)$new$;
  if position(original in definition) > 0 then
    definition := replace(definition, original, replacement);
  else
    normalized_definition := regexp_replace(definition, '\s+', ' ', 'g');
    if position(
      'where fuel.assignment_id = any(assignment_ids) or fuel.historical_link_id = any(historical_link_ids)'
      in normalized_definition
    ) = 0 then raise exception 'Unexpected fuel receipt deletion scope'; end if;
  end if;

  original := $old$select f.id from public.driver_daily_fuel f where f.assignment_id = any(assignment_ids)$old$;
  replacement := $new$select f.id from public.driver_daily_fuel f
    where f.assignment_id = any(assignment_ids) or f.historical_link_id = any(historical_link_ids)$new$;
  if position(original in definition) > 0 then
    definition := replace(definition, original, replacement);
  else
    normalized_definition := regexp_replace(definition, '\s+', ' ', 'g');
    if position(
      'select f.id from public.driver_daily_fuel f where f.assignment_id = any(assignment_ids) or f.historical_link_id = any(historical_link_ids)'
      in normalized_definition
    ) = 0 then raise exception 'Unexpected fuel event snapshot scope'; end if;
  end if;

  original := $old$select id from public.driver_daily_fuel where assignment_id = any(assignment_ids)$old$;
  replacement := $new$select id from public.driver_daily_fuel
    where assignment_id = any(assignment_ids) or historical_link_id = any(historical_link_ids)$new$;
  if position(original in definition) > 0 then
    definition := replace(definition, original, replacement);
  else
    normalized_definition := regexp_replace(definition, '\s+', ' ', 'g');
    if position(
      'select id from public.driver_daily_fuel where assignment_id = any(assignment_ids) or historical_link_id = any(historical_link_ids)'
      in normalized_definition
    ) = 0 then raise exception 'Unexpected fuel event deletion scope'; end if;
  end if;

  original := $old$delete from public.driver_daily_fuel where assignment_id = any(assignment_ids);$old$;
  replacement := $new$delete from public.driver_daily_fuel where assignment_id = any(assignment_ids)
    or historical_link_id = any(historical_link_ids);$new$;
  if position(original in definition) > 0 then
    definition := replace(definition, original, replacement);
  else
    normalized_definition := regexp_replace(definition, '\s+', ' ', 'g');
    if position(
      'delete from public.driver_daily_fuel where assignment_id = any(assignment_ids) or historical_link_id = any(historical_link_ids);'
      in normalized_definition
    ) = 0 then raise exception 'Unexpected fuel deletion scope'; end if;
  end if;

  execute definition;
end;
$patch$;

commit;
