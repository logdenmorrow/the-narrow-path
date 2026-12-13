begin;

create function public.list_due_notification_reminders(
  p_window_start timestamptz,
  p_now timestamptz
)
returns table (
  reminder_slot_id uuid,
  reminder_type text,
  user_id uuid,
  reminder_date date,
  local_time text,
  timezone text,
  sort_order integer
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  slot_zone text;
  start_local timestamp;
  end_local timestamp;
  start_minute_end time;
  end_minute_end time;
begin
  -- Seek through distinct zones using the existing enabled (timezone, local_time)
  -- index. Each zone then needs at most two time ranges, even across midnight.
  for slot_zone in
    with recursive zones(zone) as (
      select min(s.timezone)
      from public.notification_reminder_slots s
      where s.enabled
      union all
      select next_zone.zone
      from zones z
      cross join lateral (
        select s.timezone as zone
        from public.notification_reminder_slots s
        where s.enabled and s.timezone > z.zone
        order by s.timezone
        limit 1
      ) next_zone
    )
    select z.zone from zones z where z.zone is not null
  loop
    begin
      start_local := p_window_start at time zone slot_zone;
      end_local := p_now at time zone slot_zone;
    exception when invalid_parameter_value then
      -- Ignore legacy timezone values that cannot be converted.
      continue;
    end;

    -- The original scheduler compares wall-clock minutes, with an exclusive
    -- start and inclusive end. Keep that behavior at DST transitions as well.
    start_minute_end := (date_trunc('minute', start_local) + interval '59.999999 seconds')::time;
    end_minute_end := (date_trunc('minute', end_local) + interval '59.999999 seconds')::time;

    return query
      select s.id, s.reminder_type, s.user_id, candidate.send_date,
        left(s.local_time::text, 5), s.timezone, s.sort_order
      from (values
        (start_local::date, start_minute_end,
          case when start_local::date = end_local::date then end_minute_end else time '23:59:59.999999' end),
        (end_local::date, null::time, least(start_minute_end, end_minute_end))
      ) candidate(send_date, after_time, through_time)
      join public.notification_reminder_slots s
        on s.enabled and s.timezone = slot_zone
        and (candidate.after_time is null or s.local_time > candidate.after_time)
        and s.local_time <= candidate.through_time
      where candidate.after_time is not null or start_local::date <> end_local::date;
  end loop;
end;
$$;

revoke execute on function public.list_due_notification_reminders(timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.list_due_notification_reminders(timestamptz, timestamptz)
  to service_role;

commit;
