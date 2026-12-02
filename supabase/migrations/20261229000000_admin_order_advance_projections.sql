begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

alter function public.staff_order_advances(uuid,date) rename to staff_order_driver_advances;
revoke all on function public.staff_order_driver_advances(uuid,date) from public,anon,authenticated;
create function public.staff_order_advances(target_order uuid,target_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 result:=public.staff_order_driver_advances(target_order,target_date);
 return result||coalesce((select jsonb_agg(jsonb_build_object(
  'claimId',m.id,'manual',true,'category',m.category,'version',m.version,'amount',m.amount,'detail',m.detail,
  'expenses',jsonb_build_array(jsonb_build_object('id',m.id,'type',m.category,'detail',m.detail,
   'amount',m.amount,'receipts',m.receipts))) order by m.category,m.id)
  from public.admin_order_advance_items m where m.order_id=target_order and m.service_date=target_date),'[]'::jsonb);
end;
$$;
revoke all on function public.staff_order_advances(uuid,date) from public,anon;
grant execute on function public.staff_order_advances(uuid,date) to authenticated;

alter function public.staff_order_receipts(uuid,date) rename to staff_order_driver_receipts;
revoke all on function public.staff_order_driver_receipts(uuid,date) from public,anon,authenticated;
create function public.staff_order_receipts(target_order uuid,target_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 result:=public.staff_order_driver_receipts(target_order,target_date);
 return result||coalesce((select jsonb_agg(jsonb_build_object(
  'bucket','driver-finance-receipts','path',p.path,'category',m.category,'detail',m.detail) order by m.category,p.path)
  from public.admin_order_advance_items m cross join lateral jsonb_array_elements_text(m.receipts) p(path)
  where m.order_id=target_order and m.service_date=target_date),'[]'::jsonb);
end;
$$;
revoke all on function public.staff_order_receipts(uuid,date) from public,anon;
grant execute on function public.staff_order_receipts(uuid,date) to authenticated;

alter function public.staff_order_advance_export(uuid) rename to staff_order_driver_advance_export;
revoke all on function public.staff_order_driver_advance_export(uuid) from public,anon,authenticated;
create function public.staff_order_advance_export(target_order uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb; extra jsonb;
begin
 result:=public.staff_order_driver_advance_export(target_order);
 select coalesce(jsonb_agg(jsonb_build_object(
  'date',m.service_date,'driver',coalesce(nullif(o.finance_by_date->m.service_date::text->>'driver',''),o.driver,''),
  'vehicle',coalesce(nullif(o.finance_by_date->m.service_date::text->>'vehicle',''),o.vehicle),
  'vehiclePlate',case when coalesce(o.finance_by_date->m.service_date::text->>'vehicle','')<>''
   then coalesce(o.finance_by_date->m.service_date::text->>'vehiclePlate','') else o.vehicle_plate end,
  'category',m.category,'detail',m.detail,'amount',m.amount,'legacyAutoApproved',false,'legacyUnverified',false)
  order by m.service_date,m.category,m.id),'[]'::jsonb) into extra
 from public.admin_order_advance_items m join public.orders o on o.id=m.order_id where m.order_id=target_order;
 return jsonb_set(result,'{items}',result->'items'||extra);
end;
$$;
revoke all on function public.staff_order_advance_export(uuid) from public,anon;
grant execute on function public.staff_order_advance_export(uuid) to authenticated;

create function public.can_read_admin_advance_receipt(target_path text) returns boolean
language sql stable security definer set search_path='' as $$
 select public.is_staff() and exists(select 1 from public.admin_order_advance_items m
  join public.orders o on o.id=m.order_id where m.receipts ? target_path
   and (public.is_admin() or o.region_id=(select p.region_id from public.profiles p where p.id=auth.uid())));
$$;
revoke all on function public.can_read_admin_advance_receipt(text) from public,anon;
grant execute on function public.can_read_admin_advance_receipt(text) to authenticated;

create function public.can_remove_admin_advance_receipt(target_path text) returns boolean
language sql stable security definer set search_path='' as $$
 select public.is_admin()
  and target_path ~ '^admin/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp)$'
  and not exists(select 1 from public.admin_order_advance_items m where m.receipts ? target_path);
$$;
revoke all on function public.can_remove_admin_advance_receipt(text) from public,anon;
grant execute on function public.can_remove_admin_advance_receipt(text) to authenticated;

create policy "Staff can read admin advance receipts" on storage.objects for select to authenticated
 using(bucket_id='driver-finance-receipts' and public.can_read_admin_advance_receipt(name));
create policy "Admins can upload advance receipts" on storage.objects for insert to authenticated
 with check(bucket_id='driver-finance-receipts' and public.is_admin()
  and name ~ ('^admin/'||auth.uid()::text||'/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp)$')
  and exists(select 1 from public.orders o where o.id::text=(storage.foldername(name))[3]));
create policy "Admins can remove unattached advance receipts" on storage.objects for delete to authenticated
 using(bucket_id='driver-finance-receipts' and public.is_admin()
  and public.can_remove_admin_advance_receipt(name));

do $patch$
declare definition text; needle text;
begin
 definition:=replace(pg_get_functiondef('public.delete_orders_with_related_data(uuid[])'::regprocedure),chr(13),'');
 needle:=E'      select distinct ''driver-fuel-receipts''::text as bucket, receipt.path';
 if position(needle in definition)=0 then raise exception 'Unexpected order receipt cleanup'; end if;
 definition:=replace(definition,needle,
  E'      select distinct ''driver-finance-receipts''::text as bucket, receipt.path\n'||
  E'      from public.admin_order_advance_items item\n'||
  E'      cross join lateral jsonb_array_elements_text(item.receipts) receipt(path)\n'||
  E'      where item.order_id = any(order_ids)\n      union\n'||needle);
 needle:='delete from public.orders where id = any(order_ids);';
 if position(needle in definition)=0 then raise exception 'Unexpected order deletion'; end if;
 definition:=replace(definition,needle,
  E'delete from public.admin_order_advance_items where order_id = any(order_ids);\n'||
  E'  delete from public.admin_order_advance_events where order_id = any(order_ids);\n  '||needle);
 execute definition;
end;
$patch$;
commit;
