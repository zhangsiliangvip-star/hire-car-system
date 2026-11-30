begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

drop index public.driver_finance_claim_assignment_category_key;
drop index public.driver_finance_claim_historical_category_key;
create unique index driver_finance_claim_assignment_category_key
 on public.driver_finance_claims(assignment_id,category)
 where assignment_id is not null and (category='overtime' or status<>'approved');
create unique index driver_finance_claim_historical_category_key
 on public.driver_finance_claims(historical_link_id,category)
 where historical_link_id is not null and (category='overtime' or status<>'approved');

create or replace function public.driver_finance_claim_json(c public.driver_finance_claims)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('claimId',c.claim_id,'assignmentId',coalesce(c.assignment_id,c.historical_link_id),
 'historical',c.historical_link_id is not null,'category',c.category,'version',c.version,'status',c.status,
 'expenses',c.expenses,'overtimeHours',c.overtime_hours,'reviewNote',c.review_note,'submittedAt',c.submitted_at);
$$;

do $patch$
declare signature text; definition text; original text; subject text; column_name text;
begin
 foreach signature in array array[
  'public.submit_driver_finance(uuid,text,bigint,uuid,jsonb,numeric)',
  'public.submit_driver_historical_finance(uuid,text,bigint,uuid,jsonb,numeric)'
 ] loop
  subject:=case when signature like '%historical%' then 'l' else 'a' end;
  column_name:=case when subject='l' then 'historical_link_id' else 'assignment_id' end;
  definition:=replace(pg_get_functiondef(signature::regprocedure),chr(13),'');
  original:='where '||column_name||'='||subject||'.id and category=target_category for update;';
  if position(original in definition)=0 then
   raise exception 'Unexpected advance selection: %',signature;
  end if;
  definition:=replace(definition,original,
   'where '||column_name||'='||subject||'.id and category=target_category '||
   'and (target_category=''overtime'' or status<>''approved'' or request_id=target_request) '||
   'order by (request_id=target_request) desc limit 1 for update;');
  original:='on conflict('||column_name||',category) where '||column_name||' is not null do update';
  if position(original in definition)=0 then
   raise exception 'Unexpected advance upsert: %',signature;
  end if;
  definition:=replace(definition,original,
   'on conflict('||column_name||',category) where '||column_name||
   ' is not null and (category=''overtime'' or status<>''approved'') do update');
  original:='c:=public.apply_driver_finance_revision(c.claim_id,previous);';
  if position(original in definition)=0 then
   raise exception 'Unexpected advance posting: %',signature;
  end if;
  definition:=replace(definition,original,
   'if target_category=''overtime'' then c:=public.apply_driver_finance_revision(c.claim_id,previous); end if;');
  definition:=replace(definition,$old$errcode='40001'$old$,$new$errcode='PT409'$new$);
  execute definition;
 end loop;

 definition:=replace(pg_get_functiondef(
  'public.review_driver_finance(uuid,text,bigint,text,text)'::regprocedure),chr(13),'');
 foreach column_name in array array['assignment_id','historical_link_id'] loop
  subject:=case when column_name='assignment_id' then 'target_assignment' else 'l.id' end;
  original:='where '||column_name||'='||subject||' and category=target_category for update;';
  if position(original in definition)=0 then
   raise exception 'Unexpected review selection: %',column_name;
  end if;
  definition:=replace(definition,original,
   'where '||column_name||'='||subject||' and category=target_category and status=''pending'' for update;');
 end loop;
 original:='if c.claim_id is null or c.version is distinct from expected_version or c.status<>''pending'' then';
 if position(original in definition)=0 then
  raise exception 'Unexpected review version guard';
 end if;
 definition:=replace(definition,$old$errcode='40001'$old$,$new$errcode='PT409'$new$);
 definition:=replace(definition,'public.review_driver_finance(', 'public.review_driver_advance(');
 definition:=replace(definition,'decision text, note text)', 'decision text, note text, target_claim uuid)');
 definition:=replace(definition,original,
  'if c.claim_id is null or c.claim_id is distinct from target_claim or c.version is distinct from expected_version or c.status<>''pending'' then');
 if position('target_claim uuid' in definition)=0 or position('c.claim_id is distinct from target_claim' in definition)=0 then
  raise exception 'Could not create claim-specific review';
 end if;
 execute definition;

 definition:=replace(pg_get_functiondef(
  'public.review_driver_finance(uuid,text,bigint,text,text)'::regprocedure),chr(13),'');
 original:='if target_category is null or target_category not in (''company'',''trip'',''overtime'') then';
 if position(original in definition)=0 then raise exception 'Unexpected legacy review guard'; end if;
 definition:=replace(definition,original,
  E'if target_category in (''company'',''trip'') then\n  raise exception ''Claim-specific advance review required'' using errcode=''PT409''; end if;\n '||original);
 execute definition;
end;
$patch$;

revoke all on function public.review_driver_advance(uuid,text,bigint,text,text,uuid) from public,anon;
grant execute on function public.review_driver_advance(uuid,text,bigint,text,text,uuid) to authenticated;

commit;
