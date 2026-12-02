begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create table public.admin_order_advance_items (
 id uuid primary key,
 order_id uuid not null references public.orders(id) on delete cascade,
 service_date date not null,
 category text not null check(category in ('company','trip')),
 detail text not null check(length(btrim(detail)) between 1 and 200),
 amount bigint not null check(amount between 1 and 99999999999999),
 receipts jsonb not null default '[]'::jsonb check(jsonb_typeof(receipts)='array' and jsonb_array_length(receipts)<=5),
 version bigint not null default 1,
 created_by uuid not null,
 created_at timestamptz not null default now()
);
create index admin_order_advance_items_order_date_idx on public.admin_order_advance_items(order_id,service_date,category);
alter table public.admin_order_advance_items enable row level security;
revoke all on public.admin_order_advance_items from public,anon,authenticated;

create table public.admin_order_advance_events (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.orders(id) on delete cascade,
 service_date date not null,
 occurred_at timestamptz not null default clock_timestamp(),
 actor_id uuid not null,
 actor_label text not null,
 driver_label text not null,
 before_snapshot jsonb,
 after_snapshot jsonb
);
create index admin_order_advance_events_order_date_idx on public.admin_order_advance_events(order_id,service_date,occurred_at);
alter table public.admin_order_advance_events enable row level security;
revoke all on public.admin_order_advance_events from public,anon,authenticated;

create function public.record_admin_order_advance_event() returns trigger
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); actor_name text; driver_name text; row_data public.admin_order_advance_items;
begin
 row_data:=case when tg_op='DELETE' then old else new end;
 select coalesce(nullif(p.full_name,''),nullif(p.email,''),'未知账号') into actor_name
  from public.profiles p where p.id=actor;
 select coalesce(nullif(o.finance_by_date->row_data.service_date::text->>'driver',''),o.driver,'')
  into driver_name from public.orders o where o.id=row_data.order_id;
 insert into public.admin_order_advance_events(order_id,service_date,actor_id,actor_label,driver_label,before_snapshot,after_snapshot)
 values(row_data.order_id,row_data.service_date,actor,coalesce(actor_name,'未知账号'),coalesce(driver_name,''),
  case when tg_op='INSERT' then null else to_jsonb(old) end,
  case when tg_op='DELETE' then null else to_jsonb(new) end);
 return case when tg_op='DELETE' then old else new end;
end;
$$;
create trigger admin_order_advance_event after insert or update or delete on public.admin_order_advance_items
 for each row execute function public.record_admin_order_advance_event();
revoke all on function public.record_admin_order_advance_event() from public,anon,authenticated;

create function public.order_advance_totals(target_order uuid,target_date date) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('company',coalesce(sum(amount) filter(where category='company'),0),
  'trip',coalesce(sum(amount) filter(where category='trip'),0))
 from (
  select c.category,(e->>'amount')::numeric amount
  from public.driver_finance_claims c
  left join public.driver_assignments a on a.id=c.assignment_id and a.driver_id=c.driver_id and a.region_id=c.region_id
  left join public.driver_historical_finance_links l on l.id=c.historical_link_id and l.driver_id=c.driver_id and l.region_id=c.region_id
  cross join lateral jsonb_array_elements(c.expenses) e
  where coalesce(a.order_id,l.order_id)=target_order and coalesce(a.service_date,l.service_date)=target_date
   and c.status='approved' and c.category in ('company','trip')
  union all
  select m.category,m.amount::numeric from public.admin_order_advance_items m
  where m.order_id=target_order and m.service_date=target_date
 ) items;
$$;
revoke all on function public.order_advance_totals(uuid,date) from public,anon,authenticated;

