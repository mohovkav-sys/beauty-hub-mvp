begin;
-- Возвращает внешний ID подтверждённого мессенджера указанного пользователя и провайдера для серверной доставки уведомлений.
create or replace function public.auth_get_user_messenger(
  p_public_user_id uuid,
  p_provider text
)
returns text
language sql
security definer
set search_path = ''
as $function$
  select m.external_user_id
  from private.user_messengers m
  where m.public_user_id = p_public_user_id
    and m.provider = p_provider
    and m.verified_at is not null
  order by m.verified_at desc
  limit 1;
$function$;
revoke all on function public.auth_get_user_messenger(uuid, text) from public, anon, authenticated;
grant execute on function public.auth_get_user_messenger(uuid, text) to service_role;
commit;