begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function public.close_empty_driver_advance(target_claim uuid, expected_version bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.driver_finance_claims;
begin
 if not public.is_admin() then raise exception 'Admin required' using errcode='42501'; end if;
 select * into c from public.driver_finance_claims where claim_id=target_claim for update;
 if not found or expected_version is null or c.version is distinct from expected_version
  or c.status<>'pending' or c.category not in ('company','trip') or c.expenses is distinct from '[]'::jsonb
  or c.overtime_hours is distinct from 0::numeric then
  raise exception 'Empty pending claim changed' using errcode='PT409';
 end if;
 update public.driver_finance_claims set status='rejected',version=version+1,
  review_note='后台关闭空申报，未入账，历史记录保留',
  reviewed_at=now(),reviewed_by=auth.uid()
  where claim_id=c.claim_id returning * into c;
 return public.driver_finance_claim_json(c);
end;
$$;
revoke all on function public.close_empty_driver_advance(uuid,bigint) from public,anon;
grant execute on function public.close_empty_driver_advance(uuid,bigint) to authenticated;

do $patch$
declare signature text; definition text; original text;
begin
 foreach signature in array array[
  'public.submit_driver_finance(uuid,text,bigint,uuid,jsonb,numeric)',
  'public.submit_driver_historical_finance(uuid,text,bigint,uuid,jsonb,numeric)'
 ] loop
  definition:=replace(pg_get_functiondef(signature::regprocedure),chr(13),'');
  original:=' previous:=c;';
  if position(original in definition)=0
   or position('(jsonb_array_length(items)=0 and expected_version=0)' in definition)=0 then
   raise exception 'Unexpected advance withdrawal baseline: %',signature;
  end if;
  definition:=replace(definition,original,$withdraw$
 if target_category in ('company','trip') and items='[]'::jsonb then
  if c.claim_id is null or c.status<>'pending' or c.version is distinct from expected_version then
   raise exception 'Pending withdrawal changed' using errcode='PT409';
  end if;
  update public.driver_finance_claims set status='rejected',expenses='[]'::jsonb,version=version+1,
   request_id=target_request,review_note='司机撤回空申报，未入账，历史记录保留',
   submitted_at=now(),reviewed_at=now(),reviewed_by=auth.uid()
   where claim_id=c.claim_id returning * into c;
  return public.driver_finance_claim_json(c);
 end if;
 previous:=c;$withdraw$);
  execute definition;
 end loop;
end;
$patch$;
notify pgrst, 'reload schema';
commit;