create function public.staff_order_advance_state(target_order uuid,target_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare o public.orders; f jsonb;
begin
 if not public.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
 select * into o from public.orders where id=target_order
  and (public.is_admin() or region_id=(select p.region_id from public.profiles p where p.id=auth.uid()));
 if not found then raise exception 'Order unavailable' using errcode='42501'; end if;
 if target_date is null or target_date<o.date or target_date>o.end_date or target_date=any(o.off_dates) then
  raise exception 'Invalid service date' using errcode='22023'; end if;
 f:=coalesce(o.finance_by_date->target_date::text,'{}');
 return jsonb_build_object('booked',jsonb_build_object(
  'company',coalesce((f->>'driverAdvanceCompanyReport')::numeric,0),
  'trip',coalesce((f->>'driverAdvanceTripReport')::numeric,0)),
  'totals',public.order_advance_totals(target_order,target_date));
end;
$$;
revoke all on function public.staff_order_advance_state(uuid,date) from public,anon;
grant execute on function public.staff_order_advance_state(uuid,date) to authenticated;

create function public.admin_mutate_order_advance(target_order uuid,target_date date,action text,source text,
 target_claim uuid,target_item uuid,expected_version bigint,target_category text,new_detail text,new_amount bigint,
 new_receipts jsonb,expected_state jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o public.orders; f jsonb; c public.driver_finance_claims; a public.driver_assignments;
 l public.driver_historical_finance_links; m public.admin_order_advance_items; item jsonb; updated jsonb;
 totals jsonb; prior_category text; path text;
begin
 if not public.is_admin() then raise exception 'Admin required' using errcode='42501'; end if;
 if action is null or action not in ('add','edit','delete','switch')
  or source is null or source not in ('manual','driver')
  or target_order is null or target_date is null or target_item is null or expected_state is null
  or (action='add' and source<>'manual')
  or (action<>'add' and (expected_version is null or expected_version<1))
  or (action in ('add','switch') and (target_category is null or target_category not in ('company','trip')))
  or (action in ('add','edit') and (new_detail is null or length(btrim(new_detail)) not between 1 and 200
   or new_amount is null or new_amount not between 1 and 99999999999999)) then
  raise exception 'Invalid advance operation' using errcode='22023'; end if;

 select * into o from public.orders where id=target_order for update;
 if o.id is null or o.status='キャンセル' or target_date<o.date or target_date>o.end_date
  or target_date=any(o.off_dates) then raise exception 'Order unavailable' using errcode='PT409'; end if;
 f:=coalesce(o.finance_by_date->target_date::text,'{}');
 if coalesce(f->>'driverPaymentType','')='company_advance' then
  raise exception 'Driver advance unavailable for external driver' using errcode='PT409'; end if;
 if public.staff_order_advance_state(target_order,target_date) is distinct from expected_state then
  raise exception 'Advance preview changed' using errcode='PT409'; end if;

 if action='add' then
  if jsonb_typeof(new_receipts) is distinct from 'array' or jsonb_array_length(new_receipts)>5 then
   raise exception 'Invalid receipts' using errcode='22023'; end if;
  if (select count(distinct value) from jsonb_array_elements(new_receipts))<>jsonb_array_length(new_receipts) then
   raise exception 'Duplicate receipt' using errcode='22023'; end if;
  for item in select value from jsonb_array_elements(new_receipts) loop
   if jsonb_typeof(item) is distinct from 'string' then raise exception 'Invalid receipt' using errcode='22023'; end if;
   path:=item#>>'{}';
   if path !~ ('^admin/'||auth.uid()::text||'/'||target_order::text||'/[0-9a-f-]{36}\.(jpg|png|webp)$')
    or not exists(select 1 from storage.objects where bucket_id='driver-finance-receipts' and name=path)
    or exists(select 1 from public.admin_order_advance_items existing where existing.receipts ? path) then
    raise exception 'Own stored receipt required' using errcode='42501'; end if;
  end loop;
  insert into public.admin_order_advance_items(id,order_id,service_date,category,detail,amount,receipts,created_by)
   values(target_item,target_order,target_date,target_category,btrim(new_detail),new_amount,new_receipts,auth.uid());
  prior_category:=target_category;
 elsif source='manual' then
  select * into m from public.admin_order_advance_items where id=target_item and order_id=target_order
   and service_date=target_date for update;
  if m.id is null or m.version is distinct from expected_version then
   raise exception 'Advance item changed' using errcode='PT409'; end if;
  prior_category:=m.category;
  if action='delete' then
   delete from public.admin_order_advance_items where id=m.id;
  elsif action='edit' then
   update public.admin_order_advance_items set detail=btrim(new_detail),amount=new_amount,version=version+1 where id=m.id;
  else
   if target_category=m.category then raise exception 'Category unchanged' using errcode='22023'; end if;
   update public.admin_order_advance_items set category=target_category,version=version+1 where id=m.id;
  end if;
 else
  select * into c from public.driver_finance_claims where claim_id=target_claim for update;
  if c.claim_id is null or c.version is distinct from expected_version or c.status<>'approved'
   or c.category not in ('company','trip') or c.legacy_unverified then
   raise exception 'Advance claim changed or read-only' using errcode='PT409'; end if;
  if c.assignment_id is not null then
   select * into a from public.driver_assignments where id=c.assignment_id for update;
  else
   select * into l from public.driver_historical_finance_links where id=c.historical_link_id for update;
  end if;
  if coalesce(a.order_id,l.order_id) is distinct from target_order
   or coalesce(a.service_date,l.service_date) is distinct from target_date
   or coalesce(a.driver_id,l.driver_id) is distinct from c.driver_id
   or coalesce(a.region_id,l.region_id) is distinct from c.region_id or c.region_id is distinct from o.region_id
   or coalesce(f->>'driver',o.driver) is distinct from
    (select name from public.drivers where id=c.driver_id and region_id=c.region_id) then
   raise exception 'Advance subject changed' using errcode='PT409'; end if;
  if (select count(*) from jsonb_array_elements(c.expenses) e where e->>'id'=target_item::text)<>1 then
   raise exception 'Advance item changed' using errcode='PT409'; end if;
  select e into item from jsonb_array_elements(c.expenses) e where e->>'id'=target_item::text;
  prior_category:=c.category;
  if action='edit' then
   select coalesce(jsonb_agg(case when e->>'id'=target_item::text
    then e||jsonb_build_object('detail',btrim(new_detail),'amount',new_amount) else e end order by n),'[]')
    into updated from jsonb_array_elements(c.expenses) with ordinality x(e,n);
  else
   select coalesce(jsonb_agg(e order by n),'[]') into updated
    from jsonb_array_elements(c.expenses) with ordinality x(e,n) where e->>'id'<>target_item::text;
  end if;
  if action='switch' and target_category=c.category then raise exception 'Category unchanged' using errcode='22023'; end if;
  update public.driver_finance_claims set expenses=updated,version=version+1,request_id=gen_random_uuid(),
   reviewed_at=now(),reviewed_by=auth.uid(),review_note='后台'||action||'立替明细'
   where claim_id=c.claim_id;
  if action='switch' then
   insert into public.driver_finance_claims(assignment_id,historical_link_id,driver_id,region_id,category,status,
    expenses,overtime_hours,baseline,request_id,review_note,reviewed_at,reviewed_by)
   values(c.assignment_id,c.historical_link_id,c.driver_id,c.region_id,target_category,'approved',
    jsonb_build_array(item||jsonb_build_object('type',target_category)),0,
    public.driver_finance_category_baseline(f,target_category),gen_random_uuid(),'后台转换立替类别',now(),auth.uid());
  end if;
 end if;
 totals:=public.order_advance_totals(target_order,target_date);
 if (totals->>prior_category)::numeric>99999999999999 or
  (action='switch' and (totals->>target_category)::numeric>99999999999999) then
  raise exception 'Finance limit exceeded' using errcode='22023'; end if;
 f:=f||jsonb_build_object(case prior_category when 'company' then 'driverAdvanceCompanyReport' else 'driverAdvanceTripReport' end,
  (totals->>prior_category)::numeric);
 if action='switch' then
  f:=f||jsonb_build_object(case target_category when 'company' then 'driverAdvanceCompanyReport' else 'driverAdvanceTripReport' end,
   (totals->>target_category)::numeric);
 end if;
 update public.orders set finance_by_date=jsonb_set(coalesce(finance_by_date,'{}'),array[target_date::text],f,true)
  where id=target_order;
 return jsonb_build_object('saved',true);
end;
$$;
revoke all on function public.admin_mutate_order_advance(uuid,date,text,text,uuid,uuid,bigint,text,text,bigint,jsonb,jsonb)
 from public,anon;
grant execute on function public.admin_mutate_order_advance(uuid,date,text,text,uuid,uuid,bigint,text,text,bigint,jsonb,jsonb)
 to authenticated;

commit;
