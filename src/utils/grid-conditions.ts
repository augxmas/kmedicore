import type { Request } from 'express';

// Only server-defined expressions enter SQL. Values are bound for both count and data queries.
const visits = {
  doctor_name: 'd.name', manager_name: 'm.name', recruiter_name: 'r.company_name',
  treated_at: 'DATE(cv.treated_at)', treatment_discount_rate: 'COALESCE(cv.treatment_discount_rate,c.discount_rate,0)',
  payment_method: 'cv.payment_method', user_id: 'cv.user_id', hospital_patient_id: 'cv.hospital_patient_id',
  customer_note: 'cv.customer_note', nationality: 'cv.nationality', birth_ymd: 'cv.birth_ymd', mobile: 'cv.mobile',
};
const staff = { mobile: 's.mobile', created_at: 'DATE(s.created_at)' };
const fields = {
  campaigns: {
    customer_count: '(SELECT COUNT(*) FROM customer_visits v WHERE v.campaign_id=c.id)',
    collect_items: "CASE WHEN COALESCE(TRIM(c.collect_items),'')='' THEN 0 ELSE 1+LENGTH(c.collect_items)-LENGTH(REPLACE(c.collect_items,',','')) END",
    has_image: 'c.has_image', has_html: 'c.has_html', has_youtube: 'c.has_youtube',
    created_at: 'DATE(c.created_at)', discount_rate: 'c.discount_rate', total_fee: 'c.total_fee',
    payment_confirmed_at: 'DATE(c.payment_confirmed_at)',
  },
  doctors: { ...staff, license_no: 's.license_no', specialty: 's.specialty' },
  managers: { ...staff, department: 's.department', position: 's.position' },
  patients: {
    visited_at: 'DATE(cv.visited_at)', staff_name: 'pri.name', other_name: 'oth.name',
    patient_email: 'cv.email', patient_mobile: 'cv.mobile', nationality: 'cv.nationality', patient_user_id: 'cv.user_id',
    visit_type: "CASE WHEN cv.visit_type='treated' THEN 1 ELSE 0 END",
  },
  customers: {
    ...visits, visit_type: "CASE WHEN cv.visit_type='treated' THEN 1 ELSE 0 END",
    treatment_amount: 'cv.treatment_amount', payment_amount: 'cv.payment_amount', gender: 'cv.gender',
    phone: 'cv.phone', address: 'cv.address', postal_code: 'cv.postal_code', job: 'cv.job', company: 'cv.company',
  },
  groupedCustomers: {
    ...Object.fromEntries(Object.keys(visits).map(key => [key,key])),
    treated_at: 'DATE(treated_at)', treatment_discount_rate: 'COALESCE(treatment_discount_rate,campaign_discount_rate,0)',
    any_treated: 'any_treated', treated_amount: 'treated_amount', payment_amount_sum: 'payment_amount',
  },
  recruiters: {
    company_name: 'company_name', business_no: 'business_no', recruiter_license_no: 'recruiter_license_no',
    ceo_name: 'ceo_name', surety_bond_no: 'surety_bond_no', commission_rate: 'commission_rate',
    contact_name: 'contact_name', contact_email: 'contact_email', contact_mobile: 'contact_mobile', created_at: 'DATE(created_at)',
  },
  notices: { is_pinned: 'is_pinned', created_by: 'created_by', view_count: 'view_count', created_at: 'DATE(created_at)', updated_at: 'DATE(updated_at)' },
  videos: { title: 'title', author_name: 'author_name', memo: 'memo', created_at: 'DATE(created_at)' },
  surveys: { id: 'id', updated_at: 'DATE(updated_at)' },
  surveyCustomers: { name: 'name', user_id: 'user_id', hospital_serial: 'hospital_serial',
    mobile: 'mobile', submission_count: 'submission_count', last_submitted_at: 'DATE(last_submitted_at)' },
};
const exact = new Set(['id','any_treated','treated_amount','payment_amount_sum','submission_count','customer_count','collect_items','has_image','has_html','has_youtube','discount_rate',
  'total_fee','commission_rate','is_pinned','view_count','visit_type','treatment_amount','payment_amount','treatment_discount_rate']);

export function gridConditions(req: Request, params: any[], grid: keyof typeof fields) {
  let sql = '';
  for (const [key, expr] of Object.entries(fields[grid])) {
    const value = req.query['filter_' + key];
    if (typeof value !== 'string' || !value.trim()) continue;
    if (exact.has(key) && !Number.isFinite(Number(value))) return sql + ' AND 1=0';
    const equals = exact.has(key) || expr.startsWith('DATE(');
    sql += ' AND (' + expr + (equals ? ' = ?)' : ' LIKE ?)');
    params.push(exact.has(key) ? Number(value) : equals ? value.trim() : '%' + value.trim() + '%');
  }
  return sql;
}
