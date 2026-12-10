begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.review_driver_advance_items(target_assignment uuid, target_category text,
 expected_version bigint, note text, target_claim uuid, selected_expenses uuid[])
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 c public.driver_finance_claims; pending public.driver_finance_claims;
 a public.driver_assignments; l public.driver_historical_finance_links; o public.orders;
 selected jsonb; remaining jsonb; approved jsonb; day date;
begin
 if not public.is_admin() then raise exception 'Admin required' using errcode='42501'; end if;
 if target_category not in ('company','trip') or selected_expenses is null
  or cardinality(selected_expenses)=0 or cardinality(selected_expenses)>50
  or array_position(selected_expenses,null) is not null
  or (select count(distinct value) from unnest(selected_expenses) value)<>cardinality(selected_expenses)
  or note is null or length(note)>500 then
  raise exception 'Invalid selection' using errcode='22023'; end if;
 select * into a from public.driver_assignments where id=target_assignment for update;
 if found then
  day:=a.service_date;
  select * into o from public.orders where id=a.order_id for update;
 else
  select * into l from public.driver_historical_finance_links where id=target_assignment for update;
  if not found then raise exception 'Finance subject unavailable' using errcode='PT409'; end if;
  day:=l.service_date;
  select * into o from public.orders where id=l.order_id for update;
 end if;
 select * into c from public.driver_finance_claims where claim_id=target_claim for update;
 if c.claim_id is null or coalesce(c.assignment_id,c.historical_link_id) is distinct from target_assignment
  or c.category is distinct from target_category or c.status<>'pending'
  or c.version is distinct from expected_version then
  raise exception 'Pending claim changed' using errcode='PT409'; end if;
 select coalesce(jsonb_agg(item order by n) filter (where item->>'id'=any(
   array(select value::text from unnest(selected_expenses) value))),'[]'::jsonb),
  coalesce(jsonb_agg(item order by n) filter (where item->>'id'<>all(
   array(select value::text from unnest(selected_expenses) value))),'[]'::jsonb)
 into selected,remaining from jsonb_array_elements(c.expenses) with ordinality x(item,n);
 if jsonb_array_length(selected)<>cardinality(selected_expenses)
  or jsonb_array_length(selected)+jsonb_array_length(remaining)<>jsonb_array_length(c.expenses) then
  raise exception 'Expenses changed' using errcode='PT409'; end if;
 if jsonb_array_length(remaining)>0 then
  update public.driver_finance_claims set expenses=selected where claim_id=c.claim_id;
 end if;
 approved:=public.review_driver_advance(target_assignment,target_category,expected_version,'approved',note,target_claim);
 if jsonb_array_length(remaining)>0 then
  select * into o from public.orders where id=o.id;
  insert into public.driver_finance_claims(assignment_id,historical_link_id,driver_id,region_id,category,
   version,status,expenses,overtime_hours,baseline,request_id,submitted_at,review_note,legacy_unverified)
  values(c.assignment_id,c.historical_link_id,c.driver_id,c.region_id,c.category,
   c.version+1,'pending',remaining,0,
   public.driver_finance_category_baseline(coalesce(o.finance_by_date->day::text,'{}'),target_category),
   gen_random_uuid(),c.submitted_at,'部分明细已批准，其余待审核',c.legacy_unverified)
  returning * into pending;
 end if;
 return jsonb_build_object('claim',approved,'pendingClaim',
  case when pending.claim_id is null then null else public.driver_finance_claim_json(pending) end);
end;
$$;
revoke all on function public.review_driver_advance_items(uuid,text,bigint,text,uuid,uuid[]) from public,anon;
grant execute on function public.review_driver_advance_items(uuid,text,bigint,text,uuid,uuid[]) to authenticated;

commit;
