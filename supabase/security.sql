-- CompileDoc — lock down PINs and security answers
-- Run once in Supabase → SQL Editor. Safe to re-run.
--
-- After this:
--  • pin_hash / security_answer are bcrypt hashes, and the public (anon) key
--    can no longer read them, or write the users table directly.
--  • Sign-in, sign-up, PIN reset and User ID change go through the
--    SECURITY DEFINER functions below, which check the PIN server-side.
--  • Other tables are still open to the public key; locking those down needs
--    real per-user auth (Supabase Auth), a separate change.
--  • 5 wrong PINs (or security answers) lock the account for 15 minutes.

create extension if not exists pgcrypto with schema extensions;

alter table users add column if not exists failed_attempts int not null default 0;
alter table users add column if not exists locked_until    timestamptz;

-- Hash any values still stored in plain text (bcrypt hashes start with $2)
update users set pin_hash = extensions.crypt(pin_hash, extensions.gen_salt('bf'))
  where pin_hash not like '$2%';
update users set security_answer = extensions.crypt(lower(trim(security_answer)), extensions.gen_salt('bf'))
  where security_answer <> '' and security_answer not like '$2%';

-- Public key may only read non-secret columns, and may not write users directly
revoke all on users from anon, authenticated;
grant select (user_id, display_name, security_question, created_at) on users to anon, authenticated;

-- ── helpers ──────────────────────────────────────────────────────────────────
-- Wrong PIN/answer must *return* an error, not raise: raising would roll back
-- the failed_attempts increment and the lockout would never trigger.
create or replace function cd_fail(p_user_id text, p_msg text) returns json
language plpgsql security definer set search_path = public as $$
begin
  update users
     set failed_attempts = failed_attempts + 1,
         locked_until = case when failed_attempts + 1 >= 5 then now() + interval '15 minutes' else locked_until end
   where user_id = p_user_id;
  return json_build_object('error', p_msg);
end $$;

create or replace function cd_locked(u users) returns json
language sql as $$
  select case when u.locked_until is not null and u.locked_until > now()
              then json_build_object('error', 'Too many wrong attempts. Try again in 15 minutes.') end;
$$;

-- ── sign up ──────────────────────────────────────────────────────────────────
create or replace function cd_register(p_user_id text, p_display_name text, p_pin text,
                                       p_question text, p_answer text)
returns json language plpgsql security definer set search_path = public, extensions as $$
begin
  if p_pin !~ '^\d{4}$' then raise exception 'PIN must be 4 digits'; end if;
  if exists (select 1 from users where user_id = p_user_id) then
    raise exception 'User ID already taken. Try a different name or mobile.';
  end if;
  insert into users (user_id, display_name, pin_hash, security_question, security_answer)
  values (p_user_id, trim(p_display_name), crypt(p_pin, gen_salt('bf')), coalesce(p_question, ''),
          case when coalesce(trim(p_answer), '') = '' then '' else crypt(lower(trim(p_answer)), gen_salt('bf')) end);
  return json_build_object('user_id', p_user_id, 'display_name', trim(p_display_name));
end $$;

-- ── sign in ──────────────────────────────────────────────────────────────────
create or replace function cd_login(p_user_id text, p_pin text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare u users;
begin
  select * into u from users where user_id = p_user_id;
  if not found then return json_build_object('error', 'User not found. Check your User ID.'); end if;
  if cd_locked(u) is not null then return cd_locked(u); end if;
  if u.pin_hash <> crypt(p_pin, u.pin_hash) then return cd_fail(p_user_id, 'Incorrect PIN'); end if;
  update users set failed_attempts = 0, locked_until = null where user_id = p_user_id;
  return json_build_object('user_id', u.user_id, 'display_name', u.display_name, 'created_at', u.created_at);
end $$;

-- ── forgot / change PIN ──────────────────────────────────────────────────────
create or replace function cd_reset_pin(p_user_id text, p_answer text, p_new_pin text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare u users;
begin
  if p_new_pin !~ '^\d{4}$' then return json_build_object('error', 'New PIN must be 4 digits'); end if;
  select * into u from users where user_id = p_user_id;
  if not found then return json_build_object('error', 'User not found'); end if;
  if cd_locked(u) is not null then return cd_locked(u); end if;
  if coalesce(u.security_answer, '') = ''
     or u.security_answer <> crypt(lower(trim(p_answer)), u.security_answer) then
    return cd_fail(p_user_id, 'Incorrect answer');
  end if;
  update users set pin_hash = crypt(p_new_pin, gen_salt('bf')), failed_attempts = 0, locked_until = null
   where user_id = p_user_id;
  return json_build_object('ok', true);
end $$;

-- ── change User ID (atomic: new row, repoint groups + members, drop old) ─────
create or replace function cd_rename_user(p_old text, p_new text, p_pin text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare u users;
begin
  if p_new !~ '^[a-z0-9_]{4,}$' then return json_build_object('error', 'Only lowercase letters, numbers and _ (min 4)'); end if;
  select * into u from users where user_id = p_old;
  if not found then return json_build_object('error', 'User not found'); end if;
  if cd_locked(u) is not null then return cd_locked(u); end if;
  if u.pin_hash <> crypt(p_pin, u.pin_hash) then return cd_fail(p_old, 'Incorrect PIN'); end if;
  if exists (select 1 from users where user_id = p_new) then
    return json_build_object('error', 'This User ID is already taken. Choose another.');
  end if;
  insert into users (user_id, display_name, pin_hash, mobile, security_question, security_answer, created_at)
  values (p_new, u.display_name, u.pin_hash, u.mobile, u.security_question, u.security_answer, u.created_at);
  update groups  set owner_id = p_new       where owner_id = p_old;
  update members set participant_id = p_new where participant_id = p_old;
  delete from users where user_id = p_old;
  return json_build_object('ok', true);
end $$;

revoke all on function cd_fail(text,text), cd_locked(users) from public, anon, authenticated;
grant execute on function cd_register(text,text,text,text,text), cd_login(text,text),
                          cd_reset_pin(text,text,text), cd_rename_user(text,text,text)
  to anon, authenticated;
