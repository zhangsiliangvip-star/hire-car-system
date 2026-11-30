begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.admin_switch_pending_advance_item(target_order uuid,target_date date,target_claim uuid,
 expected_version bigint,target_expense uuid,target_category text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.driver_finance_claims; dest public.driver_finance_claims; a public.driver_assignments;
 l public.driver_historical_finance_links; o public.orders; f jsonb; item jsonb; remaining jsonb; moved jsonb;
begin
 if not public.is_admin() then raise exception 'Admin required' using errcode='42501'; end if;
 if target_date is null or expected_version is null or expected_version<1 or target_expense is null
  or target_category is null or target_category not in ('company','trip') then
  raise exception 'Invalid switch' using errcode='22023'; end if;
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
 perform 1 from public.driver_finance_claims
  where (assignment_id=c.assignment_id or historical_link_id=c.historical_link_id)
   and category in ('company','trip') order by claim_id for update;
 select * into c from public.driver_finance_claims where claim_id=target_claim;
 if c.version is distinct from expected_version or c.status<>'pending'
  or c.category not in ('company','trip') or c.category=target_category then
  raise exception 'Claim changed' using errcode='PT409'; end if;
 if (select count(*) from jsonb_array_elements(c.expenses) e where e->>'id'=target_expense::text)<>1 then
  raise exception 'Expense changed' using errcode='PT409'; end if;
 select e into item from jsonb_array_elements(c.expenses) e where e->>'id'=target_expense::text;
 select coalesce(jsonb_agg(e order by n),'[]') into remaining
  from jsonb_array_elements(c.expenses) with ordinality x(e,n) where e->>'id'<>target_expense::text;
 moved:=item||jsonb_build_object('type',target_category);
 select * into dest from public.driver_finance_claims
  where (assignment_id=c.assignment_id or historical_link_id=c.historical_link_id)
   and category=target_category and status<>'approved';
 if dest.claim_id is not null and dest.status<>'pending' and jsonb_array_length(dest.expenses)<>0 then
  raise exception 'Target claim needs resubmission' using errcode='PT409'; end if;
 if dest.claim_id is not null and (
  jsonb_array_length(dest.expenses)>=50 or
  exists(select 1 from jsonb_array_elements(dest.expenses) e where e->>'id'=target_expense::text) or
  (select coalesce(sum((e->>'amount')::numeric),0) from jsonb_array_elements(dest.expenses) e)
   +(item->>'amount')::numeric>99999999999999) then
  raise exception 'Target expense conflict or limit exceeded' using errcode='PT409'; end if;
 select * into o from public.orders where id=target_order for update;
 if o.id is null or o.region_id is distinct from c.region_id or o.status='キャンセル'
  or target_date<o.date or target_date>o.end_date or target_date=any(o.off_dates) then
  raise exception 'Order eligibility changed' using errcode='PT409'; end if;
 f:=coalesce(o.finance_by_date->target_date::text,'{}');
 if coalesce(f->>'driver',o.driver) is distinct from
  (select name from public.drivers where id=c.driver_id and region_id=c.region_id)
  or coalesce(f->>'driverPaymentType','')='company_advance' then
  raise exception 'Order driver changed' using errcode='PT409'; end if;
 update public.driver_finance_claims set expenses=remaining,version=version+1,request_id=gen_random_uuid(),
  status=case when jsonb_array_length(remaining)=0 then 'rejected' else status end,
  review_note=case when jsonb_array_length(remaining)=0 then '后台已转移全部明细至其他类别' else '后台转移部分明细' end,
  reviewed_at=case when jsonb_array_length(remaining)=0 then now() else reviewed_at end,
  reviewed_by=case when jsonb_array_length(remaining)=0 then auth.uid() else reviewed_by end
  where claim_id=c.claim_id;
 if dest.claim_id is null then
  insert into public.driver_finance_claims(assignment_id,historical_link_id,driver_id,region_id,category,
   status,expenses,overtime_hours,baseline,request_id,review_note)
  values(c.assignment_id,c.historical_link_id,c.driver_id,c.region_id,target_category,
   'pending',jsonb_build_array(moved),0,public.driver_finance_category_baseline(f,target_category),
   gen_random_uuid(),'后台转入待审核明细');
 else
  update public.driver_finance_claims set expenses=expenses||jsonb_build_array(moved),version=version+1,
   status='pending',baseline=case when status='rejected' then public.driver_finance_category_baseline(f,target_category) else baseline end,
   request_id=gen_random_uuid(),submitted_at=now(),reviewed_at=null,reviewed_by=null,
   review_note='后台转入待审核明细' where claim_id=dest.claim_id;
 end if;
 return jsonb_build_object('switched',true);
end;
$$;
revoke all on function public.admin_switch_pending_advance_item(uuid,date,uuid,bigint,uuid,text) from public,anon;
grant execute on function public.admin_switch_pending_advance_item(uuid,date,uuid,bigint,uuid,text) to authenticated;

commit;
