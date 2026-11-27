const signature = "pqe_control.command_lock_v1(uuid)";
export const controlCommandLockNamespace = "pqe.control.command:";
const body = `
BEGIN
  IF p_command_id IS NULL THEN
    RETURN QUERY SELECT false;
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('${controlCommandLockNamespace}' || p_command_id::text,0::bigint));
  RETURN QUERY SELECT true;
END;
`;

/** Hash collisions serialize commands conservatively; full command identity is checked separately. */
export const controlCommandLockDefinition = Object.freeze({
  signature,
  body,
  result: "TABLE(locked boolean)",
});

export const controlCommandLockCreateSql = `CREATE FUNCTION pqe_control.command_lock_v1(p_command_id uuid)
RETURNS TABLE(locked boolean)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_command_lock_v1$${body}$pqe_command_lock_v1$;
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${signature} TO pqe_control_writer;`;

export const controlCommandLockQuery = Object.freeze({
  name: "pqe_control_command_lock_v1",
  text: "SELECT locked FROM pqe_control.command_lock_v1($1::uuid)",
});
