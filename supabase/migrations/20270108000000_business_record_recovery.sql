begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

alter table public.audit_logs
  add column recovery_id uuid,
  add column recovery_expires_at timestamptz,
  add column restored_from_log_id uuid references public.audit_logs(id) on delete restrict;
alter table public.audit_logs drop constraint audit_logs_action_check;
alter table public.audit_logs
  add constraint audit_logs_action_check check (action in ('INSERT', 'UPDATE', 'DELETE', 'RESTORE'));
create unique index audit_logs_restore_source_idx
  on public.audit_logs (restored_from_log_id)
  where action = 'RESTORE' and restored_from_log_id is not null;

create table public.business_recovery_snapshots (
  recovery_id uuid primary key,
  root_table text not null,
  root_record_id uuid not null,
  payload jsonb not null,
  receipt_paths jsonb not null default '[]'::jsonb check (jsonb_typeof(receipt_paths) = 'array'),
  expires_at timestamptz not null,
  restored_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  transaction_id bigint not null default txid_current(),
  check (jsonb_typeof(payload) = 'object')
);
create index business_recovery_expiry_idx
  on public.business_recovery_snapshots (expires_at);
create index business_recovery_transaction_record_idx
  on public.business_recovery_snapshots (transaction_id, root_table, root_record_id);
alter table public.business_recovery_snapshots enable row level security;
revoke all on public.business_recovery_snapshots from public, anon, authenticated;
grant select, delete on public.business_recovery_snapshots to service_role;

create function public.capture_business_recovery()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_recovery_id uuid;
  v_record_id uuid;
begin
  v_record_id := coalesce((to_jsonb(old) ->> 'id')::uuid, (to_jsonb(old) ->> 'order_id')::uuid);
  if tg_table_name = 'orders' then
    v_recovery_id := nullif(current_setting('app.business_recovery_id', true), '')::uuid;
    if v_recovery_id is null then
      raise exception 'Delete orders through delete_orders_with_related_data'
        using errcode = '42501';
    end if;
    if not exists (
      select 1 from public.business_recovery_snapshots where recovery_id = v_recovery_id
    ) then
      raise exception 'Recovery snapshot is missing' using errcode = 'P0002';
    end if;
  else
    v_recovery_id := gen_random_uuid();
    insert into public.business_recovery_snapshots (
      recovery_id, root_table, root_record_id, payload, expires_at
    ) values (
      v_recovery_id, tg_table_name, v_record_id,
      jsonb_build_object('rows', jsonb_build_object(tg_table_name, jsonb_build_array(to_jsonb(old)))),
      clock_timestamp() + interval '24 hours'
    );
  end if;
  return old;
end;
$$;

create or replace function public.record_admin_order_advance_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  actor_name text;
  driver_name text;
  row_data public.admin_order_advance_items;
begin
  if nullif(current_setting('app.business_restore_in_progress', true), '') = 'true' then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  row_data := case when tg_op = 'DELETE' then old else new end;
  select coalesce(nullif(profile.full_name, ''), nullif(profile.email, ''), '未知账号')
    into actor_name from public.profiles profile where profile.id = actor;
  select coalesce(
    nullif(order_row.finance_by_date -> row_data.service_date::text ->> 'driver', ''),
    order_row.driver,
    ''
  ) into driver_name from public.orders order_row where order_row.id = row_data.order_id;
  insert into public.admin_order_advance_events (
    order_id, service_date, actor_id, actor_label, driver_label, before_snapshot, after_snapshot
  ) values (
    row_data.order_id, row_data.service_date, actor, coalesce(actor_name, '未知账号'),
    coalesce(driver_name, ''),
    case when tg_op = 'INSERT' then null else to_jsonb(old) end,
    case when tg_op = 'DELETE' then null else to_jsonb(new) end
  );
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create or replace function public.record_business_audit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_before jsonb;
  v_after jsonb;
  v_record jsonb;
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_time timestamptz := clock_timestamp();
  v_region uuid;
  v_label text;
  v_action text := tg_op;
  v_recovery_id uuid;
  v_recovery_expires_at timestamptz;
  v_restored_from_log_id uuid;
