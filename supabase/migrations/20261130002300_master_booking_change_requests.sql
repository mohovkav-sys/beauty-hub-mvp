begin;

-- Мастер принимает или отклоняет запрос переноса; при принятии транзакционно проверяются расписание и конфликты, затем обновляется запись.
create or replace function public.master_resolve_booking_change_request(
  p_master_id uuid,
  p_request_id uuid,
  p_accept boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_request public.booking_change_requests%rowtype; -- Запрос переноса, связанный с записью мастера.
  v_booking public.bookings%rowtype; -- Полная строка записи клиента, над которой выполняется операция.
  v_duration integer; -- Продолжительность услуги в минутах для проверки занятости.
  v_local_start timestamp; -- Локальные дата и время слота без UTC-смещения.
  v_date date; -- Локальная календарная дата слота в часовом поясе мастера.
  v_window record; -- Рабочее окно мастера на целевую дату.
  v_timezone text; -- Часовой пояс мастера из профиля users.timezone.
begin
  select r.* into v_request
  from public.booking_change_requests r
  join public.bookings b on b.id = r.booking_id
  where r.id = p_request_id and b.master_id = p_master_id
  for update of r;
  if not found then raise exception 'change_request_not_found'; end if;
  if v_request.status <> 'pending' then raise exception 'change_request_already_resolved'; end if;

  select * into v_booking
  from public.bookings b
  where b.id = v_request.booking_id and b.master_id = p_master_id
  for update;
  if not found then raise exception 'booking_not_found'; end if;
  if v_booking.status not in ('pending','confirmed') then raise exception 'booking_not_reschedulable'; end if;

  if p_accept then
    if v_request.requested_slot_time <= now() then raise exception 'requested_time_expired'; end if;
    select coalesce(v_booking.duration_minutes, s.duration_max_minutes, s.duration_minutes)
      into v_duration
    from public.services s where s.id = v_booking.service_id;
    select u.timezone into v_timezone from public.users u where u.id = p_master_id;
    v_local_start := v_request.requested_slot_time at time zone coalesce(v_timezone, 'Europe/Moscow');
    v_date := v_local_start::date;

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_master_id::text || ':' || v_date::text, 0)
    );
    select * into v_window
    from private.bh_get_master_window(p_master_id, v_date) limit 1;
    if not found or v_window.is_working is distinct from true then
      raise exception 'master_not_working';
    end if;
    if v_local_start::time < v_window.start_time
      or v_local_start::time + make_interval(mins => v_duration) > v_window.end_time
      or mod(extract(epoch from (v_local_start::time - v_window.start_time))::integer, 900) <> 0 then
      raise exception 'slot_outside_working_hours';
    end if;
    if v_window.break_start is not null
      and v_local_start::time < v_window.break_end
      and v_local_start::time + make_interval(mins => v_duration) > v_window.break_start then
      raise exception 'slot_overlaps_break';
    end if;
    if exists (
      select 1
      from public.bookings b
      left join public.services old_s on old_s.id = b.service_id
      where b.master_id = p_master_id
        and b.id <> v_booking.id
        and b.status in ('pending','confirmed')
        and b.slot_time < v_request.requested_slot_time + make_interval(mins => v_duration)
        and b.slot_time + make_interval(mins => coalesce(b.duration_minutes, old_s.duration_max_minutes, old_s.duration_minutes, 0)) > v_request.requested_slot_time
    ) then
      raise exception 'slot_already_booked';
    end if;

    update public.bookings set slot_time = v_request.requested_slot_time where id = v_booking.id;
    update public.booking_change_requests set status = 'accepted', resolved_at = now() where id = p_request_id;
    update public.booking_change_requests
      set status = 'cancelled', resolved_at = now()
      where booking_id = v_booking.id and id <> p_request_id and status = 'pending';
  else
    update public.booking_change_requests set status = 'declined', resolved_at = now() where id = p_request_id;
  end if;
  return v_booking.id;
end;
$function$;

revoke all on function public.master_resolve_booking_change_request(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.master_resolve_booking_change_request(uuid, uuid, boolean) to service_role;

commit;