begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

alter table public.driver_finance_claims add column legacy_unverified boolean not null default false;
alter table public.driver_daily_fuel add column legacy_unverified boolean not null default false;

update public.driver_finance_claims c
 set status='approved',version=version+1,legacy_unverified=true,
  review_note='历史申報确认；未重新入账，账目以后台为准',reviewed_at=now(),reviewed_by=null
 where c.status='pending' and c.category in ('company','trip')
  and (exists(select 1 from public.driver_assignments a where a.id=c.assignment_id
    and a.driver_id=c.driver_id and a.region_id=c.region_id and a.service_date<=date '2026-11-30')
   or exists(select 1 from public.driver_historical_finance_links l where l.id=c.historical_link_id
    and l.driver_id=c.driver_id and l.region_id=c.region_id and l.service_date<=date '2026-11-30'));
update public.driver_daily_fuel f
 set status='approved',version=version+1,legacy_unverified=true,
  review_note='历史申報确认；未重新入账，账目以后台为准',reviewed_at=now(),reviewed_by=null
 where f.status='pending' and f.service_date<=date '2026-11-30';

create function public.protect_legacy_unverified_claim() returns trigger
language plpgsql set search_path='' as $$
begin
 if old.legacy_unverified then
  raise exception 'Historical claim must be reconciled manually' using errcode='PT409';
 end if;
 return new;
end;
$$;
revoke all on function public.protect_legacy_unverified_claim() from public,anon,authenticated;
create trigger protect_legacy_unverified_advance before update on public.driver_finance_claims
 for each row execute function public.protect_legacy_unverified_claim();
create trigger protect_legacy_unverified_fuel before update on public.driver_daily_fuel
 for each row execute function public.protect_legacy_unverified_claim();

create or replace function public.driver_finance_claim_json(c public.driver_finance_claims)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('claimId',c.claim_id,'assignmentId',coalesce(c.assignment_id,c.historical_link_id),
 'historical',c.historical_link_id is not null,'category',c.category,'version',c.version,'status',c.status,
 'expenses',c.expenses,'overtimeHours',c.overtime_hours,'reviewNote',c.review_note,'submittedAt',c.submitted_at,
 'legacyUnverified',c.legacy_unverified);
$$;
create or replace function public.driver_daily_fuel_json(f public.driver_daily_fuel)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('id',f.id,'date',f.service_date,'assignmentId',f.assignment_id,'version',f.version,'status',f.status,
 'amount',f.amount,'receipts',f.receipts,'reviewNote',f.review_note,'legacyUnverified',f.legacy_unverified);
$$;

do $patch$
declare signature text; definition text; needle text;
begin
 foreach signature in array array[
  'public.admin_edit_advance_item(uuid,date,uuid,bigint,uuid,text,numeric)',
  'public.staff_switch_advance_item(uuid,date,uuid,bigint,text,uuid)',
  'public.staff_delete_advance_item(uuid,date,uuid,bigint,uuid)'
 ] loop
  definition:=pg_get_functiondef(signature::regprocedure);
  needle:='and x.region_id=c.region_id and x.status=''approved'' and x.category=';
  if position(needle in definition)=0 then raise exception 'Unexpected booking guard: %',signature; end if;
  execute replace(definition,needle,
   'and x.region_id=c.region_id and not x.legacy_unverified and x.status=''approved'' and x.category=');
 end loop;
 definition:=pg_get_functiondef('public.staff_order_advances(uuid,date)'::regprocedure);
 needle:='''version'',c.version,''amount''';
 if position(needle in definition)=0 then raise exception 'Unexpected advance projection'; end if;
 execute replace(definition,needle,'''version'',c.version,''legacyUnverified'',c.legacy_unverified,''amount''');
 definition:=pg_get_functiondef('public.staff_order_advance_export(uuid)'::regprocedure);
 needle:='''legacyAutoApproved'',c.reviewed_by is null';
 if position(needle in definition)=0 then raise exception 'Unexpected export projection'; end if;
 execute replace(definition,needle,
  '''legacyAutoApproved'',c.reviewed_by is null,''legacyUnverified'',c.legacy_unverified');
end;
$patch$;
commit;
