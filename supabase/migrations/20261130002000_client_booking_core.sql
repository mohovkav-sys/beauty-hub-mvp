
begin;

alter table public.bookings
  drop constraint if exists bookings_status_check;
alter table public.bookings
  add constraint bookings_status_check
  check (status in ('pending','confirmed','cancelled','completed'));
alter table public.bookings
  alter column status set default 'pending';

create table if not exists public.master_working_hours (
  id uuid primary key default gen_random_uuid(),
  master_id uuid not null references public.users(id) on delete cascade,
  weekday smallint not null check (weekday between 0 and 6),
  is_working boolean not null default true,
  start_time time,
  end_time time,
  break_start time,
  break_end time,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint master_working_hours_window_check check (
    (is_working = false and start_time is null and end_time is null)
    or
    (is_working = true and start_time is not null and end_time is not null and end_time > start_time)
  ),
  constraint master_working_hours_break_check check (
    (break_start is null and break_end is null)
    or
    (break_start is not null and break_end is not null
      and start_time is not null and end_time is not null
      and break_start >= start_time and break_end > break_start and break_end <= end_time)
  ),
  constraint master_working_hours_master_weekday_key unique(master_id, weekday)
);

create table if not exists public.master_schedule_overrides (
  id uuid primary key default gen_random_uuid(),
  master_id uuid not null references public.users(id) on delete cascade,
  work_date date not null,
  is_working boolean not null default true,
  start_time time,
  end_time time,
  break_start time,
  break_end time,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint master_schedule_overrides_window_check check (
    (is_working = false and start_time is null and end_time is null)
    or
    (is_working = true and start_time is not null and end_time is not null and end_time > start_time)
  ),
  constraint master_schedule_overrides_break_check check (
    (break_start is null and break_end is null)
    or
    (break_start is not null and break_end is not null
      and start_time is not null and end_time is not null
      and break_start >= start_time and break_end > break_start and break_end <= end_time)
  ),
  constraint master_schedule_overrides_master_date_key unique(master_id, work_date)
);

create table if not exists public.favorites (
  client_id uuid not null references public.users(id) on delete cascade,
  master_id uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (client_id, master_id),
  constraint favorites_not_self check (client_id <> master_id)
);

