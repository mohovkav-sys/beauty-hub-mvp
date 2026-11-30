-- Conflict cards belong to the OTHER booking. Their description must name
-- the client whose duration was changed, not repeat the card owner's name.
DO $$
DECLARE
  v_definition text;
  v_old text := 'COALESCE(item->>''description'', ''Конфликт времени после изменения длительности.'')';
  v_new text := '''Пересечение с записью '' || COALESCE((
    SELECT u.full_name
    FROM public.bookings changed_booking
    LEFT JOIN public.users u ON u.id = changed_booking.client_id
    WHERE changed_booking.id = p_booking_id
  ), ''клиента'') || '' ('' || to_char(v_start AT TIME ZONE v_timezone, ''HH24:MI'') || '').''';
BEGIN
  SELECT pg_get_functiondef(
    'public.master_update_booking_duration(uuid,uuid,integer,boolean)'::regprocedure
  ) INTO v_definition;

  IF position(v_old in v_definition) > 0 THEN
    v_definition := replace(v_definition, v_old, v_new);
    EXECUTE v_definition;
  END IF;
END $$;

-- Correct already stored conflict descriptions from previous duration edits.
UPDATE public.booking_conflicts conflict_row
SET description =
  'Пересечение с записью ' || COALESCE(changed_client.full_name, 'клиента') ||
  ' (' || to_char(
    changed_booking.slot_time AT TIME ZONE COALESCE(NULLIF(master_user.timezone, ''), 'Europe/Moscow'),
    'HH24:MI'
  ) || ').'
FROM public.booking_conflicts changed_row
JOIN public.bookings changed_booking ON changed_booking.id = changed_row.booking_id
LEFT JOIN public.users changed_client ON changed_client.id = changed_booking.client_id
JOIN public.users master_user ON master_user.id = changed_booking.master_id
WHERE conflict_row.batch_id = changed_row.batch_id
  AND conflict_row.booking_id <> changed_row.booking_id
  AND changed_row.description LIKE 'Длительность записи принудительно изменена мастером%'
  AND conflict_row.description LIKE 'Пересечение с записью %';
