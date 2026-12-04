-- Allow the authenticated server API role to read the master's effective work window
-- while executing master_update_booking_duration.
GRANT EXECUTE ON FUNCTION private.bh_get_master_window(uuid, date) TO service_role;
