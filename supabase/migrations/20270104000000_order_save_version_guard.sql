begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

create function public.save_orders_if_unchanged(entries jsonb) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  entry jsonb;
  incoming public.orders;
  existing public.orders;
  result jsonb := '[]'::jsonb;
  saved public.orders;
begin
  if jsonb_typeof(entries) is distinct from 'array' or jsonb_array_length(entries) > 500 then
    raise exception 'Invalid order batch' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(entries) e
    group by e->'row'->>'id' having count(*) > 1
  ) then raise exception 'Duplicate order' using errcode = '22023'; end if;

  for entry in select value from jsonb_array_elements(entries) order by value->'row'->>'id' loop
    if jsonb_typeof(entry->'row') is distinct from 'object'
      or jsonb_typeof(entry->'exists') is distinct from 'boolean'
      or not (entry ? 'version') or not (entry->'row' ? 'id') then
      raise exception 'Invalid order entry' using errcode = '22023';
    end if;
    incoming := jsonb_populate_record(null::public.orders, entry->'row');
    select * into existing from public.orders where id = incoming.id for update;
    if (entry->>'exists')::boolean then
      if not found or existing.last_operation is distinct from nullif(entry->'version', 'null'::jsonb) then
        raise exception 'Order changed since editing' using errcode = 'PT409';
      end if;
      update public.orders set
        region_id = incoming.region_id, import_batch_id = incoming.import_batch_id,
        import_batch_index = incoming.import_batch_index, split_group_id = incoming.split_group_id,
        vehicle = incoming.vehicle, vehicle_plate = incoming.vehicle_plate, date = incoming.date,
        end_date = incoming.end_date, off_dates = incoming.off_dates, customer = incoming.customer,
        phone = incoming.phone, pickup = incoming.pickup, destination = incoming.destination,
        flight_number = incoming.flight_number, time = incoming.time, status = incoming.status,
        notes = incoming.notes, driver = incoming.driver, order_source = incoming.order_source,
        company = incoming.company, sales_rep = incoming.sales_rep, order_price = incoming.order_price,
        accounting_status = incoming.accounting_status, invoice_status = incoming.invoice_status,
        invoice_sent_date = incoming.invoice_sent_date, deposit_method = incoming.deposit_method,
        deposit_date = incoming.deposit_date, accounting_assignee = incoming.accounting_assignee,
        finance_note = incoming.finance_note, finance_by_date = incoming.finance_by_date
      where id = incoming.id returning * into saved;
      if not found then raise exception 'Order unavailable' using errcode = '42501'; end if;
    else
      if found or entry->'version' <> 'null'::jsonb then
        raise exception 'Order already exists' using errcode = 'PT409';
      end if;
      begin
        insert into public.orders (
          id, region_id, import_batch_id, import_batch_index, split_group_id, vehicle, vehicle_plate,
          date, end_date, off_dates, customer, phone, pickup, destination, flight_number, time,
          status, notes, driver, order_source, company, sales_rep, order_price, accounting_status,
          invoice_status, invoice_sent_date, deposit_method, deposit_date, accounting_assignee,
          finance_note, finance_by_date
        ) values (
          incoming.id, incoming.region_id, incoming.import_batch_id, incoming.import_batch_index,
          incoming.split_group_id, incoming.vehicle, incoming.vehicle_plate, incoming.date, incoming.end_date,
          incoming.off_dates, incoming.customer, incoming.phone, incoming.pickup, incoming.destination,
          incoming.flight_number, incoming.time, incoming.status, incoming.notes, incoming.driver,
          incoming.order_source, incoming.company, incoming.sales_rep, incoming.order_price,
          incoming.accounting_status, incoming.invoice_status, incoming.invoice_sent_date,
          incoming.deposit_method, incoming.deposit_date, incoming.accounting_assignee,
          incoming.finance_note, incoming.finance_by_date
        ) returning * into saved;
      exception when unique_violation then
        raise exception 'Order already exists or conflicts with another order' using errcode = 'PT409';
      end;
    end if;
    result := result || jsonb_build_array(jsonb_build_object('id', saved.id, 'last_operation', saved.last_operation));
  end loop;
  return result;
end;
$$;
revoke all on function public.save_orders_if_unchanged(jsonb) from public, anon;
grant execute on function public.save_orders_if_unchanged(jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
