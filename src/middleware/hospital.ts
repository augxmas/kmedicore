import { Request, Response, NextFunction } from 'express';
import pool, { getIsSqlite } from '../config/database';

export function hospitalId(req: Request): number {
  return Number((req.session as any).selectedHospital?.id);
}

// Only a currently approved relationship can issue or read hospital records.
export async function requireHospital(req: Request, res: Response, next: NextFunction) {
  const {advertiser,user} = req.session as any;
  const id = hospitalId(req);
  res.set('Cache-Control','private, no-store');
  if (!advertiser || !Number.isSafeInteger(id) || id <= 0)
    return res.status(403).json({error:'관리할 병원을 먼저 선택하세요.'});
  const expected = req.get('X-Hospital-Id') ?? req.body?.hospital_id;
  if (expected != null && Number(expected) !== id)
    return res.status(409).json({error:'선택한 병원이 변경되었습니다. 화면을 새로고침하세요.'});
  try {
    const serial = await approvedHospitalSerial(advertiser.id,id,user);
    if (!serial) return res.status(403).json({error:'해당 병원에 대한 접근 권한이 없습니다.'});
    res.locals.hospitalSerial = serial;
    next();
  } catch (error) { next(error); }
}

export async function approvedHospitalSerial(advertiserId:number,id:number,user:{role:string;id?:number}) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const staff = user?.role === 'doctor' ? 'doctors' : user?.role === 'manager' ? 'managers' : null;
  const [rows] = await pool.execute<any[]>(
      `SELECT h.serial_no FROM hospitals h
         JOIN hospital_agency_requests r ON r.hospital_id=h.id
         JOIN advertisers a ON a.id=r.advertiser_id
        WHERE h.id=? AND a.id=? AND h.status='approved' AND a.status='approved'
          AND r.status='approved' AND h.serial_no IS NOT NULL AND h.serial_no<>''
          ${staff ? `AND EXISTS (SELECT 1 FROM ${staff} s WHERE s.id=? AND s.advertiser_id=a.id
                         AND s.hospital_id=h.id AND s.status='active' AND s.is_deleted=0)` : ''}`,
      staff ? [id,advertiserId,user.id] : [id,advertiserId]);
  return rows[0]?.serial_no || null;
}

// Never infer ownership from the current selection or from a patient's email.
export async function migrateHospitalRecords() {
  // Direct patients have no campaign visit or attribution.
  await pool.execute(`CREATE TABLE IF NOT EXISTS direct_patients (
    id INTEGER PRIMARY KEY ${getIsSqlite() ? 'AUTOINCREMENT' : 'AUTO_INCREMENT'},
    advertiser_id INTEGER NOT NULL, hospital_id INTEGER NOT NULL, source_submission_id INTEGER NOT NULL,
    source_email VARCHAR(254) NOT NULL, email VARCHAR(254) NOT NULL, name TEXT NOT NULL,
    mobile TEXT, phone TEXT, nationality TEXT, gender TEXT, birth_ymd TEXT, address TEXT,
    pronunciation_ko TEXT, job TEXT, company TEXT, postal_code TEXT, sns TEXT, user_id TEXT,
    hospital_patient_id TEXT, customer_note TEXT, referrer_name TEXT, referrer_email TEXT,
    visited_at DATETIME NOT NULL, treated_at DATETIME, visit_type VARCHAR(20) DEFAULT 'lead',
    treatment_amount REAL, treatment_discount_rate REAL, payment_amount REAL, payment_method TEXT,
    doctor_id INTEGER, manager_id INTEGER, recruiter_id INTEGER,
    UNIQUE(advertiser_id,hospital_id,source_email), UNIQUE(advertiser_id,hospital_id,email)
  )`);
  await pool.execute(`CREATE TABLE IF NOT EXISTS survey_invitations (
    token VARCHAR(40) PRIMARY KEY, survey_id INTEGER NOT NULL, visit_id INTEGER NOT NULL,
    expires_at BIGINT NOT NULL
  )`);
  await pool.execute('CREATE TABLE IF NOT EXISTS hospital_record_migrations (version_no INTEGER PRIMARY KEY)');
  const [done] = await pool.execute<any[]>('SELECT version_no FROM hospital_record_migrations WHERE version_no=1');
  if (done.length) return;
  await pool.execute('UPDATE notices SET hospital_id=popup_hospital_id WHERE hospital_id IS NULL AND popup_hospital_id IS NOT NULL');
  const [links] = await pool.execute<any[]>(`SELECT advertiser_id, MIN(hospital_id) AS hospital_id
    FROM hospital_agency_requests GROUP BY advertiser_id HAVING COUNT(*)=1 AND MIN(status)='approved'`);
  for (const link of links) {
    for (const table of ['notices','surveys','doctors','managers']) {
      await pool.execute(`UPDATE ${table} SET hospital_id=? WHERE advertiser_id=? AND hospital_id IS NULL`,
        [link.hospital_id,link.advertiser_id]);
    }
  }
  await pool.execute(`UPDATE survey_submissions SET hospital_id=(SELECT s.hospital_id FROM surveys s
    WHERE s.id=survey_submissions.survey_id AND s.advertiser_id=survey_submissions.advertiser_id)
    WHERE hospital_id IS NULL`);
  await pool.execute('INSERT INTO hospital_record_migrations (version_no) VALUES (1)');
}
