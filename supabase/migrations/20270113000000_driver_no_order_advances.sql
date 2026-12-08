begin;

set local lock_timeout = '3s';
set local statement_timeout = '30s';

create table public.driver_no_order_advances (
  id uuid primary key,
  driver_id uuid not null,
  region_id uuid not null references public.regions(id),
  vehicle_id uuid not null,
  service_date date not null,
  company_name text not null default '' check (char_length(company_name) <= 200),
  status text not null check (status in ('pending', 'approved', 'rejected', 'canceled')),
  version bigint not null default 1 check (version > 0),
  items jsonb not null check (jsonb_typeof(items) = 'array'),
  request_id uuid not null,
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id),
  review_note text not null default '',
  canceled_at timestamptz,
  canceled_by uuid references auth.users(id),
  cancel_note text not null default '',
  foreign key (driver_id, region_id) references public.drivers(id, region_id) on delete restrict,
  foreign key (vehicle_id, region_id) references public.vehicles(id, region_id) on delete restrict,
  unique (driver_id, request_id)
);

create unique index driver_no_order_advances_active_day_unique
  on public.driver_no_order_advances (driver_id, service_date, vehicle_id)
  where status <> 'canceled';
create index driver_no_order_advances_region_month_idx
  on public.driver_no_order_advances (region_id, service_date, status);
create index driver_no_order_advances_driver_month_idx
  on public.driver_no_order_advances (driver_id, service_date);
alter table public.driver_no_order_advances enable row level security;
revoke all on public.driver_no_order_advances from public, anon, authenticated;

create table public.driver_no_order_advance_events (
  id uuid primary key default gen_random_uuid(),
  claim_id uuid not null references public.driver_no_order_advances(id) on delete restrict,
  actor_id uuid references auth.users(id),
  occurred_at timestamptz not null default now(),
  snapshot jsonb not null
);
create index driver_no_order_advance_events_claim_idx
  on public.driver_no_order_advance_events (claim_id, occurred_at, id);
alter table public.driver_no_order_advance_events enable row level security;
revoke all on public.driver_no_order_advance_events from public, anon, authenticated;

create function public.record_driver_no_order_advance_event()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.driver_no_order_advance_events (claim_id, actor_id, snapshot)
  values (new.id, auth.uid(), to_jsonb(new));
  return new;
end;
$$;
create trigger driver_no_order_advance_event
  after insert or update on public.driver_no_order_advances
  for each row execute function public.record_driver_no_order_advance_event();

create function public.driver_no_order_advance_claim_json(c public.driver_no_order_advances)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id,
    'driverId', c.driver_id,
    'regionId', c.region_id,
    'vehicleId', c.vehicle_id,
    'serviceDate', c.service_date,
    'companyName', c.company_name,
    'status', c.status,
    'version', c.version,
    'items', c.items,
    'submittedAt', c.submitted_at,
    'reviewedAt', c.reviewed_at,
    'reviewNote', c.review_note,
    'canceledAt', c.canceled_at,
    'cancelNote', c.cancel_note
  );
$$;

