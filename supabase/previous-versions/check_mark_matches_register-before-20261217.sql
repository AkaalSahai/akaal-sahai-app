-- Live version of check_mark_matches_register() saved 17-12-2026, before
-- fast-attendance-save.sql made it SECURITY DEFINER. To restore, run this file.

CREATE OR REPLACE FUNCTION public.check_mark_matches_register()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if NEW.group_id is distinct from (select s.group_id from attendance_sessions s where s.id = NEW.session_id) then
    raise exception 'This mark belongs to a different group''s register - please reload the register and try again'
      using errcode = 'check_violation';
  end if;
  return NEW;
end;
$function$;
