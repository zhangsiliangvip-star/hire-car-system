begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.profiles drop constraint profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('admin','user','company','guest'));
alter table public.profiles add column company_id uuid;
alter table public.companies add constraint companies_id_region_key unique (id, region_id);
alter table public.profiles add constraint profiles_company_region_fk foreign key (company_id,region_id)
  references public.companies(id,region_id) on delete restrict;
alter table public.profiles add constraint profiles_company_role_check
  check (role <> 'company' or (company_id is not null and account_type = 'staff'));
create unique index profiles_company_account_key on public.profiles(company_id) where role='company';

create function public.account_role() returns text language sql stable security definer set search_path='' as $$
  select p.role from public.profiles p where p.id=auth.uid();
$$;
create function public.account_company_id() returns uuid language sql stable security definer set search_path='' as $$
  select p.company_id from public.profiles p where p.id=auth.uid() and p.role='company';
$$;
create function public.account_company_name() returns text language sql stable security definer set search_path='' as $$
  select c.name from public.profiles p join public.companies c on c.id=p.company_id and c.region_id=p.region_id
  where p.id=auth.uid() and p.role='company';
$$;
create function public.can_view_all_regions() returns boolean language sql stable security definer set search_path='' as $$
  select coalesce(public.account_role() in ('admin','guest'),false);
$$;
create function public.company_matches(target_region uuid,target_company text) returns boolean
language sql stable security definer set search_path='' as $$
  select public.account_role() is distinct from 'company' or
    (target_region=public.current_region_id() and target_company=public.account_company_name());