begin
  if tg_op <> 'INSERT' then
    v_before := public.audit_business_snapshot(to_jsonb(old));
  end if;
  if tg_op <> 'DELETE' then
    v_after := public.audit_business_snapshot(to_jsonb(new));
  end if;
  if tg_op = 'UPDATE' and v_before = v_after then
    new.last_operation := old.last_operation;
    return new;
  end if;

  select coalesce(nullif(full_name, ''), email) into v_actor_name
    from public.profiles where id = v_actor;
  v_actor_name := coalesce(v_actor_name, '系统/数据库操作');
  if tg_when = 'BEFORE' then
    new.last_operation := jsonb_build_object(
      'actorId', v_actor, 'actorName', v_actor_name, 'at', v_time
    );
    return new;
  end if;
  if tg_op <> 'DELETE' then
    v_time := (new.last_operation ->> 'at')::timestamptz;
  end if;

  if tg_op = 'DELETE' then
    v_recovery_id := coalesce(
      (
        select recovery_id
        from public.business_recovery_snapshots
        where transaction_id = txid_current()
          and root_table = tg_table_name
          and root_record_id = coalesce(
            (to_jsonb(old) ->> 'id')::uuid,
            (to_jsonb(old) ->> 'order_id')::uuid
          )
        order by created_at desc
        limit 1
      ),
      nullif(current_setting('app.business_recovery_id', true), '')::uuid
    );
  else
    v_recovery_id := nullif(current_setting('app.business_recovery_id', true), '')::uuid;
  end if;
  v_restored_from_log_id := nullif(
    current_setting('app.business_restored_from_log_id', true), ''
  )::uuid;
  if tg_op = 'INSERT' and v_restored_from_log_id is not null then
    if not public.is_admin() then
      raise exception 'Administrator required to restore business records' using errcode = '42501';
    end if;
    v_action := 'RESTORE';
  end if;

  v_record := coalesce(v_after, v_before);
  v_region := (v_record ->> 'region_id')::uuid;
  if tg_table_name = 'invoice_numbers' then
    select region_id into v_region from public.companies
      where id = (v_record ->> 'company_id')::uuid;
    v_label := 'INV-' || lpad(v_record ->> 'serial_number',
      greatest(6, length(v_record ->> 'serial_number')), '0');
  else
    v_label := coalesce(nullif(v_record ->> 'customer', ''),
      nullif(v_record ->> 'name', ''), nullif(v_record ->> 'company_name', ''),
      v_record ->> 'vehicle_id', v_record ->> 'id');
  end if;
  if v_recovery_id is not null then
    select expires_at into v_recovery_expires_at
      from public.business_recovery_snapshots where recovery_id = v_recovery_id;
  end if;

  insert into public.audit_logs (
    occurred_at, actor_id, actor_name, region_id, table_name, record_id,
    record_label, action, before_data, after_data, recovery_id,
    recovery_expires_at, restored_from_log_id
  ) values (
    v_time, v_actor, v_actor_name, v_region, tg_table_name,
    coalesce(v_record ->> 'id', v_record ->> 'order_id')::uuid,
    v_label, v_action, v_before, v_after, v_recovery_id,
    v_recovery_expires_at, v_restored_from_log_id
  );

  if tg_op = 'DELETE' then
    perform set_config('app.business_recovery_id', '', true);
    return old;
  end if;
  if v_action = 'RESTORE' then
    perform set_config('app.business_recovery_id', '', true);
    perform set_config('app.business_restored_from_log_id', '', true);
  end if;
  return new;
end;
$$;

do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'orders', 'drivers', 'vehicles', 'order_sources', 'companies',
    'vehicle_monthly_finances', 'balance_expense_items', 'driver_wage_items',
    'invoice_numbers'
  ] loop
    execute format(
      'create trigger business_recovery_capture before delete on public.%I
       for each row execute function public.capture_business_recovery()', v_table
    );
  end loop;
end;
$$;

