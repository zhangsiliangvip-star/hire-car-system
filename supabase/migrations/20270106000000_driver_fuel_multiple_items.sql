begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

alter table public.driver_daily_fuel drop constraint driver_daily_fuel_driver_id_service_date_key;
alter table public.driver_daily_fuel add column first_submitted_at timestamptz;
create index driver_daily_fuel_events_fuel_time_idx on public.driver_daily_fuel_events(fuel_id,occurred_at);

create table public.driver_fuel_requests (
 driver_id uuid not null,
 request_id uuid not null,
 payload jsonb not null,
 fuel_id uuid not null references public.driver_daily_fuel(id) on delete cascade,
 result_version bigint not null,
 primary key(driver_id,request_id)
);
alter table public.driver_fuel_requests enable row level security;
revoke all on public.driver_fuel_requests from public,anon,authenticated;

create or replace function public.driver_daily_fuel_json(f public.driver_daily_fuel)
returns jsonb language sql stable set search_path='' as $$
 select jsonb_build_object('id',f.id,'date',f.service_date,'assignmentId',f.assignment_id,'version',f.version,'status',f.status,
 'amount',f.amount,'receipts',f.receipts,'reviewNote',f.review_note,'legacyUnverified',f.legacy_unverified,
 'firstSubmittedAt',coalesce(f.first_submitted_at,
  (select min(e.occurred_at) from public.driver_daily_fuel_events e where e.fuel_id=f.id)));
$$;

