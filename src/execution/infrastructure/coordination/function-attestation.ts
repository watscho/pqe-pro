import * as z from "zod";
import { authorityEpochFenceQualification } from "./authority-epoch-fence.ts";

const componentSchema = z.enum([
  "operations_v6",
  "operations_v7",
  "operations_v8",
  "outcome_lookup_v1",
  "outcome_lookup_v2",
  "registered_session_borrow_v1",
  "registered_session_borrow_v2",
]);

/** Fixed component metadata only; callers cannot select an arbitrary relation or function set. */
export function controlFunctionAttestationSql(raw: unknown): string {
  const component = componentSchema.parse(raw);

  let ledger: string;
  let count: number;

  if (
    component === "operations_v6" ||
    component === "operations_v7" ||
    component === "operations_v8" ||
    component === "registered_session_borrow_v2" ||
    component === "registered_session_borrow_v1"
  ) {
    ledger = "pqe_control.operation_function_installations";
    count = 1;

    if (component === "operations_v6") {
      count = 4;
    } else if (component === "operations_v7" || component === "operations_v8") {
      count = 5;
    }
  } else {
    ledger = "pqe_control.outcome_lookup_installations";
    count = 1;
  }

  const indexGuard =
    component === "operations_v8" || component === "registered_session_borrow_v2"
      ? `\n  AND ${authorityEpochFenceQualification}`
      : "";
  const boundsCurrentStartup =
    component === "operations_v8" ||
    component === "outcome_lookup_v2" ||
    component === "registered_session_borrow_v2";
  const expectedLimit = boundsCurrentStartup
    ? `\n  -- Keep an overflow row for exact-count rejection while bounding catalog lookup planning.\n  LIMIT ${count + 1}`
    : "";

  return String.raw`
WITH installation AS MATERIALIZED (
  SELECT installed_by FROM ${ledger} WHERE version=$1 AND digest=$2
), expected AS MATERIALIZED (
  SELECT * FROM jsonb_to_recordset($3::jsonb) AS e(signature text,body text,result text)${expectedLimit}
), facts AS MATERIALIZED (
  SELECT e.signature,p.oid,p.prosrc,p.provolatile,p.prosecdef,p.proparallel,p.proconfig,p.proowner,
    l.lanname,n.nspowner,e.body,e.result,pg_get_function_result(p.oid) AS actual_returns,
    (SELECT bool_or(a.grantee=0 AND a.privilege_type='EXECUTE')
      FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) AS a) AS public_execute,
    (SELECT bool_or(a.privilege_type='EXECUTE' AND a.grantee NOT IN (p.proowner,'pqe_control_writer'::regrole))
      FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) AS a) AS unexpected_execute
  FROM expected AS e LEFT JOIN pg_proc AS p ON p.oid=to_regprocedure(e.signature)
  LEFT JOIN pg_language AS l ON l.oid=p.prolang
  LEFT JOIN pg_namespace AS n ON n.oid=p.pronamespace
)
SELECT EXISTS(SELECT 1 FROM installation) AND (SELECT count(*) FROM expected)=${count}
  AND NOT EXISTS(SELECT 1 FROM facts AS f WHERE f.oid IS NULL OR f.prosrc IS DISTINCT FROM f.body
    OR f.provolatile <> 'v' OR f.prosecdef OR f.proparallel <> 'u' OR f.lanname <> 'plpgsql'
    OR f.proowner IS DISTINCT FROM f.nspowner
    OR f.proowner IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname=(SELECT installed_by FROM installation))
    OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pqe_control, pg_temp']::text[]
    OR f.public_execute IS DISTINCT FROM false OR f.unexpected_execute IS DISTINCT FROM false
    OR f.actual_returns IS DISTINCT FROM f.result
    OR NOT has_function_privilege(current_user,f.oid,'EXECUTE')
    OR EXISTS(SELECT 1 FROM pg_roles AS denied WHERE denied.rolname IN ('pqe_pro_reader','pqe_provider_writer')
      AND has_function_privilege(denied.oid,f.oid,'EXECUTE')))
  AND NOT has_table_privilege(current_user,'${ledger}','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')${indexGuard} AS qualified`;
}
