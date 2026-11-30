begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare
 signature text;
 definition text;
begin
 foreach signature in array array[
  'public.staff_switch_advance_item(uuid,date,uuid,bigint,text,uuid)',
  'public.staff_delete_advance_item(uuid,date,uuid,bigint,uuid)'
 ] loop
  definition:=pg_get_functiondef(signature::regprocedure);
  if position($old$errcode='40001'$old$ in definition)=0 then
   raise exception 'Unexpected advance function definition: %',signature;
  end if;
  execute replace(definition,$old$errcode='40001'$old$,$new$errcode='PT409'$new$);
 end loop;
end;
$patch$;

commit;
