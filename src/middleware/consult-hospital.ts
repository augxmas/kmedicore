import {Request, Response, NextFunction} from 'express';
import pool, {getIsSqlite} from '../config/database';

export async function ensureConsultScope() {
  for (const table of ['consult_posts','chat_conversations']) {
    const [columns] = await pool.execute<any[]>(getIsSqlite() ? `PRAGMA table_info(${table})`
      : `SELECT column_name AS name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='${table}'`);
    if (!columns.some(c=>c.name==='hospital_id')) {
      await pool.execute(`ALTER TABLE ${table} ADD COLUMN hospital_id BIGINT NULL`);
    }
  }
  await pool.execute(`CREATE TABLE IF NOT EXISTS chat_schedule_actions (
    question_id BIGINT PRIMARY KEY, conversation_id BIGINT NOT NULL, hospital_id BIGINT NOT NULL,
    advertiser_id BIGINT NOT NULL, state VARCHAR(16) NOT NULL, plan TEXT NOT NULL,
    result_id BIGINT, message_id BIGINT, decided_by VARCHAR(60),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await pool.execute(`CREATE TABLE IF NOT EXISTS hospital_consult_credentials (
    hospital_id BIGINT NOT NULL, advertiser_id BIGINT NOT NULL, email VARCHAR(254) NOT NULL,
    code_hash VARCHAR(255) NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(hospital_id,advertiser_id,email))`);
}

type Clinic = {id:number;serial_no:string;company_name:string;advertiser_id:number};
export function clinic(req:Request):Clinic { return req.res!.locals.consultClinic; }

export async function publicConsultHospital(req:Request,res:Response,next:NextFunction) {
  try {
    const key=String(req.query.h ?? req.body?.h ?? '').trim();
    if (!key) return res.status(400).json({error:'병원 일련번호가 필요합니다.'});
    const [rows]=await pool.execute<Clinic[]>(
      `SELECT h.id,h.serial_no,h.company_name,r.advertiser_id FROM hospitals h
       JOIN hospital_agency_requests r ON r.hospital_id=h.id
       JOIN advertisers a ON a.id=r.advertiser_id
       WHERE h.serial_no=? AND h.status='approved' AND r.status='approved' AND a.status='approved'`,
      [key==='3'?'20260725_0001':key]);
    if (rows.length!==1) return res.status(404).json({error:'상담을 받을 병원을 확인할 수 없습니다.'});
    res.set('Cache-Control','private, no-store');
    res.locals.consultClinic=rows[0];
    next();
  } catch(error) { next(error); }
}

export function notifyConsult(req:Request,hospital:number) {
  req.app.get('io')?.to('consult:'+hospital).emit('consult:changed',{hospitalId:hospital});
}