create function public.insert_business_recovery_rows(p_table text, p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row jsonb;
begin
  if p_table not in (
    'orders', 'drivers', 'vehicles', 'order_sources', 'companies',
    'vehicle_monthly_finances', 'balance_expense_items', 'driver_wage_items',
    'invoice_numbers', 'driver_assignments', 'driver_historical_finance_links',
    'driver_daily_reports', 'driver_daily_fuel', 'driver_finance_claims',
    'driver_assignment_events', 'driver_report_events',
    'driver_daily_fuel_events', 'driver_finance_events',
    'admin_order_advance_items', 'admin_order_advance_events'
  ) or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Unsupported recovery payload' using errcode = '22023';
  end if;
  for v_row in select value from jsonb_array_elements(p_rows)
  loop
    execute format(
      'insert into public.%I select (jsonb_populate_record(null::public.%I, $1)).*',
      p_table, p_table
    ) using v_row;
  end loop;
end;
$$;

create function public.restore_business_record(p_audit_log_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source public.audit_logs%rowtype;
  v_snapshot public.business_recovery_snapshots%rowtype;
  v_payload jsonb;
  v_recovery_id uuid;
  v_table text;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  if p_audit_log_id is null then
    raise exception 'Delete log ID required' using errcode = '22023';
  end if;
  select * into v_source from public.audit_logs
    where id = p_audit_log_id for update;
  if not found or v_source.action <> 'DELETE' then
    raise exception 'Delete record not found' using errcode = 'P0002';
  end if;
  if v_source.occurred_at <= clock_timestamp() - interval '24 hours' then
    raise exception 'Recovery window has expired' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.audit_logs
    where action = 'RESTORE' and restored_from_log_id = v_source.id
  ) then
    raise exception 'Record has already been restored' using errcode = '23505';
  end if;

  if v_source.recovery_id is not null then
    select * into v_snapshot from public.business_recovery_snapshots
      where recovery_id = v_source.recovery_id for update;
    if not found or v_snapshot.expires_at <= clock_timestamp() then
      raise exception 'Recovery snapshot is unavailable or expired' using errcode = '22023';
    end if;
    if v_snapshot.restored_at is not null then
      raise exception 'Record has already been restored' using errcode = '23505';
    end if;
    v_payload := v_snapshot.payload;
    v_recovery_id := v_snapshot.recovery_id;
  else
    if v_source.table_name in ('orders', 'companies') or v_source.before_data is null then
      raise exception 'This historical deletion does not contain a complete recovery snapshot'
        using errcode = '22023';
    end if;
    v_recovery_id := gen_random_uuid();
    v_payload := jsonb_build_object(
      'rows', jsonb_build_object(v_source.table_name, jsonb_build_array(v_source.before_data))
    );
    insert into public.business_recovery_snapshots (
      recovery_id, root_table, root_record_id, payload, expires_at, restored_at
    ) values (
      v_recovery_id, v_source.table_name, v_source.record_id, v_payload,
      v_source.occurred_at + interval '24 hours', clock_timestamp()
    );
  end if;
  if v_source.recovery_id is not null and (
    v_snapshot.root_table is distinct from v_source.table_name
    or v_snapshot.root_record_id is distinct from v_source.record_id
  ) then
    raise exception 'Recovery snapshot does not match the deleted record' using errcode = '22023';
  end if;

  perform set_config('app.business_recovery_id', v_recovery_id::text, true);
  perform set_config('app.business_restored_from_log_id', v_source.id::text, true);
  perform set_config('app.business_restore_in_progress', 'true', true);
  if v_source.table_name = 'orders' then
    foreach v_table in array array[
      'orders', 'admin_order_advance_items', 'admin_order_advance_events',
      'driver_assignments', 'driver_historical_finance_links',
      'driver_daily_reports', 'driver_daily_fuel', 'driver_finance_claims',
      'driver_assignment_events', 'driver_report_events',
      'driver_daily_fuel_events', 'driver_finance_events'
    ] loop
      perform public.insert_business_recovery_rows(v_table, coalesce(v_payload -> v_table, '[]'::jsonb));
    end loop;
  else
    perform public.insert_business_recovery_rows(
      v_source.table_name, coalesce(v_payload -> 'rows' -> v_source.table_name, '[]'::jsonb)
    );
  end if;
  perform set_config('app.business_restore_in_progress', '', true);
  if v_source.recovery_id is not null then
    update public.business_recovery_snapshots
      set restored_at = clock_timestamp()
      where recovery_id = v_recovery_id;
  end if;
  return jsonb_build_object(
    'recordId', v_source.record_id,
    'tableName', v_source.table_name,
    'restoredFromLogId', v_source.id
  );
end;
$$;

create function public.business_recovery_ready()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select true;
$$;

create function public.active_business_receipt_paths()
returns table(bucket text, path text)
language sql
stable
security definer
set search_path = ''
as $$
  select distinct 'driver-finance-receipts'::text, receipt.path
  from public.driver_finance_claims claim
  cross join lateral jsonb_array_elements(coalesce(claim.expenses, '[]'::jsonb)) expense(item)
  cross join lateral jsonb_array_elements_text(
    coalesce(expense.item -> 'receipts', '[]'::jsonb)
  ) receipt(path)
  union
  select distinct 'driver-finance-receipts'::text, receipt.path
  from public.admin_order_advance_items item
  cross join lateral jsonb_array_elements_text(item.receipts) receipt(path)
  union
  select distinct 'driver-fuel-receipts'::text, receipt.path
  from public.driver_daily_fuel fuel
  cross join lateral jsonb_array_elements_text(
    coalesce(fuel.receipts, '[]'::jsonb)
  ) receipt(path);
$$;

create or replace function public.delete_orders_with_related_data(target_order_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_region uuid;
  order_ids uuid[];
  v_order_id uuid;
  recovery_id uuid;
  assignment_ids uuid[];
  historical_link_ids uuid[];
  report_ids uuid[];
  payload jsonb;
  receipt_paths jsonb;
begin
  if auth.uid() is null or target_order_ids is null or cardinality(target_order_ids) = 0 then
    raise exception 'Authenticated user and order IDs required' using errcode = '22023';
  end if;
  select array_agg(distinct target_order_id order by target_order_id)
    into order_ids from unnest(target_order_ids) as requested(target_order_id);
  if cardinality(order_ids) <> cardinality(target_order_ids) then
    raise exception 'Duplicate order IDs are not allowed' using errcode = '22023';
  end if;

  select region_id into actor_region from public.profiles where id = auth.uid();
  if not found then
    raise exception 'Staff profile required' using errcode = '42501';
  end if;
  if not public.is_admin() and exists (
    select 1 from public.orders
    where id = any(order_ids) and region_id is distinct from actor_region
  ) then
    raise exception 'Order deletion denied for another region' using errcode = '42501';
  end if;
  perform 1 from public.orders where id = any(order_ids) order by id for update;
  if (select count(*) from public.orders where id = any(order_ids)) <> cardinality(order_ids) then
    raise exception 'One or more orders no longer exist' using errcode = 'P0002';
  end if;

  foreach v_order_id in array order_ids
  loop
    perform 1 from public.driver_assignments a where a.order_id = v_order_id order by a.id for update;
    perform 1 from public.driver_historical_finance_links
      where driver_historical_finance_links.order_id = v_order_id
      order by driver_historical_finance_links.id for update;
    select coalesce(array_agg(id), '{}'::uuid[]) into assignment_ids
      from public.driver_assignments where driver_assignments.order_id = v_order_id;
    select coalesce(array_agg(id), '{}'::uuid[]) into historical_link_ids
      from public.driver_historical_finance_links
      where driver_historical_finance_links.order_id = v_order_id;
    select coalesce(array_agg(id), '{}'::uuid[]) into report_ids
      from public.driver_daily_reports
      where header ->> 'assignmentId' = any (
        select assignment_id::text from unnest(assignment_ids) as linked(assignment_id)
      );

    select jsonb_build_object(
      'orders', jsonb_build_array(to_jsonb(o)),
      'driver_assignments', coalesce((
        select jsonb_agg(to_jsonb(a)) from public.driver_assignments a where a.id = any(assignment_ids)
      ), '[]'::jsonb),
      'driver_historical_finance_links', coalesce((
        select jsonb_agg(to_jsonb(h)) from public.driver_historical_finance_links h
          where h.id = any(historical_link_ids)
      ), '[]'::jsonb),
      'driver_daily_reports', coalesce((
        select jsonb_agg(to_jsonb(r)) from public.driver_daily_reports r where r.id = any(report_ids)
      ), '[]'::jsonb),
      'admin_order_advance_items', coalesce((
        select jsonb_agg(to_jsonb(item)) from public.admin_order_advance_items item
          where item.order_id = v_order_id
      ), '[]'::jsonb),
      'admin_order_advance_events', coalesce((
        select jsonb_agg(to_jsonb(event_row)) from public.admin_order_advance_events event_row
          where event_row.order_id = v_order_id
      ), '[]'::jsonb),
      'driver_daily_fuel', coalesce((
        select jsonb_agg(to_jsonb(f)) from public.driver_daily_fuel f
          where f.assignment_id = any(assignment_ids)
      ), '[]'::jsonb),
      'driver_finance_claims', coalesce((
        select jsonb_agg(to_jsonb(c)) from public.driver_finance_claims c
          where c.assignment_id = any(assignment_ids)
            or c.historical_link_id = any(historical_link_ids)
      ), '[]'::jsonb),
      'driver_assignment_events', coalesce((
        select jsonb_agg(to_jsonb(e)) from public.driver_assignment_events e
          where e.assignment_id = any(assignment_ids)
      ), '[]'::jsonb),
      'driver_report_events', coalesce((
        select jsonb_agg(to_jsonb(e)) from public.driver_report_events e
          where e.report_id = any(report_ids)
      ), '[]'::jsonb),
      'driver_daily_fuel_events', coalesce((
        select jsonb_agg(to_jsonb(e)) from public.driver_daily_fuel_events e
          where e.fuel_id in (
            select f.id from public.driver_daily_fuel f where f.assignment_id = any(assignment_ids)
          )
      ), '[]'::jsonb),
      'driver_finance_events', coalesce((
        select jsonb_agg(to_jsonb(e)) from public.driver_finance_events e
          where e.assignment_id = any(assignment_ids)
            or e.historical_link_id = any(historical_link_ids)
      ), '[]'::jsonb)
    ) into payload from public.orders o where o.id = v_order_id;

    select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'path', path)), '[]'::jsonb)
      into receipt_paths
      from (
        select distinct 'driver-finance-receipts'::text as bucket, receipt.path
        from public.admin_order_advance_items item
        cross join lateral jsonb_array_elements_text(item.receipts) receipt(path)
        where item.order_id = v_order_id
        union
        select distinct 'driver-finance-receipts'::text as bucket, receipt.path
        from public.driver_finance_claims claim
        cross join lateral jsonb_array_elements(coalesce(claim.expenses, '[]'::jsonb)) expense(item)
        cross join lateral jsonb_array_elements_text(
          coalesce(expense.item -> 'receipts', '[]'::jsonb)
        ) receipt(path)
        where claim.assignment_id = any(assignment_ids)
          or claim.historical_link_id = any(historical_link_ids)
        union
        select distinct 'driver-fuel-receipts'::text as bucket, receipt.path
        from public.driver_daily_fuel fuel
        cross join lateral jsonb_array_elements_text(coalesce(fuel.receipts, '[]'::jsonb)) receipt(path)
        where fuel.assignment_id = any(assignment_ids)
      ) linked_receipts;

    recovery_id := gen_random_uuid();
    insert into public.business_recovery_snapshots (
      recovery_id, root_table, root_record_id, payload, receipt_paths, expires_at
    ) values (
      recovery_id, 'orders', v_order_id, payload, receipt_paths, clock_timestamp() + interval '24 hours'
    );
    perform set_config('app.business_recovery_id', recovery_id::text, true);

    delete from public.driver_report_events where report_id = any(report_ids);
    delete from public.driver_daily_reports where id = any(report_ids);
    delete from public.driver_daily_fuel_events
      where fuel_id in (
        select id from public.driver_daily_fuel where assignment_id = any(assignment_ids)
      );
    delete from public.driver_daily_fuel where assignment_id = any(assignment_ids);
    delete from public.driver_finance_events
      where assignment_id = any(assignment_ids) or historical_link_id = any(historical_link_ids);
    delete from public.driver_finance_claims
      where assignment_id = any(assignment_ids) or historical_link_id = any(historical_link_ids);
    delete from public.driver_assignment_events where assignment_id = any(assignment_ids);
    delete from public.driver_assignments where id = any(assignment_ids);
    delete from public.driver_historical_finance_links where id = any(historical_link_ids);
    delete from public.admin_order_advance_items where order_id = v_order_id;
    delete from public.admin_order_advance_events where order_id = v_order_id;
    delete from public.orders where id = v_order_id;
  end loop;

  return jsonb_build_object('deletedOrderIds', to_jsonb(order_ids));
end;
$$;

revoke all on function public.capture_business_recovery() from public, anon, authenticated;
revoke all on function public.insert_business_recovery_rows(text, jsonb) from public, anon, authenticated;
revoke all on function public.restore_business_record(uuid) from public, anon;
grant execute on function public.restore_business_record(uuid) to authenticated;
revoke all on function public.business_recovery_ready() from public, anon;
grant execute on function public.business_recovery_ready() to authenticated;
revoke all on function public.active_business_receipt_paths() from public, anon, authenticated;
grant execute on function public.active_business_receipt_paths() to service_role;
revoke all on function public.delete_orders_with_related_data(uuid[]) from public, anon;
grant execute on function public.delete_orders_with_related_data(uuid[]) to authenticated;

commit;
