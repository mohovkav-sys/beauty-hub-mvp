begin;

-- Сохраняем название и цену услуги на момент записи: последующие изменения прайса
-- не должны менять историю клиента или стоимость уже созданного визита.
alter table public.bookings
  add column if not exists service_title_snapshot text,
  add column if not exists price_snapshot numeric(12,2);

-- Заполняем снимки для старых записей текущими данными услуги, если они ещё доступны.
-- Для новых записей значения будут записываться атомарно в client_create_booking().
update public.bookings b
set service_title_snapshot = coalesce(b.service_title_snapshot, s.title),
    price_snapshot = coalesce(b.price_snapshot, s.price)
from public.services s
where s.id = b.service_id
  and (b.service_title_snapshot is null or b.price_snapshot is null);

comment on column public.bookings.service_title_snapshot is
  'Название услуги на момент оформления записи; не меняется при переименовании услуги.';
comment on column public.bookings.price_snapshot is
  'Стоимость услуги на момент оформления записи; не меняется при изменении прайса.';

-- Конфликты хранятся отдельно от статуса записи. Это позволяет подсвечивать запись
-- красным, не отменяя её и не меняя статус клиента.
create table if not exists public.booking_conflicts (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null,
  master_id uuid not null references public.users(id) on delete cascade,
  booking_id uuid not null references public.bookings(id) on delete cascade,
  conflict_type text not null check (
    conflict_type in (
      'schedule_closed',
      'service_duration_changed',
      'booking_duration_changed',
      'service_removed',
      'schedule_changed'
    )
  ),
  description text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references public.users(id) on delete set null,
  constraint booking_conflicts_resolved_pair_check
    check ((resolved_at is null and resolved_by is null) or resolved_at is not null)
);

create index if not exists booking_conflicts_master_active_idx
  on public.booking_conflicts(master_id, created_at desc)
  where resolved_at is null;

create index if not exists booking_conflicts_booking_active_idx
  on public.booking_conflicts(booking_id)
  where resolved_at is null;

create index if not exists booking_conflicts_batch_idx
  on public.booking_conflicts(batch_id);

alter table public.booking_conflicts enable row level security;
revoke all on public.booking_conflicts from public, anon, authenticated;
grant select, insert, update, delete on public.booking_conflicts to service_role;

-- При создании записи фиксируем название и стоимость услуги в той же транзакции,
-- что и сам визит. Часовой пояс берём из профиля мастера.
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
  v_duration integer;
  v_price numeric(12,2);
  v_service_title text;
  v_date date;
  v_local_start timestamp;
  v_window record;
  v_booking_id uuid;
  v_timezone text;
begin
  if not exists (
    select 1 from public.users u
    where u.id = p_client_id and u.role = 'client'
  ) then
    raise exception 'client_not_found';
  end if;

  if not exists (
    select 1 from public.users u
    where u.id = p_master_id and u.role = 'master'
  ) then
    raise exception 'master_not_found';
  end if;

  select coalesce(s.duration_max_minutes, s.duration_minutes), s.price, s.title
    into v_duration, v_price, v_service_title
  from public.services s
  where s.id = p_service_id
    and s.master_id = p_master_id
    and s.is_active = true;

  if v_duration is null then
    raise exception 'service_not_available';
  end if;

  select u.timezone into v_timezone
  from public.users u
  where u.id = p_master_id;

  v_timezone := coalesce(nullif(v_timezone, ''), 'Europe/Moscow');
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
    and v_local_start::time + make_interval(mins => v_duration) > v_window.break_start then
    raise exception 'slot_overlaps_break';
  end if;

  if exists (
    select 1
    from public.bookings b
    left join public.services old_s on old_s.id = b.service_id
    where b.master_id = p_master_id
      and b.status in ('pending', 'confirmed')
      and b.slot_time < p_slot_time + make_interval(mins => v_duration)
      and b.slot_time + make_interval(mins => coalesce(
        b.duration_minutes,
        old_s.duration_max_minutes,
        old_s.duration_minutes,
        0
      )) > p_slot_time
  ) then
    raise exception 'slot_already_booked';
  end if;

  insert into public.bookings (
    client_id,
    master_id,
    service_id,
    slot_time,
    status,
    duration_minutes,
    service_title_snapshot,
    price_snapshot
  )
  values (
    p_client_id,
    p_master_id,
    p_service_id,
    p_slot_time,
    'pending',
    v_duration,
    v_service_title,
    v_price
  )
  returning id into v_booking_id;

  return v_booking_id;
end;
$function$;

-- RPC вызывается только из защищённой Edge Function с service_role.
revoke all on function public.client_create_booking(uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.client_create_booking(uuid, uuid, uuid, timestamptz)
  to service_role;

-- Дедупликация вечерней сводки: одна отправка на мастера и локальную дату.
create table if not exists public.master_daily_digest_logs (
  id uuid primary key default gen_random_uuid(),
  master_id uuid not null references public.users(id) on delete cascade,
  local_date date not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  constraint master_daily_digest_logs_master_date_key unique(master_id, local_date)
);

create index if not exists master_daily_digest_logs_pending_idx
  on public.master_daily_digest_logs(master_id, local_date)
  where sent_at is null;

alter table public.master_daily_digest_logs enable row level security;
revoke all on public.master_daily_digest_logs from public, anon, authenticated;
grant select, insert, update, delete on public.master_daily_digest_logs to service_role;

commit;
