
begin;
alter table public.users
  add column if not exists timezone text not null default 'Europe/Moscow';
alter table public.users
  add constraint users_timezone_check
  check (timezone in ('Europe/Kaliningrad','Europe/Moscow','Europe/Samara','Asia/Yekaterinburg','Asia/Omsk','Asia/Krasnoyarsk','Asia/Irkutsk','Asia/Yakutsk','Asia/Vladivostok','Asia/Magadan','Asia/Kamchatka'))
  not valid;
alter table public.users validate constraint users_timezone_check;

-- Возвращает рабочее окно мастера с приоритетом индивидуального исключения.
create or replace function private.bh_get_master_window(p_master_id uuid, p_date date)
returns table(is_working boolean, start_time time, end_time time, break_start time, break_end time)
language plpgsql security definer set search_path = ''
as $function$
begin
  return query select o.is_working,o.start_time,o.end_time,o.break_start,o.break_end
    from public.master_schedule_overrides o where o.master_id=p_master_id and o.work_date=p_date;
  if found then return; end if;
  return query select w.is_working,w.start_time,w.end_time,w.break_start,w.break_end
    from public.master_working_hours w
    where w.master_id=p_master_id and w.weekday=extract(dow from p_date)::smallint;
end;
$function$;

-- Рассчитывает доступные интервалы в часовом поясе, сохранённом в профиле мастера.
create or replace function public.client_get_availability(p_master_id uuid,p_service_id uuid,p_date date)
returns table(slot_time timestamptz)
language plpgsql security definer set search_path = ''
as $function$
declare
  v_duration integer; -- Продолжительность услуги в минутах для проверки занятости.
  v_window record; -- Рабочее окно мастера на целевую дату.
  v_timezone text; -- Часовой пояс мастера из профиля users.timezone.
begin
  select coalesce(s.duration_max_minutes,s.duration_minutes) into v_duration
  from public.services s join public.users m on m.id=s.master_id and m.role='master'
  where s.id=p_service_id and s.master_id=p_master_id and s.is_active=true;
  if v_duration is null then raise exception 'service_not_available'; end if;
  select u.timezone into v_timezone from public.users u where u.id=p_master_id;
  select * into v_window from private.bh_get_master_window(p_master_id,p_date) limit 1;
  if not found or v_window.is_working is distinct from true then return; end if;

  return query
  with candidates as (
    select (p_date::timestamp + v_window.start_time + n*interval '15 minutes') local_start
    from generate_series(0,greatest(0,floor(extract(epoch from (v_window.end_time-v_window.start_time))/900)::integer)) g(n)
  )
  select c.local_start at time zone v_timezone
  from candidates c
  where c.local_start+make_interval(mins=>v_duration)<=p_date::timestamp+v_window.end_time
    and (v_window.break_start is null or not (
      c.local_start<p_date::timestamp+v_window.break_end
      and c.local_start+make_interval(mins=>v_duration)>p_date::timestamp+v_window.break_start))
    and not exists (
      select 1 from public.bookings b left join public.services old_s on old_s.id=b.service_id
      where b.master_id=p_master_id and b.status in ('pending','confirmed')
        and b.slot_time<(c.local_start+make_interval(mins=>v_duration)) at time zone v_timezone
        and b.slot_time+make_interval(mins=>coalesce(b.duration_minutes,old_s.duration_max_minutes,old_s.duration_minutes,0))
          > c.local_start at time zone v_timezone)
    and (c.local_start at time zone v_timezone)>now()
  order by c.local_start;
end;
$function$;

-- Создаёт запись в локальном времени мастера после транзакционной проверки доступности.
create or replace function public.client_create_booking(p_client_id uuid,p_master_id uuid,p_service_id uuid,p_slot_time timestamptz)
returns uuid language plpgsql security definer set search_path = ''
as $function$
declare
  v_duration integer; -- Продолжительность услуги в минутах для проверки занятости.
  v_date date; -- Локальная календарная дата слота в часовом поясе мастера.
  v_local_start timestamp; -- Локальные дата и время слота без UTC-смещения.
  v_window record; -- Рабочее окно мастера на целевую дату.
  v_booking_id uuid; -- ID созданной записи.
  v_timezone text; -- Часовой пояс мастера из профиля users.timezone.
