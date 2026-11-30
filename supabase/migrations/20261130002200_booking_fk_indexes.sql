
begin;
create index if not exists bookings_service_id_idx on public.bookings(service_id);
create index if not exists favorites_master_id_idx on public.favorites(master_id);

-- Повторно определяет безопасный сценарий запроса переноса: проверяет срок, новое время, расписание и конфликты.
create or replace function public.client_request_reschedule(
  p_client_id uuid,
  p_booking_id uuid,
  p_requested_slot_time timestamptz
)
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
  select * into v_booking from public.bookings b
  where b.id=p_booking_id and b.client_id=p_client_id for update;
  if not found then raise exception 'booking_not_found'; end if;
  if v_booking.status not in ('pending','confirmed') then raise exception 'booking_not_reschedulable'; end if;
  if v_booking.slot_time<now()+interval '3 hours' then raise exception 'reschedule_window_closed'; end if;
  if p_requested_slot_time<=now() or p_requested_slot_time=v_booking.slot_time then raise exception 'invalid_requested_time'; end if;
  select coalesce(v_booking.duration_minutes,s.duration_max_minutes,s.duration_minutes) into v_duration
  from public.services s where s.id=v_booking.service_id;
  select u.timezone into v_timezone from public.users u where u.id=v_booking.master_id;
  v_local_start:=p_requested_slot_time at time zone v_timezone;
  v_date:=v_local_start::date;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_booking.master_id::text||':'||v_date::text,0));
  select * into v_window from private.bh_get_master_window(v_booking.master_id,v_date) limit 1;
  if not found or v_window.is_working is distinct from true then raise exception 'master_not_working'; end if;
  if v_local_start::time<v_window.start_time
    or v_local_start::time+make_interval(mins=>v_duration)>v_window.end_time
    or mod(extract(epoch from (v_local_start::time-v_window.start_time))::integer,900)<>0 then
    raise exception 'slot_outside_working_hours';
  end if;
  if v_window.break_start is not null and v_local_start::time<v_window.break_end
    and v_local_start::time+make_interval(mins=>v_duration)>v_window.break_start then raise exception 'slot_overlaps_break'; end if;
  if exists(select 1 from public.bookings b left join public.services old_s on old_s.id=b.service_id
    where b.master_id=v_booking.master_id and b.id<>p_booking_id and b.status in ('pending','confirmed')
      and b.slot_time<p_requested_slot_time+make_interval(mins=>v_duration)
      and b.slot_time+make_interval(mins=>coalesce(b.duration_minutes,old_s.duration_max_minutes,old_s.duration_minutes,0))>p_requested_slot_time)
    then raise exception 'slot_already_booked'; end if;
  insert into public.booking_change_requests(booking_id,requested_slot_time)
  values(p_booking_id,p_requested_slot_time) returning id into v_request_id;
  return v_request_id;
end;
$function$;
revoke all on function public.client_request_reschedule(uuid,uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.client_request_reschedule(uuid,uuid,timestamptz) to service_role;
commit;