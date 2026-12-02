begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create or replace function public.admin_order_advance_history_snapshot(value jsonb,deleted boolean) returns jsonb
language sql immutable set search_path='' as $$
 select case when value is null then null else jsonb_build_object(
  'version',(value->>'version')::bigint+case when deleted then 1 else 0 end,
  'status',case when deleted then 'deleted' else 'approved' end,
  'category',value->'category','note',case when deleted then '后台削除立替明细' else '后台录入或修改立替明细' end,
  'items',case when deleted then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
   'id',value->'id','detail',value->'detail','amount',value->'amount',
   'receiptCount',jsonb_array_length(value->'receipts'))) end)
 end;
$$;
commit;