begin
  if not exists(select 1 from public.users u where u.id=p_client_id and u.role='client') then raise exception 'client_not_found'; end if;
  if not exists(select 1 from public.users u where u.id=p_master_id and u.role='master') then raise exception 'master_not_found'; end if;
  select coalesce(s.duration_max_minutes,s.duration_minutes) into v_duration
    from public.services s where s.id=p_service_id and s.master_id=p_master_id and s.is_active=true;
  if v_duration is null then raise exception 'service_not_available'; end if;
  select u.timezone into v_timezone from public.users u where u.id=p_master_id;
  v_local_start:=p_slot_time at time zone v_timezone; v_date:=v_local_start::date;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_master_id::text||':'||v_date::text,0));
  select * into v_window from private.bh_get_master_window(p_master_id,v_date) limit 1;
  if not found or v_window.is_working is distinct from true then raise exception 'master_not_working'; end if;
  if v_local_start::time<v_window.start_time or v_local_start::time+make_interval(mins=>v_duration)>v_window.end_time
    or mod(extract(epoch from (v_local_start::time-v_window.start_time))::integer,900)<>0 then raise exception 'slot_outside_working_hours'; end if;
  if v_window.break_start is not null and v_local_start::time<v_window.break_end
    and v_local_start::time+make_interval(mins=>v_duration)>v_window.break_start then raise exception 'slot_overlaps_break'; end if;
  if exists(select 1 from public.bookings b left join public.services old_s on old_s.id=b.service_id
    where b.master_id=p_master_id and b.status in ('pending','confirmed')
      and b.slot_time<p_slot_time+make_interval(mins=>v_duration)
      and b.slot_time+make_interval(mins=>coalesce(b.duration_minutes,old_s.duration_max_minutes,old_s.duration_minutes,0))>p_slot_time)
    then raise exception 'slot_already_booked'; end if;
  insert into public.bookings(client_id,master_id,service_id,slot_time,status,duration_minutes)
    values(p_client_id,p_master_id,p_service_id,p_slot_time,'pending',v_duration) returning id into v_booking_id;
  return v_booking_id;
end;
$function$;

-- Создаёт запрос переноса после проверки локального расписания мастера и занятости.
create or replace function public.client_request_reschedule(p_client_id uuid,p_booking_id uuid,p_requested_slot_time timestamptz)
returns uuid language plpgsql security definer set search_path = ''
as $function$
declare
  v_booking public.bookings%rowtype; -- Полная строка записи клиента, над которой выполняется операция.
  v_duration integer; -- Продолжительность услуги в минутах для проверки занятости.
  v_local_start timestamp; -- Локальные дата и время слота без UTC-смещения.
  v_date date; -- Локальная календарная дата слота в часовом поясе мастера.
  v_window record; -- Рабочее окно мастера на целевую дату.
  v_request_id uuid; -- ID созданного запроса переноса.
  v_timezone text; -- Часовой пояс мастера из профиля users.timezone.
begin
  select * into v_booking from public.bookings b where b.id=p_booking_id and b.client_id=p_client_id for update;
  if not found then raise exception 'booking_not_found'; end if;
  if v_booking.status not in ('pending','confirmed') then raise exception 'booking_not_reschedulable'; end if;
  if v_booking.slot_time<now()+interval '3 hours' then raise exception 'reschedule_window_closed'; end if;
  if p_requested_slot_time<=now() then raise exception 'invalid_requested_time'; end if;
  select coalesce(v_booking.duration_minutes,s.duration_max_minutes,s.duration_minutes) into v_duration
    from public.services s where s.id=v_booking.service_id;
  select u.timezone into v_timezone from public.users u where u.id=v_booking.master_id;
  v_local_start:=p_requested_slot_time at time zone v_timezone; v_date:=v_local_start::date;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_booking.master_id::text||':'||v_date::text,0));
  select * into v_window from private.bh_get_master_window(v_booking.master_id,v_date) limit 1;
  if not found or v_window.is_working is distinct from true then raise exception 'master_not_working'; end if;
  if v_local_start::time<v_window.start_time or v_local_start::time+make_interval(mins=>v_duration)>v_window.end_time
    or mod(extract(epoch from (v_local_start::time-v_window.start_time))::integer,900)<>0 then raise exception 'slot_outside_working_hours'; end if;
  if v_window.break_start is not null and v_local_start::time<v_window.break_end
    and v_local_start::time+make_interval(mins=>v_duration)>v_window.break_start then raise exception 'slot_overlaps_break'; end if;
  if exists(select 1 from public.bookings b left join public.services old_s on old_s.id=b.service_id
    where b.master_id=v_booking.master_id and b.id<>p_booking_id and b.status in ('pending','confirmed')
      and b.slot_time<p_requested_slot_time+make_interval(mins=>v_duration)
      and b.slot_time+make_interval(mins=>coalesce(b.duration_minutes,old_s.duration_max_minutes,old_s.duration_minutes,0))>p_requested_slot_time)
    then raise exception 'slot_already_booked'; end if;
  insert into public.booking_change_requests(booking_id,requested_slot_time) values(p_booking_id,p_requested_slot_time) returning id into v_request_id;
  return v_request_id;
end;
$function$;

revoke all on function private.bh_get_master_window(uuid,date) from public,anon,authenticated;
revoke all on function public.client_get_availability(uuid,uuid,date) from public,anon,authenticated;
revoke all on function public.client_create_booking(uuid,uuid,uuid,timestamptz) from public,anon,authenticated;
revoke all on function public.client_cancel_booking(uuid,uuid) from public,anon,authenticated;
revoke all on function public.client_request_reschedule(uuid,uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.client_get_availability(uuid,uuid,date) to service_role;
grant execute on function public.client_create_booking(uuid,uuid,uuid,timestamptz) to service_role;
grant execute on function public.client_cancel_booking(uuid,uuid) to service_role;
grant execute on function public.client_request_reschedule(uuid,uuid,timestamptz) to service_role;
alter table public.users drop constraint if exists users_timezone_check;
commit;