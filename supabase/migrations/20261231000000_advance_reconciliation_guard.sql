begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create policy "Admins can read their advance uploads" on storage.objects for select to authenticated
 using(bucket_id='driver-finance-receipts' and public.is_admin()
  and name ~ '^admin/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp)$');

do $patch$
declare definition text; needle text;
begin
 definition:=pg_get_functiondef('public.admin_edit_advance_item(uuid,date,uuid,bigint,uuid,text,numeric)'::regprocedure);
 needle:='c.status not in (''pending'',''approved'')';
 if position(needle in definition)=0 then raise exception 'Unexpected advance edit guard'; end if;
 execute replace(definition,needle,'c.status<>''pending''');
end;
$patch$;

revoke all on function public.staff_switch_advance_item(uuid,date,uuid,bigint,text,uuid),
 public.staff_switch_advance_category(uuid,date,uuid,bigint,text),
 public.staff_delete_advance_item(uuid,date,uuid,bigint,uuid) from authenticated;
commit;