create table if not exists public.booking_change_requests (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  requested_slot_time timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending','accepted','declined','cancelled')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create unique index if not exists booking_change_requests_one_pending_idx
  on public.booking_change_requests(booking_id) where status = 'pending';

create index if not exists bookings_master_slot_idx
  on public.bookings(master_id, slot_time) where status in ('pending','confirmed');
create index if not exists bookings_client_slot_idx
  on public.bookings(client_id, slot_time);
create index if not exists services_master_active_idx
  on public.services(master_id, is_active);
create index if not exists master_working_hours_master_idx
  on public.master_working_hours(master_id);
create index if not exists master_schedule_overrides_master_date_idx
  on public.master_schedule_overrides(master_id, work_date);
create index if not exists booking_change_requests_booking_idx
  on public.booking_change_requests(booking_id, created_at desc);

-- Получает эффективное рабочее окно мастера на дату: индивидуальное исключение имеет приоритет над недельным шаблоном.
create or replace function private.bh_get_master_window(p_master_id uuid, p_date date)
returns table(is_working boolean, start_time time, end_time time, break_start time, break_end time)
language plpgsql
security definer
set search_path = ''
as $function$
begin
  return query
    select o.is_working, o.start_time, o.end_time, o.break_start, o.break_end
    from public.master_schedule_overrides o
    where o.master_id = p_master_id and o.work_date = p_date;

  if found then return; end if;

  return query
    select w.is_working, w.start_time, w.end_time, w.break_start, w.break_end
    from public.master_working_hours w
    where w.master_id = p_master_id
      and w.weekday = extract(dow from p_date)::smallint;
end;
$function$;

-- Рассчитывает будущие свободные интервалы мастера для активной услуги с учётом часового пояса, перерыва и пересечений записей.
create or replace function public.client_get_availability(
  p_master_id uuid,
  p_service_id uuid,
  p_date date
)
returns table(slot_time timestamptz)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_duration integer; -- Продолжительность услуги в минутах, учитываемая при проверке занятости.
  v_window record; -- Рабочее окно мастера на целевую дату: начало, конец и перерыв.
  v_timezone text := 'Asia/Irkutsk'; -- Часовой пояс расчёта; в последующей миграции заменён чтением профиля мастера.
begin
  select coalesce(s.duration_max_minutes, s.duration_minutes)
    into v_duration
  from public.services s
  join public.users m on m.id = s.master_id and m.role = 'master'
  where s.id = p_service_id and s.master_id = p_master_id and s.is_active = true;

  if v_duration is null then
    raise exception 'service_not_available';
  end if;

  select * into v_window
  from private.bh_get_master_window(p_master_id, p_date)
  limit 1;

  if not found or v_window.is_working is distinct from true then
    return;
  end if;

  return query
  with candidates as (
    select (p_date::timestamp + v_window.start_time + n * interval '15 minutes') as local_start
    from generate_series(
      0,
      greatest(0, floor(extract(epoch from (v_window.end_time - v_window.start_time)) / 900)::integer)
    ) as g(n)
  )
  select c.local_start at time zone v_timezone
  from candidates c
  where c.local_start + make_interval(mins => v_duration) <= p_date::timestamp + v_window.end_time
    and (
      v_window.break_start is null
      or not (
        c.local_start < p_date::timestamp + v_window.break_end
        and c.local_start + make_interval(mins => v_duration) > p_date::timestamp + v_window.break_start
      )
    )
    and not exists (
      select 1
      from public.bookings b
      left join public.services old_s on old_s.id = b.service_id
      where b.master_id = p_master_id
        and b.status in ('pending','confirmed')
        and b.slot_time < ((c.local_start + make_interval(mins => v_duration)) at time zone v_timezone)
        and b.slot_time + make_interval(mins => coalesce(b.duration_minutes, old_s.duration_max_minutes, old_s.duration_minutes, 0))
            > (c.local_start at time zone v_timezone)
    )
    and (c.local_start at time zone v_timezone) > now()
  order by c.local_start;
end;
$function$;

-- Атомарно проверяет клиента, мастера, услугу, рабочее окно и пересечения, затем создаёт заявку со статусом pending.
create or replace function public.client_create_booking(
  p_client_id uuid,
  p_master_id uuid,
  p_service_id uuid,
  p_slot_time timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_duration integer; -- Продолжительность услуги в минутах, учитываемая при проверке занятости.
  v_date date; -- Локальная календарная дата выбранного момента в часовом поясе мастера.
  v_local_start timestamp; -- Локальное дата-время слота без часового смещения.
  v_window record; -- Рабочее окно мастера на целевую дату: начало, конец и перерыв.
  v_booking_id uuid; -- ID созданной записи, возвращаемый вызывающему API.
  v_timezone text := 'Asia/Irkutsk'; -- Часовой пояс расчёта; в последующей миграции заменён чтением профиля мастера.
begin
  if not exists (select 1 from public.users u where u.id=p_client_id and u.role='client') then
    raise exception 'client_not_found';
  end if;
  if not exists (select 1 from public.users u where u.id=p_master_id and u.role='master') then
    raise exception 'master_not_found';
  end if;

  select coalesce(s.duration_max_minutes, s.duration_minutes)
    into v_duration
  from public.services s
  where s.id=p_service_id and s.master_id=p_master_id and s.is_active=true;
  if v_duration is null then raise exception 'service_not_available'; end if;

  v_local_start := p_slot_time at time zone v_timezone;
  v_date := v_local_start::date;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_master_id::text || ':' || v_date::text, 0)
  );

  select * into v_window
  from private.bh_get_master_window(p_master_id, v_date)
  limit 1;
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
    and (v_local_start::time + make_interval(mins => v_duration)) > v_window.break_start then
    raise exception 'slot_overlaps_break';
  end if;

  if exists (
    select 1
    from public.bookings b
    left join public.services old_s on old_s.id=b.service_id
    where b.master_id=p_master_id
      and b.status in ('pending','confirmed')
      and b.slot_time < p_slot_time + make_interval(mins => v_duration)
      and b.slot_time + make_interval(mins => coalesce(b.duration_minutes, old_s.duration_max_minutes, old_s.duration_minutes, 0)) > p_slot_time
  ) then
    raise exception 'slot_already_booked';
  end if;

  insert into public.bookings(client_id, master_id, service_id, slot_time, status, duration_minutes)
  values(p_client_id, p_master_id, p_service_id, p_slot_time, 'pending', v_duration)
  returning id into v_booking_id;

  return v_booking_id;
end;
$function$;

