// The patient ID shown in the staff grid is customer_visits.user_id.
export function hasPatientId(alias:'v'|'cv'):string {
  return `(NULLIF(TRIM(REPLACE(REPLACE(REPLACE(${alias}.user_id,CHAR(9),''),CHAR(10),''),CHAR(13),'')), '') IS NOT NULL)`;
}