create function public.driver_no_order_advance_data(target_month text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  identity record;
  first_day date;
  result jsonb;
begin
  select * into identity from public.driver_identity();
  if not found then raise exception 'Driver required' using errcode = '42501'; end if;
  if target_month is null or target_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'Invalid month' using errcode = '22023';
  end if;
  first_day := (target_month || '-01')::date;
  select jsonb_build_object(
    'vehicles', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', v.id, 'name', v.name, 'plate', v.plate, 'status', v.status
      ) order by v.name, v.plate, v.id)
      from public.vehicles v where v.region_id = identity.region_id
    ), '[]'::jsonb),
    'claims', coalesce((
      select jsonb_agg(public.driver_no_order_advance_claim_json(c) order by c.service_date, c.submitted_at)
      from public.driver_no_order_advances c
      where c.driver_id = identity.driver_id and c.region_id = identity.region_id
        and c.service_date >= first_day and c.service_date < (first_day + interval '1 month')::date
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

create function public.submit_driver_no_order_advance(
  target_claim uuid,
  target_date date,
  target_vehicle uuid,
  expected_version bigint,
  target_request uuid,
  target_items jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  identity record;
  vehicle_region uuid;
  driver_company text;
  c public.driver_no_order_advances;
  item jsonb;
  receipt_path text;
  item_id text;
begin
  select * into identity from public.driver_identity();
  if not found then raise exception 'Driver required' using errcode = '42501'; end if;
  perform 1 from public.driver_auth_links
    where driver_id = identity.driver_id and region_id = identity.region_id for update;
  select * into identity from public.driver_identity();
  if not found then raise exception 'Driver required' using errcode = '42501'; end if;
  if target_date is null or target_date > (now() at time zone 'Asia/Tokyo')::date then
    raise exception 'Invalid service date' using errcode = '22023';
  end if;
  if target_claim is null or target_vehicle is null or target_request is null
     or expected_version is null or expected_version < 0
     or jsonb_typeof(target_items) is distinct from 'array'
     or jsonb_array_length(target_items) not between 1 and 50 then
    raise exception 'Invalid advance submission' using errcode = '22023';
  end if;
  select v.region_id into vehicle_region
    from public.vehicles v where v.id = target_vehicle and v.region_id = identity.region_id for share;
  if not found then raise exception 'Vehicle outside driver region' using errcode = '42501'; end if;
  select d.company_name into driver_company
    from public.drivers d where d.id = identity.driver_id and d.region_id = identity.region_id;
  if not found then raise exception 'Driver outside region' using errcode = '42501'; end if;
  if exists (
    select 1 from jsonb_array_elements(target_items) as entry(value)
    where jsonb_typeof(entry.value) is distinct from 'object'
      or (entry.value->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or length(btrim(coalesce(entry.value->>'detail', ''))) not between 1 and 200
      or jsonb_typeof(entry.value->'amount') is distinct from 'number'
      or (entry.value->>'amount') !~ '^[1-9][0-9]*$'
      or case when (entry.value->>'amount') ~ '^[1-9][0-9]*$'
        then (entry.value->>'amount')::numeric > 99999999999999 else false end
      or (entry.value->>'receipt') is null
      or (entry.value - 'id' - 'detail' - 'amount' - 'receipt') <> '{}'::jsonb
  ) then raise exception 'Invalid advance item' using errcode = '22023'; end if;
  if (select count(distinct entry.value->>'id') from jsonb_array_elements(target_items) as entry(value))
       <> jsonb_array_length(target_items)
     or (select sum(case when (entry.value->>'amount') ~ '^[1-9][0-9]*$'
           then (entry.value->>'amount')::numeric else 0 end)
         from jsonb_array_elements(target_items) as entry(value))
       > 99999999999999 then
    raise exception 'Invalid advance totals' using errcode = '22023';
  end if;
  for item in select value from jsonb_array_elements(target_items) loop
    item_id := item->>'id';
    receipt_path := item->>'receipt';
    if receipt_path !~ ('^'||auth.uid()::text||'/'||target_date::text||'/'||target_claim::text||'/'||
       item_id||'/[0-9a-f-]{36}\.(jpg|png|webp)$')
       or not exists (
         select 1 from storage.objects
         where bucket_id = 'driver-no-order-advance-receipts' and name = receipt_path
       ) then
      raise exception 'Own uploaded receipt required' using errcode = '42501';
    end if;
    if exists (
      select 1 from public.driver_no_order_advances existing
      cross join lateral jsonb_array_elements(existing.items) saved(item)
      where existing.id <> target_claim and saved.item->>'receipt' = receipt_path
    ) then raise exception 'Receipt already used' using errcode = '22023'; end if;
  end loop;

  select * into c
    from public.driver_no_order_advances
    where driver_id = identity.driver_id and service_date = target_date and vehicle_id = target_vehicle
      and status <> 'canceled'
    for update;
  if c.id is not null and c.request_id = target_request then
    if c.id <> target_claim or c.items <> target_items or c.version <> expected_version + 1 then
      raise exception 'Request key payload changed' using errcode = '40001';
    end if;
    return public.driver_no_order_advance_claim_json(c);
  end if;
  if c.id is null then
    if expected_version <> 0 then raise exception 'Advance was changed' using errcode = '40001'; end if;
    insert into public.driver_no_order_advances (
      id, driver_id, region_id, vehicle_id, service_date, company_name, status, items, request_id
    ) values (
      target_claim, identity.driver_id, identity.region_id, target_vehicle, target_date,
      coalesce(driver_company, ''), 'pending', target_items, target_request
    ) returning * into c;
  else
    if c.id <> target_claim or c.version <> expected_version or c.status <> 'rejected' then
      raise exception 'Advance already submitted or changed' using errcode = '40001';
    end if;
    update public.driver_no_order_advances
      set version = version + 1, status = 'pending', items = target_items, request_id = target_request,
          company_name = coalesce(driver_company, ''), submitted_at = now(),
          reviewed_at = null, reviewed_by = null, review_note = ''
      where id = c.id returning * into c;
  end if;
  return public.driver_no_order_advance_claim_json(c);
end;
$$;

create function public.admin_driver_no_order_advances(
  target_month text,
  target_region uuid default null,
  target_date date default null,
  target_driver uuid default null,
  target_vehicle uuid default null,
  target_status text default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  first_day date;
  result jsonb;
begin
  if not public.is_admin() then raise exception 'Admin required' using errcode = '42501'; end if;
  if target_month is null or target_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
     or (target_status is not null and target_status not in ('pending', 'approved', 'rejected', 'canceled'))
     or (target_date is not null and to_char(target_date, 'YYYY-MM') <> target_month) then
    raise exception 'Invalid filters' using errcode = '22023';
  end if;
  first_day := (target_month || '-01')::date;
  select coalesce(jsonb_agg(
    public.driver_no_order_advance_claim_json(c) ||
      jsonb_build_object(
        'driverName', d.name,
        'vehicleName', v.name,
        'vehiclePlate', v.plate,
        'events', coalesce((
          select jsonb_agg(jsonb_build_object(
            'occurredAt', e.occurred_at, 'actorId', e.actor_id, 'snapshot', e.snapshot
          ) order by e.occurred_at, e.id)
          from public.driver_no_order_advance_events e where e.claim_id = c.id
        ), '[]'::jsonb)
      ) order by c.service_date desc, c.submitted_at desc
  ), '[]'::jsonb) into result
  from public.driver_no_order_advances c
  join public.drivers d on d.id = c.driver_id and d.region_id = c.region_id
  join public.vehicles v on v.id = c.vehicle_id and v.region_id = c.region_id
  where c.service_date >= first_day and c.service_date < (first_day + interval '1 month')::date
    and (target_region is null or c.region_id = target_region)
    and (target_date is null or c.service_date = target_date)
    and (target_driver is null or c.driver_id = target_driver)
    and (target_vehicle is null or c.vehicle_id = target_vehicle)
    and (target_status is null or c.status = target_status);
  return result;
end;
$$;

create function public.staff_no_order_advance_summary(target_month text, target_region uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  first_day date;
  actor_region uuid;
  result jsonb;
begin
  if not public.is_staff() then raise exception 'Staff required' using errcode = '42501'; end if;
  if target_month is null or target_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'Invalid month' using errcode = '22023';
  end if;
  select p.region_id into actor_region from public.profiles p where p.id = auth.uid();
  if not public.is_admin() and (actor_region is null or target_region is distinct from actor_region) then
    raise exception 'Region access required' using errcode = '42501';
  end if;
  first_day := (target_month || '-01')::date;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id::text || ':' || (item.value->>'id'),
    'claimId', c.id,
    'regionId', c.region_id,
    'driverId', c.driver_id,
    'driverName', d.name,
    'companyName', c.company_name,
    'vehicleId', c.vehicle_id,
    'vehicleName', v.name,
    'vehiclePlate', v.plate,
    'serviceDate', c.service_date,
    'detail', item.value->>'detail',
    'amount', (item.value->>'amount')::bigint
  ) order by c.service_date, d.name, c.id, item.value->>'id'), '[]'::jsonb) into result
  from public.driver_no_order_advances c
  join public.drivers d on d.id = c.driver_id and d.region_id = c.region_id
  join public.vehicles v on v.id = c.vehicle_id and v.region_id = c.region_id
  cross join lateral jsonb_array_elements(c.items) item(value)
  where c.status = 'approved' and c.service_date >= first_day
    and c.service_date < (first_day + interval '1 month')::date
    and (target_region is null or c.region_id = target_region);
  return result;
end;
$$;

create function public.review_driver_no_order_advance(
  target_claim uuid, expected_version bigint, decision text, note text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.driver_no_order_advances;
begin
  if not public.is_admin() then raise exception 'Admin required' using errcode = '42501'; end if;
  select * into c from public.driver_no_order_advances where id = target_claim for update;
  if not found or c.version is distinct from expected_version or c.status <> 'pending' then
    raise exception 'Pending advance changed' using errcode = '40001';
  end if;
  if decision not in ('approved', 'rejected') or note is null or length(note) > 500
     or (decision = 'rejected' and length(btrim(note)) = 0) then
    raise exception 'Invalid review' using errcode = '22023';
  end if;
  update public.driver_no_order_advances
    set version = version + 1, status = decision, review_note = btrim(note),
        reviewed_at = now(), reviewed_by = auth.uid()
    where id = c.id returning * into c;
  return public.driver_no_order_advance_claim_json(c);
end;
$$;

create function public.cancel_driver_no_order_advance(
  target_claim uuid, expected_version bigint, note text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.driver_no_order_advances;
begin
  if not public.is_admin() then raise exception 'Admin required' using errcode = '42501'; end if;
  select * into c from public.driver_no_order_advances where id = target_claim for update;
  if not found or c.version is distinct from expected_version or c.status <> 'approved' then
    raise exception 'Approved advance changed' using errcode = '40001';
  end if;
  if note is null or length(btrim(note)) = 0 or length(note) > 500 then
    raise exception 'Cancellation reason required' using errcode = '22023';
  end if;
  update public.driver_no_order_advances
    set version = version + 1, status = 'canceled', cancel_note = btrim(note),
        canceled_at = now(), canceled_by = auth.uid()
    where id = c.id returning * into c;
  return public.driver_no_order_advance_claim_json(c);
end;
$$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('driver-no-order-advance-receipts', 'driver-no-order-advance-receipts', false, 5242880,
  array['image/jpeg', 'image/png', 'image/webp']);

create function public.can_access_driver_no_order_advance_receipt(path text, writing boolean)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  identity record;
  day date;
  claim_id uuid;
begin
  if path is null or path !~ '^[0-9a-f-]{36}/[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp)$' then
    return false;
  end if;
  if not writing and public.is_admin() then return true; end if;
  select * into identity from public.driver_identity();
  if not found or split_part(path, '/', 1) <> auth.uid()::text then return false; end if;
  begin
    day := split_part(path, '/', 2)::date;
    claim_id := split_part(path, '/', 3)::uuid;
  exception when datetime_field_overflow or invalid_datetime_format or invalid_text_representation then
    return false;
  end;
  if writing then
    return day <= (now() at time zone 'Asia/Tokyo')::date and not exists (
      select 1 from public.driver_no_order_advances c
      where c.id = claim_id and (c.driver_id <> identity.driver_id or c.service_date <> day or c.status <> 'rejected')
    );
  end if;
  return exists (
    select 1 from public.driver_no_order_advances c
    where c.id = claim_id and c.driver_id = identity.driver_id and c.region_id = identity.region_id
      and c.service_date = day
      and (
        exists (select 1 from jsonb_array_elements(c.items) item where item->>'receipt' = path)
        or exists (
          select 1 from public.driver_no_order_advance_events e
          cross join lateral jsonb_array_elements(e.snapshot->'items') item
          where e.claim_id = c.id and item->>'receipt' = path
        )
      )
  );
end;
$$;
create policy driver_no_order_advance_receipt_insert
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'driver-no-order-advance-receipts'
    and public.can_access_driver_no_order_advance_receipt(name, true)
  );
create policy driver_no_order_advance_receipt_select
  on storage.objects for select to authenticated
  using (
    bucket_id = 'driver-no-order-advance-receipts'
    and public.can_access_driver_no_order_advance_receipt(name, false)
  );

revoke all on function public.record_driver_no_order_advance_event(),
  public.driver_no_order_advance_claim_json(public.driver_no_order_advances),
  public.can_access_driver_no_order_advance_receipt(text, boolean) from public, anon, authenticated;
revoke all on function public.driver_no_order_advance_data(text),
  public.submit_driver_no_order_advance(uuid, date, uuid, bigint, uuid, jsonb),
  public.admin_driver_no_order_advances(text, uuid, date, uuid, uuid, text),
  public.staff_no_order_advance_summary(text, uuid),
  public.review_driver_no_order_advance(uuid, bigint, text, text),
  public.cancel_driver_no_order_advance(uuid, bigint, text) from public, anon;
grant execute on function public.driver_no_order_advance_data(text),
  public.submit_driver_no_order_advance(uuid, date, uuid, bigint, uuid, jsonb),
  public.admin_driver_no_order_advances(text, uuid, date, uuid, uuid, text),
  public.staff_no_order_advance_summary(text, uuid),
  public.review_driver_no_order_advance(uuid, bigint, text, text),
  public.cancel_driver_no_order_advance(uuid, bigint, text),
  public.can_access_driver_no_order_advance_receipt(text, boolean) to authenticated;

commit;