-- Проверяет принадлежность записи клиенту и трёхчасовое окно, отменяет запись и открытые запросы переноса.
create or replace function public.client_cancel_booking(
  p_client_id uuid,
  p_booking_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_booking public.bookings%rowtype; -- Полная строка записи, принадлежащей клиенту.
begin
  select * into v_booking
  from public.bookings b
  where b.id=p_booking_id and b.client_id=p_client_id
  for update;

  if not found then raise exception 'booking_not_found'; end if;
  if v_booking.status not in ('pending','confirmed') then raise exception 'booking_not_cancellable'; end if;
  if v_booking.slot_time < now() + interval '3 hours' then raise exception 'cancellation_window_closed'; end if;

  update public.bookings
  set status='cancelled'
  where id=p_booking_id;

  update public.booking_change_requests
  set status='cancelled', resolved_at=now()
  where booking_id=p_booking_id and status='pending';

  return true;
end;
$function$;

-- Проверяет возможность переноса записи клиента и создаёт ожидающий решения мастера запрос нового времени.
create or replace function public.client_request_reschedule(
  p_client_id uuid,
  p_booking_id uuid,
  p_requested_slot_time timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_booking public.bookings%rowtype; -- Полная строка записи, принадлежащей клиенту.
  v_duration integer; -- Продолжительность услуги в минутах, учитываемая при проверке занятости.
  v_local_start timestamp; -- Локальное дата-время слота без часового смещения.
  v_date date; -- Локальная календарная дата выбранного момента в часовом поясе мастера.
  v_window record; -- Рабочее окно мастера на целевую дату: начало, конец и перерыв.
  v_request_id uuid; -- ID созданного запроса переноса.
  v_timezone text := 'Asia/Irkutsk'; -- Часовой пояс расчёта; в последующей миграции заменён чтением профиля мастера.
begin
  select * into v_booking
  from public.bookings b
  where b.id=p_booking_id and b.client_id=p_client_id
  for update;

  if not found then raise exception 'booking_not_found'; end if;
  if v_booking.status not in ('pending','confirmed') then raise exception 'booking_not_reschedulable'; end if;
  if v_booking.slot_time < now() + interval '3 hours' then raise exception 'reschedule_window_closed'; end if;
  if p_requested_slot_time <= now() then raise exception 'invalid_requested_time'; end if;

  select coalesce(v_booking.duration_minutes, s.duration_max_minutes, s.duration_minutes)
    into v_duration
  from public.services s where s.id=v_booking.service_id;

  v_local_start := p_requested_slot_time at time zone v_timezone;
  v_date := v_local_start::date;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_booking.master_id::text || ':' || v_date::text, 0)
  );

  select * into v_window
  from private.bh_get_master_window(v_booking.master_id, v_date)
  limit 1;
  if not found or v_window.is_working is distinct from true then raise exception 'master_not_working'; end if;

  if v_local_start::time < v_window.start_time
    or v_local_start::time + make_interval(mins => v_duration) > v_window.end_time
    or mod(extract(epoch from (v_local_start::time - v_window.start_time))::integer, 900) <> 0 then
    raise exception 'slot_outside_working_hours';
  end if;

  if v_window.break_start is not null
    and v_local_start::time < v_window.break_end
    and (v_local_start::time + make_interval(mins => v_duration)) > v_window.break_start then
    raise exception 'slot_overlaps_break';
  end if;

  if exists (
    select 1 from public.bookings b
    left join public.services old_s on old_s.id=b.service_id
    where b.master_id=v_booking.master_id and b.id<>p_booking_id
      and b.status in ('pending','confirmed')
      and b.slot_time < p_requested_slot_time + make_interval(mins => v_duration)
      and b.slot_time + make_interval(mins => coalesce(b.duration_minutes, old_s.duration_max_minutes, old_s.duration_minutes, 0)) > p_requested_slot_time
  ) then raise exception 'slot_already_booked'; end if;

  insert into public.booking_change_requests(booking_id, requested_slot_time)
  values(p_booking_id, p_requested_slot_time)
  returning id into v_request_id;

  return v_request_id;
end;
$function$;

alter table public.master_working_hours enable row level security;
alter table public.master_schedule_overrides enable row level security;
alter table public.favorites enable row level security;
alter table public.booking_change_requests enable row level security;

revoke all on public.master_working_hours, public.master_schedule_overrides, public.favorites, public.booking_change_requests from anon, authenticated;
grant all on public.master_working_hours, public.master_schedule_overrides, public.favorites, public.booking_change_requests to service_role;

revoke all on public.users, public.services, public.schedule, public.bookings from anon, authenticated;
do $block$
declare p record;
begin
  for p in
    select schemaname, tablename, policyname
    from pg_catalog.pg_policies
    where schemaname='public'
      and tablename in ('users','services','schedule','bookings')
  loop
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end;
$block$;

revoke all on function private.bh_get_master_window(uuid,date) from public, anon, authenticated;
revoke all on function public.client_get_availability(uuid,uuid,date) from public, anon, authenticated;
revoke all on function public.client_create_booking(uuid,uuid,uuid,timestamptz) from public, anon, authenticated;
revoke all on function public.client_cancel_booking(uuid,uuid) from public, anon, authenticated;
revoke all on function public.client_request_reschedule(uuid,uuid,timestamptz) from public, anon, authenticated;
grant execute on function public.client_get_availability(uuid,uuid,date) to service_role;
grant execute on function public.client_create_booking(uuid,uuid,uuid,timestamptz) to service_role;
grant execute on function public.client_cancel_booking(uuid,uuid) to service_role;
grant execute on function public.client_request_reschedule(uuid,uuid,timestamptz) to service_role;

grant select, insert, update, delete on public.users, public.services, public.schedule, public.bookings to service_role;
commit;
