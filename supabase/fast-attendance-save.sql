-- Fast attendance saving (17-12-2026)
--
-- WHY: since 27-11-2026 teachers' register taps have been timing out at class
-- peak (Fri/Sat 18:45-19:15; 270 failed saves on Sat 12-12), the registrar's
-- Applications page wouldn't load and parent sign-ups failed. The project is
-- on Supabase Free/Nano. One tap = an upsert on attendance_records that
-- Postgres checks through the table's RLS policies, ~600 sub-plans touching
-- users/groups/teacher_groups 17 times each, ~90 ms of work, plus a second
-- request for the audit log. At peak the server runs out of room and
-- everything queues.
--
-- WHAT:
-- A. save_attendance_marks(session, marks, audit action, audit detail):
--    one permission check (the SAME rules as the attendance_records RLS
--    policies, written out below), then saves/clears the marks and writes the
--    audit-log line, all in one request. Used by the register for a tap,
--    "Mark all present" and clearing a mark.
-- B. check_mark_matches_register() becomes SECURITY DEFINER, so its lookup of
--    the register's group no longer goes back through RLS. Same check.
--
-- Nothing changes until the app calls save_attendance_marks; the old way of
-- saving keeps working (so the app can be rolled back on its own).
--
-- UNDO:
--   drop function if exists public.save_attendance_marks(uuid, jsonb, text, text);
--   then run previous-versions/check_mark_matches_register-before-20261217.sql

begin;

-- A ------------------------------------------------------------------------
create function public.save_attendance_marks(
  p_session_id   uuid,
  p_marks        jsonb,           -- [{ "student_id": uuid, "status": text|null, "notes": text|null }]
                                  -- status null = clear that child's mark
  p_audit_action text default null,
  p_audit_detail text default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_role  text;
  v_name  text;
  v_group uuid;
  v_date  date;
begin
  if v_uid is null then
    raise exception 'Please log in again' using errcode = '42501';
  end if;

  select role, name into v_role, v_name from users where id = v_uid;

  -- records_block_adminview_write (RESTRICTIVE): no role, or adminView, can't write
  if v_role is null or v_role = 'adminView' then
    raise exception 'You do not have permission to mark this register' using errcode = '42501';
  end if;

  -- Group and date always come from the register itself
  select group_id, session_date into v_group, v_date
    from attendance_sessions where id = p_session_id;
  if v_group is null then
    raise exception 'This register no longer exists - please reload the page' using errcode = 'P0002';
  end if;

  -- The three PERMISSIVE policies on attendance_records, any one is enough:
  if not (
       v_role in ('admin', 'registrar')                      -- records_admin_reg
    or user_has_role('admin')                                -- records_admin_manage
    or (user_has_role('teacher') and (                       -- records_teacher_manage
         exists (select 1 from groups g        where g.id = v_group        and g.teacher_id  = v_uid)
      or exists (select 1 from teacher_groups tg where tg.group_id = v_group and tg.teacher_id = v_uid)))
  ) then
    raise exception 'You do not have permission to mark this register' using errcode = '42501';
  end if;

  if jsonb_typeof(p_marks) is distinct from 'array' or jsonb_array_length(p_marks) = 0 then
    raise exception 'No marks to save' using errcode = '22023';
  end if;

  -- Clear marks (status null)
  delete from attendance_records ar
   using jsonb_to_recordset(p_marks) as m(student_id uuid, status text, notes text)
   where m.status is null
     and ar.session_id = p_session_id
     and ar.student_id = m.student_id;

  -- Save marks - same columns the app's upsert wrote. Marked here by this
  -- register's teacher, so it's no longer a copy from an extra class.
  insert into attendance_records (session_id, student_id, group_id, session_date, status, notes, synced_from_class_type)
  select distinct on (m.student_id)
         p_session_id, m.student_id, v_group, v_date, m.status, m.notes, null
    from jsonb_to_recordset(p_marks) as m(student_id uuid, status text, notes text)
   where m.status is not null
  on conflict (session_id, student_id) do update
     set status                 = excluded.status,
         notes                  = excluded.notes,
         synced_from_class_type = null,
         group_id               = excluded.group_id,
         session_date           = excluded.session_date;

  -- The audit line the app used to send as a second request. Only the
  -- register's own actions, so this can't be used to write other audit text.
  if p_audit_action in ('Marked attendance', 'Marked all unmarked present') then
    insert into audit_logs (user_id, user_name, action, detail, success)
    values (v_uid, coalesce(v_name, 'Unknown'), p_audit_action, p_audit_detail, true);
  end if;
end;
$$;

revoke all on function public.save_attendance_marks(uuid, jsonb, text, text) from public, anon;
grant execute on function public.save_attendance_marks(uuid, jsonb, text, text) to authenticated;

-- B ------------------------------------------------------------------------
-- Same body as before (previous-versions/check_mark_matches_register-before-20261217.sql);
-- only SECURITY DEFINER added, so reading the register's group skips RLS.
create or replace function public.check_mark_matches_register()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if NEW.group_id is distinct from (select s.group_id from attendance_sessions s where s.id = NEW.session_id) then
    raise exception 'This mark belongs to a different group''s register - please reload the register and try again'
      using errcode = 'check_violation';
  end if;
  return NEW;
end;
$function$;

-- Expected: save_attendance_marks definer=true, check_mark_matches_register definer=true
select proname, prosecdef as security_definer
  from pg_proc
 where proname in ('save_attendance_marks', 'check_mark_matches_register')
   and pronamespace = 'public'::regnamespace;

commit;