create function public.submit_driver_fuel_item(target_date date,target_assignment uuid,target_fuel uuid,
 expected_version bigint,target_request uuid,amount bigint,receipts jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 identity record; a public.driver_assignments; o public.orders; f public.driver_daily_fuel;
 request public.driver_fuel_requests; receipt jsonb; path text; day_finance jsonb;
 booked numeric; accounted numeric; revised numeric; payload jsonb; first_submission timestamptz;
begin
 select * into identity from public.driver_identity();
 if not found then raise exception 'Driver required' using errcode='42501'; end if;
 perform 1 from public.driver_auth_links where driver_id=identity.driver_id for update;
 select * into identity from public.driver_identity();
 if not found then raise exception 'Driver required' using errcode='42501'; end if;
 select ord.* into o from public.orders ord join public.driver_assignments x on x.order_id=ord.id
  where x.id=target_assignment for update of ord;
 select * into a from public.driver_assignments where id=target_assignment
  and driver_id=identity.driver_id and region_id=identity.region_id for share;
 if a.id is null or o.id is null or o.region_id<>identity.region_id or a.status='revoked'
  or a.service_date is distinct from target_date or o.status='キャンセル'
  or target_date>(clock_timestamp() at time zone 'Asia/Tokyo')::date
  or target_date<o.date or target_date>o.end_date or target_date=any(o.off_dates) then
  raise exception 'Active own fuel day required' using errcode='42501'; end if;
 if target_date < date '2026-12-01' then
  raise exception 'Fuel for service days before 2026-12-01 requires staff handling' using errcode='PT409'; end if;
 if expected_version is null or expected_version<0 or target_request is null or amount is null
  or amount not between 0 and 99999999999999 or (target_fuel is null and amount=0)
  or (target_fuel is null and expected_version<>0) or (target_fuel is not null and expected_version=0)
  or jsonb_typeof(receipts) is distinct from 'array' then
  raise exception 'Invalid fuel submission' using errcode='22023'; end if;
 if jsonb_array_length(receipts)<1 or jsonb_array_length(receipts)>5 then
  raise exception 'Fuel receipt required' using errcode='22023'; end if;
 payload:=jsonb_build_object('date',target_date,'assignmentId',target_assignment,'fuelId',target_fuel,
  'expectedVersion',expected_version,'amount',amount,'receipts',receipts);
 select * into request from public.driver_fuel_requests
  where driver_id=identity.driver_id and request_id=target_request;
 if request.request_id is not null and request.payload is distinct from payload then
  raise exception 'Request key changed' using errcode='PT409'; end if;
 for receipt in select value from jsonb_array_elements(receipts) loop
  if jsonb_typeof(receipt) is distinct from 'string' then
   raise exception 'Invalid receipt' using errcode='22023'; end if;
  path:=receipt#>>'{}';
  if path !~ ('^'||auth.uid()::text||'/'||target_date::text||'/[0-9a-f-]{36}\.(jpg|png|webp)$')
   or not exists(select 1 from storage.objects where bucket_id='driver-fuel-receipts' and name=path) then
   raise exception 'Own stored receipt required' using errcode='42501'; end if;
  if exists(select 1 from public.driver_daily_fuel other
   where other.id is distinct from coalesce(target_fuel,request.fuel_id) and other.receipts ? path) then
   raise exception 'Receipt already used; check existing fuel records' using errcode='PT409'; end if;
 end loop;
 if (select count(distinct value) from jsonb_array_elements_text(receipts))<>jsonb_array_length(receipts) then
  raise exception 'Duplicate receipt' using errcode='22023'; end if;
 if request.request_id is not null then
  select * into f from public.driver_daily_fuel where id=request.fuel_id and driver_id=identity.driver_id;
  if f.id is null or f.version<>request.result_version then
   raise exception 'Fuel changed since request; refresh' using errcode='PT409'; end if;
 else
  if target_fuel is not null then
   select * into f from public.driver_daily_fuel where id=target_fuel and driver_id=identity.driver_id for update;
   if f.id is null or f.region_id<>identity.region_id or f.assignment_id<>target_assignment
    or f.service_date<>target_date or f.version<>expected_version or f.status<>'approved'
    or f.legacy_unverified then
    raise exception 'Fuel record changed or is not editable' using errcode='PT409'; end if;
   select coalesce(f.first_submitted_at,min(e.occurred_at)) into first_submission
    from public.driver_daily_fuel_events e where e.fuel_id=f.id;
   if first_submission is null or (first_submission at time zone 'Asia/Tokyo')::date
    <> (clock_timestamp() at time zone 'Asia/Tokyo')::date then
    raise exception 'Fuel correction deadline passed; contact staff' using errcode='PT409'; end if;
  end if;
 end if;
 day_finance:=coalesce(o.finance_by_date->target_date::text,'{}'::jsonb);
 booked:=coalesce((day_finance->>'fuelCost')::numeric,0);
 if exists(select 1 from public.order_fuel_manual_amounts marker
  where marker.order_id=o.id and marker.service_date=target_date::text)
  or exists(select 1 from public.driver_daily_fuel old_f
   join public.driver_assignments old_a on old_a.id=old_f.assignment_id
   where old_a.order_id=o.id and old_f.service_date=target_date and old_f.legacy_unverified)
  or exists(select 1 from public.driver_daily_fuel pending_f
   join public.driver_assignments pending_a on pending_a.id=pending_f.assignment_id
   where pending_a.order_id=o.id and pending_f.service_date=target_date and pending_f.status='pending') then
  raise exception 'Fuel account needs staff reconciliation' using errcode='PT409'; end if;
 select coalesce(sum(existing.amount),0) into accounted
  from public.driver_daily_fuel existing
  join public.driver_assignments existing_a on existing_a.id=existing.assignment_id
  where existing_a.order_id=o.id and existing.service_date=target_date and existing.status='approved';
 if booked<>accounted then raise exception 'Fuel account changed; contact staff' using errcode='PT409'; end if;
 if request.request_id is not null then return public.driver_daily_fuel_json(f); end if;
 revised:=booked-coalesce(f.amount,0)+amount;
 if revised<0 or revised>99999999999999 then
  raise exception 'Fuel cost limit exceeded' using errcode='22023'; end if;
 if target_fuel is null then
  insert into public.driver_daily_fuel(driver_id,region_id,service_date,assignment_id,baseline,status,amount,receipts,
   request_id,first_submitted_at,submitted_at,reviewed_at,review_note)
  values(identity.driver_id,identity.region_id,target_date,target_assignment,jsonb_build_object('fuelCost',day_finance->'fuelCost'),
   'approved',amount,receipts,target_request,clock_timestamp(),clock_timestamp(),clock_timestamp(),'提交后自动入账')
  returning * into f;
 else
  if (first_submission at time zone 'Asia/Tokyo')::date
   <> (clock_timestamp() at time zone 'Asia/Tokyo')::date then
   raise exception 'Fuel correction deadline passed; contact staff' using errcode='PT409'; end if;
  update public.driver_daily_fuel set amount=submit_driver_fuel_item.amount,receipts=submit_driver_fuel_item.receipts,
   version=version+1,request_id=target_request,reviewed_at=clock_timestamp(),review_note='修改后按差额更新入账'
   where id=f.id returning * into f;
 end if;
 update public.orders set finance_by_date=jsonb_set(coalesce(finance_by_date,'{}'::jsonb),
  array[target_date::text],day_finance||jsonb_build_object('fuelCost',revised),true) where id=o.id;
 insert into public.driver_fuel_requests(driver_id,request_id,payload,fuel_id,result_version)
  values(identity.driver_id,target_request,payload,f.id,f.version);
 return public.driver_daily_fuel_json(f);
end;
$$;
revoke all on function public.submit_driver_fuel_item(date,uuid,uuid,bigint,uuid,bigint,jsonb) from public,anon;
grant execute on function public.submit_driver_fuel_item(date,uuid,uuid,bigint,uuid,bigint,jsonb) to authenticated;

create or replace function public.submit_driver_daily_fuel(target_date date,target_assignment uuid,expected_version bigint,
 target_request uuid,amount bigint,receipts jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 raise exception 'Please refresh before submitting fuel' using errcode='PT409';
end;
$$;

commit;
