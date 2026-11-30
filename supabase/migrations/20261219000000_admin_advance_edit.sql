begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.admin_edit_advance_item(target_order uuid,target_date date,target_claim uuid,
 expected_version bigint,target_expense uuid,new_detail text,new_amount numeric) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.driver_finance_claims; a public.driver_assignments; l public.driver_historical_finance_links;
 o public.orders; f jsonb; item jsonb; updated jsonb; field text; booked numeric; total numeric;
begin
 if not public.is_admin() then raise exception 'Admin required' using errcode='42501'; end if;
 if target_date is null or expected_version is null or expected_version<1 or target_expense is null
  or new_detail is null or length(btrim(new_detail)) not between 1 and 200
  or new_amount is null or new_amount::text in ('NaN','Infinity','-Infinity')
  or new_amount<>trunc(new_amount) or new_amount not between 1 and 99999999999999 then
  raise exception 'Invalid expense' using errcode='22023'; end if;
 select * into c from public.driver_finance_claims where claim_id=target_claim;
 if not found then raise exception 'Claim unavailable' using errcode='PT409'; end if;
 if c.assignment_id is not null then
  select * into a from public.driver_assignments where id=c.assignment_id for update;
 else
  select * into l from public.driver_historical_finance_links where id=c.historical_link_id for update;
 end if;
 if coalesce(a.order_id,l.order_id) is distinct from target_order
  or coalesce(a.service_date,l.service_date) is distinct from target_date
  or coalesce(a.driver_id,l.driver_id) is distinct from c.driver_id
  or coalesce(a.region_id,l.region_id) is distinct from c.region_id then
  raise exception 'Claim subject changed' using errcode='PT409'; end if;
 select * into c from public.driver_finance_claims where claim_id=target_claim for update;
 if c.version is distinct from expected_version or c.status not in ('pending','approved')
  or c.category not in ('company','trip') then
  raise exception 'Claim changed' using errcode='PT409'; end if;
 if (select count(*) from jsonb_array_elements(c.expenses) e where e->>'id'=target_expense::text)<>1 then
  raise exception 'Expense changed' using errcode='PT409'; end if;
 select e into item from jsonb_array_elements(c.expenses) e where e->>'id'=target_expense::text;
 select coalesce(jsonb_agg(case when e->>'id'=target_expense::text
  then e||jsonb_build_object('detail',btrim(new_detail),'amount',new_amount) else e end order by n),'[]')
  into updated from jsonb_array_elements(c.expenses) with ordinality x(e,n);
 if (select coalesce(sum((e->>'amount')::numeric),0) from jsonb_array_elements(updated) e)>99999999999999 then
  raise exception 'Finance limit exceeded' using errcode='22023'; end if;
 select * into o from public.orders where id=target_order for update;
 if o.id is null or o.region_id is distinct from c.region_id or o.status='キャンセル'
  or target_date<o.date or target_date>o.end_date or target_date=any(o.off_dates) then
  raise exception 'Order eligibility changed' using errcode='PT409'; end if;
 f:=coalesce(o.finance_by_date->target_date::text,'{}');
 if coalesce(f->>'driver',o.driver) is distinct from
  (select name from public.drivers where id=c.driver_id and region_id=c.region_id)
  or coalesce(f->>'driverPaymentType','')='company_advance' then
  raise exception 'Order driver changed' using errcode='PT409'; end if;
 if c.status='approved' then
  field:=case c.category when 'company' then 'driverAdvanceCompanyReport' else 'driverAdvanceTripReport' end;
  booked:=coalesce((f->>field)::numeric,0);
  select coalesce(sum((e->>'amount')::numeric),0) into total
   from public.driver_finance_claims x
   left join public.driver_assignments da on da.id=x.assignment_id
   left join public.driver_historical_finance_links hl on hl.id=x.historical_link_id
   cross join lateral jsonb_array_elements(x.expenses) e
   where coalesce(da.order_id,hl.order_id)=target_order
    and coalesce(da.service_date,hl.service_date)=target_date
    and x.region_id=c.region_id and x.status='approved' and x.category=c.category;
  if booked<total then raise exception 'Booked advance changed' using errcode='PT409'; end if;
  booked:=booked-(item->>'amount')::numeric+new_amount;
  if booked>99999999999999 then raise exception 'Finance limit exceeded' using errcode='22023'; end if;
  f:=f||jsonb_build_object(field,booked);
  update public.orders set finance_by_date=jsonb_set(coalesce(finance_by_date,'{}'),array[target_date::text],f,true)
   where id=target_order;
 end if;
 update public.driver_finance_claims set expenses=updated,version=version+1,request_id=gen_random_uuid(),
  review_note='后台修改立替明细',reviewed_at=case when status='approved' then now() else reviewed_at end,
  reviewed_by=case when status='approved' then auth.uid() else reviewed_by end
  where claim_id=c.claim_id returning * into c;
 return jsonb_build_object('updated',true,'claim',public.driver_finance_claim_json(c));
end;
$$;
revoke all on function public.admin_edit_advance_item(uuid,date,uuid,bigint,uuid,text,numeric) from public,anon;
grant execute on function public.admin_edit_advance_item(uuid,date,uuid,bigint,uuid,text,numeric) to authenticated;

commit;