$$;
create function public.company_can_access_order(target_order uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select public.account_role() is distinct from 'company' or exists(
    select 1 from public.orders o where o.id=target_order
    and public.company_matches(o.region_id,o.company));
$$;
create function public.company_can_access_driver(target_driver uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select public.account_role() is distinct from 'company' or exists(
    select 1 from public.drivers d where d.id=target_driver
    and public.company_matches(d.region_id,d.company_name));
$$;
create function public.company_can_access_vehicle(target_vehicle uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select public.account_role() is distinct from 'company' or exists(
    select 1 from public.vehicles v where v.id=target_vehicle
    and public.company_matches(v.region_id,v.owner_company));
$$;
create function public.read_invoice_number(p_order_id uuid,p_company_id uuid) returns text
language sql stable security definer set search_path='' as $$
  select case when public.account_role()='guest' or (public.account_role()='company' and public.company_can_access_order(p_order_id))
    then (select 'INV-'||lpad(n.serial_number::text,greatest(6,length(n.serial_number::text)),'0')
      from public.invoice_numbers n join public.companies c on c.id=n.company_id
      join public.orders o on o.id=n.order_id and o.region_id=c.region_id and o.company=c.name
      where n.order_id=p_order_id and n.company_id=p_company_id) else null end;
$$;
revoke all on function public.account_role(),public.account_company_id(),public.account_company_name(),
  public.can_view_all_regions(),public.company_matches(uuid,text),public.company_can_access_order(uuid),
  public.company_can_access_driver(uuid),public.company_can_access_vehicle(uuid),public.read_invoice_number(uuid,uuid) from public,anon;
grant execute on function public.account_role(),public.account_company_id(),public.account_company_name(),
  public.can_view_all_regions(),public.company_matches(uuid,text),public.company_can_access_order(uuid),
  public.company_can_access_driver(uuid),public.company_can_access_vehicle(uuid),public.read_invoice_number(uuid,uuid) to authenticated;

-- Existing permissive policies remain for ordinary staff. Restrictive policies prevent a company
-- from reaching unrelated records even when another policy would otherwise grant access.
do $$
declare target text; predicate text;
begin
  foreach target in array array['regions','orders','drivers','vehicles','companies','order_sources',
    'vehicle_monthly_finances','balance_expense_items','driver_wage_items'] loop
    execute format('create policy guest_global_read on public.%I as permissive for select to authenticated using (public.account_role()=''guest'')',target);
  end loop;
  foreach target in array array['orders','drivers','vehicles','companies','order_sources',
    'vehicle_monthly_finances','balance_expense_items','driver_wage_items'] loop
    predicate:=case target
      when 'orders' then 'public.company_matches(region_id,company)'
      when 'drivers' then 'public.company_matches(region_id,company_name)'
      when 'vehicles' then 'public.company_matches(region_id,owner_company)'
      when 'companies' then 'public.account_role() is distinct from ''company'' or (region_id=public.current_region_id() and id=public.account_company_id())'
      when 'order_sources' then 'public.account_role() is distinct from ''company'' or exists(select 1 from public.orders o where o.region_id=order_sources.region_id and o.order_source=order_sources.company_name and public.company_matches(o.region_id,o.company))'
      when 'vehicle_monthly_finances' then 'public.account_role() is distinct from ''company'' or exists(select 1 from public.vehicles v where v.id=vehicle_monthly_finances.vehicle_id and v.region_id=vehicle_monthly_finances.region_id and public.company_matches(v.region_id,v.owner_company))'
      when 'balance_expense_items' then 'public.company_matches(region_id,company_name)'
      when 'driver_wage_items' then 'public.company_matches(region_id,company_name)'
    end;
    execute format('create policy company_scope on public.%I as restrictive for all to authenticated using (%s) with check (%s)',target,predicate,predicate);
  end loop;
end;
$$;
create policy company_sources_read_only on public.order_sources as restrictive for insert to authenticated
  with check (public.account_role() is distinct from 'company');
create policy company_sources_no_update on public.order_sources as restrictive for update to authenticated
  using (public.account_role() is distinct from 'company') with check (public.account_role() is distinct from 'company');
create policy company_sources_no_delete on public.order_sources as restrictive for delete to authenticated
  using (public.account_role() is distinct from 'company');
do $$
declare target text;
begin
  foreach target in array array['vehicle_monthly_finances','balance_expense_items','driver_wage_items'] loop
    execute format('create policy ordinary_finance_api_scope on public.%I as restrictive for all to authenticated using (public.account_role() is distinct from ''user'') with check (public.account_role() is distinct from ''user'')',target);
  end loop;
end;
$$;

create function public.reject_guest_mutation() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if public.account_role()='guest' then raise exception 'Guest accounts are read-only' using errcode='42501'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.reject_guest_mutation() from public,anon,authenticated;
do $$
declare target text;
begin
  for target in select tablename from pg_tables where schemaname='public'
    and tablename not in ('profiles','regions') loop
    execute format('create trigger guest_read_only before insert or update or delete on public.%I for each row execute function public.reject_guest_mutation()',target);
  end loop;
end;
$$;

-- The existing business keys are names. Keep them synchronized when a company is renamed.
create function public.rename_company_records() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.name=old.name and new.region_id=old.region_id then return new; end if;
  if new.region_id<>old.region_id then raise exception 'Company region cannot change; create a separate company' using errcode='23514'; end if;
  if exists(select 1 from public.companies c where c.region_id=new.region_id and c.name=new.name and c.id<>new.id) then
    raise exception 'Company name already exists in this region' using errcode='23505'; end if;
  update public.orders set company=new.name where region_id=old.region_id and company=old.name;
  update public.drivers set company_name=new.name where region_id=old.region_id and company_name=old.name;
  update public.vehicles set owner_company=new.name where region_id=old.region_id and owner_company=old.name;
  update public.balance_expense_items set company_name=new.name where region_id=old.region_id and company_name=old.name;
  update public.driver_wage_items set company_name=new.name where region_id=old.region_id and company_name=old.name;
  update public.profiles set company=new.name where region_id=old.region_id and company=old.name;
  return new;
end;
$$;
revoke all on function public.rename_company_records() from public,anon,authenticated;
create trigger rename_company_records before update of name,region_id on public.companies
  for each row execute function public.rename_company_records();

-- SECURITY DEFINER RPCs do not inherit table RLS. Keep explicit gates for order/driver ownership.
do $patch$
declare definition text; needle text; target text;
begin
  foreach target in array array['public.staff_order_driver_receipts(uuid,date)',
    'public.staff_order_driver_advances(uuid,date)','public.staff_order_driver_advance_export(uuid)',
    'public.staff_order_advance_state(uuid,date)','public.can_read_admin_advance_receipt(text)'] loop
    if to_regprocedure(target) is null then continue; end if;
    definition:=replace(pg_get_functiondef(target::regprocedure),chr(13),'');
    if target like '%advance_state%' then
      needle:='if not public.is_staff()';
    elsif target like '%can_read_admin%' then
      needle:='select public.is_staff() and exists(';
    else
      needle:='if not public.is_staff()';
    end if;
    if position(needle in definition)>0 then
      if target like '%can_read_admin%' then
        definition:=replace(definition,needle,'select public.is_staff() and public.company_can_access_order((select m.order_id from public.admin_order_advance_items m where m.receipts ? target_path limit 1)) and exists(');
      else
        definition:=replace(definition,needle,'if not public.company_can_access_order(target_order) then raise exception ''Company order access required'' using errcode=''42501''; end if; '||needle);
      end if;
      execute definition;
    end if;
  end loop;
  if to_regprocedure('public.delete_orders_with_related_data(uuid[])') is not null then
    definition:=replace(pg_get_functiondef('public.delete_orders_with_related_data(uuid[])'::regprocedure),chr(13),'');
    needle:='select array_agg(distinct target_order_id';
    if position(needle in definition)>0 then
      definition:=replace(definition,needle,
        'if public.account_role()=''guest'' then raise exception ''Guest accounts are read-only'' using errcode=''42501''; end if; '||
        'if public.account_role()=''company'' and exists(select 1 from unnest(target_order_ids) item where not public.company_can_access_order(item)) then raise exception ''Company order access required'' using errcode=''42501''; end if; '||needle);
    end if;
    execute definition;
  end if;
  if to_regprocedure('public.order_date_range_preview(uuid,date,date)') is not null then
    definition:=replace(pg_get_functiondef('public.order_date_range_preview(uuid,date,date)'::regprocedure),chr(13),'');
    needle:='if not public.is_staff()';
    if position(needle in definition)>0 then
      definition:=replace(definition,needle,'if not public.company_can_access_order(target_order) then raise exception ''Company order access required'' using errcode=''42501''; end if; '||needle);
    end if;
    execute definition;
  end if;
  foreach target in array array['public.allocate_invoice_number(uuid,uuid)','public.merge_split_orders(uuid,uuid,jsonb,jsonb)'] loop
    if to_regprocedure(target) is null then continue; end if;
    definition:=replace(pg_get_functiondef(target::regprocedure),chr(13),'');
    if target like '%allocate_invoice%' then
      needle:='select * into v_order from public.orders';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'if not public.company_can_access_order(p_order_id) then raise exception ''Company order access required'' using errcode=''42501''; end if; '||needle);
      end if;
    else
      needle:='if first_order.region_id is distinct from second_order.region_id';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'if not public.company_can_access_order(target_order) or not public.company_can_access_order(source_order) then raise exception ''Company order access required'' using errcode=''42501''; end if; '||needle);
      end if;
    end if;
    execute definition;
  end loop;
  foreach target in array array['public.admin_order_finance_pending(text)','public.admin_driver_finance(text)',
    'public.admin_driver_daily_fuel(text)','public.admin_driver_no_order_advances(text,uuid,date,uuid,uuid,text)',
    'public.admin_driver_no_order_advances_v2(text,uuid,date,uuid,uuid,text)'] loop
    if to_regprocedure(target) is null then continue; end if;
    definition:=replace(pg_get_functiondef(target::regprocedure),chr(13),'');
    definition:=replace(definition,'if not public.is_admin() then','if public.account_role() not in (''admin'',''guest'') then');
    execute definition;
  end loop;
  foreach target in array array['public.can_access_driver_receipt(text,boolean)',
    'public.can_access_driver_fuel_receipt(text,boolean)','public.can_access_driver_no_order_advance_receipt(text,boolean)',
    'public.can_read_approved_order_receipt(text,text)'] loop
    if to_regprocedure(target) is null then continue; end if;
    definition:=replace(pg_get_functiondef(target::regprocedure),chr(13),'');
    definition:=replace(definition,'not writing and public.is_admin()','not writing and public.can_view_all_regions()');
    definition:=replace(definition,'where public.is_admin()','where public.can_view_all_regions()');
    if target like '%can_access_driver_no_order%' then
      definition:=replace(definition,'public.is_admin()','public.can_view_all_regions()');
    end if;
    execute definition;
  end loop;
  foreach target in array array['public.admin_driver_logins()','public.admin_driver_login_target(uuid)',
    'public.bind_driver_identity(uuid,uuid)'] loop
    if to_regprocedure(target) is null then continue; end if;
    definition:=replace(pg_get_functiondef(target::regprocedure),chr(13),'');
    definition:=replace(definition,'public.is_admin()','public.can_view_all_regions()');
    if target like '%admin_driver_logins%' then
      needle:='where public.can_view_all_regions() or d.region_id=actor_region';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,needle||' and public.company_can_access_driver(d.id)');
      end if;
    else
      needle:='if not public.is_staff()';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'if not public.company_can_access_driver(target_driver) then raise exception ''Company driver access required'' using errcode=''42501''; end if; '||needle);
      end if;
    end if;
    execute definition;
  end loop;
  foreach target in array array['public.staff_operation_reports(text,uuid)','public.staff_operation_report_command(jsonb)',
    'public.staff_driver_rest_days(date[])','public.staff_driver_execution_status()','public.staff_no_order_advance_summary(text,uuid)',
    'public.staff_driver_shift_requests(date[])','public.staff_driver_monthly_shift_v2(uuid,text)',
    'public.staff_submit_driver_monthly_shift_v2(uuid,text,bigint,uuid,date[],date[],text)'] loop
    if to_regprocedure(target) is null then continue; end if;
    definition:=replace(pg_get_functiondef(target::regprocedure),chr(13),'');
    definition:=replace(definition,'public.is_admin()','public.can_view_all_regions()');
    if target like '%staff_operation_reports%' then
      needle:='and (public.can_view_all_regions() or r.region_id=actor_region)';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,needle||' and (public.account_role() is distinct from ''company'' or (public.company_can_access_driver(r.driver_id) and (vehicle.owner_company is null or public.company_matches(r.region_id,vehicle.owner_company))))');
      end if;
    elsif target like '%staff_operation_report_command%' then
      needle:='if not public.is_staff()';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'if public.account_role()=''guest'' then raise exception ''Guest accounts are read-only'' using errcode=''42501''; end if; '||needle);
      end if;
      needle:='if not public.can_view_all_regions() and (actor_region is null or actor_region<>r.region_id)';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'if not public.company_can_access_driver(r.driver_id) then raise exception ''Company driver access required'' using errcode=''42501''; end if; '||needle);
      end if;
    elsif target like '%staff_driver_rest_days%' or target like '%staff_driver_shift_requests%' then
      needle:='public.can_view_all_regions() or f.region_id';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'(public.company_can_access_driver(f.driver_id)) and ('||needle);
        definition:=replace(definition,'p.id=auth.uid()))','p.id=auth.uid())))');
        definition:=replace(definition,'p.id = auth.uid()))','p.id = auth.uid())))');
      end if;
    elsif target like '%staff_driver_execution_status%' then
      needle:='and (public.can_view_all_regions() or a.region_id=(select p.region_id from public.profiles p where p.id=auth.uid()))';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,needle||' and public.company_can_access_order(a.order_id)');
      end if;
    elsif target like '%staff_no_order_advance_summary%' then
      needle:='and (target_region is null or c.region_id = target_region)';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,needle||' and public.company_matches(c.region_id,c.company_name) and public.company_can_access_driver(c.driver_id) and public.company_can_access_vehicle(c.vehicle_id)');
      end if;
    elsif target like '%monthly_shift%' then
      needle:='if not public.is_staff()';
      if position(needle in definition)>0 then
        definition:=replace(definition,needle,'if not public.company_can_access_driver(target_driver) then raise exception ''Company driver access required'' using errcode=''42501''; end if; '||needle);
      end if;
    end if;
    execute definition;
  end loop;
end;
$patch$;

commit;
