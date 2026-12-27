import { getCountries, getCountryCallingCode, parsePhoneNumberFromString } from 'libphonenumber-js';
import { randomInt } from 'crypto';
import { Router, Request, Response } from 'express';
import pool, { executeWrites } from '../config/database';
import { sendEmail } from '../services/email.service';

import { surveyLanguages, surveyPacks } from '../services/survey-languages';

const choices: {countries:string[];genders:string[];countryCode(value:string):string;genderCode(value:string):string;localPhone(value:string,prefix:string):string|null} = require('../../public/js/survey-choices.js');
const callingCodes: Record<string,string> = Object.fromEntries(
  getCountries().map(code => [code, '+' + getCountryCallingCode(code)])
);
// Shared numbering plans for territories without a separate libphonenumber entry.
Object.assign(callingCodes,{GS:'+500',PN:'+64',TF:'+262'});
const prefixes = new Set(Object.values(callingCodes));

function surveyPhone(value: string): string {
  const text = value.trim();
  if (!text.startsWith('+')) return text;
  if (prefixes.has(text.replace(/[\s().-]/g,''))) return '';
  // Preserve manual entries such as extensions. Normalize ordinary international numbers.
  const parsed = parsePhoneNumberFromString(text,{extract:false});
  return parsed?.isPossible() && !parsed.ext ? parsed.number : text;
}

const router = Router();
router.use((_req,res,next) => { res.set('Cache-Control','no-store'); next(); });

function verificationKey(s: any) {
  return 'survey_' + s.hospital_id + '_' + s.id;
}

// 수집 가능한 개인정보 항목 (survey.ts 와 동기화 필요)
const PERSONAL_FIELDS_ALLOWED = [
  'name', 'pronunciation_ko', 'mobile', 'phone', 'birth_ymd', 'gender',
  'nationality', 'address', 'postal_code', 'job', 'company', 'sns',
];

async function loadSurvey(req: Request): Promise<any | null> {
  const {id,serial} = req.params;
  if (!/^\d+$/.test(id) || !serial) return null;
  const [rows] = await pool.execute<any[]>(
    `SELECT s.* FROM surveys s
       JOIN hospitals h ON h.id=s.hospital_id
       JOIN hospital_agency_requests r ON r.hospital_id=h.id AND r.advertiser_id=s.advertiser_id
       JOIN advertisers a ON a.id=s.advertiser_id
       WHERE s.id=? AND h.serial_no=? AND s.is_deleted=0 AND s.status='active'
         AND h.status='approved' AND a.status='approved' AND r.status='approved'`,
    [id,serial]
  );
  if (!rows.length) return null;
  const s = rows[0];
  try { s.questions = s.questions ? JSON.parse(s.questions) : []; } catch { s.questions = []; }
  s.personal_fields = (s.personal_fields || '').split(',').map((x: string) => x.trim()).filter((k:string) => PERSONAL_FIELDS_ALLOWED.includes(k));
  return s;
}

// 공개: 문진 메타 조회
router.get('/:serial/:id', async (req: Request, res: Response) => {
  const s = await loadSurvey(req);
  if (!s) return res.status(404).json({ error: '문진을 찾을 수 없거나 등록되지 않았습니다.' });
  res.json({
    ok: true,
    survey: {
      id: s.id,
      supported_languages: surveyLanguages(s.supported_languages),
      translations: surveyPacks(s.translations),
      title: s.title,
      categories: (s.categories || '').split(',').map((x: string) => x.trim()).filter(Boolean),
      image_path: s.image_path,
      collects_personal_info: Number(s.collects_personal_info) === 1,
      personal_fields: s.personal_fields,
      calling_codes: s.personal_fields.includes('nationality') &&
        s.personal_fields.some((key:string) => key === 'phone' || key === 'mobile') ? callingCodes : undefined,
      terms_text:   s.terms_text,
      privacy_text: s.privacy_text,
      questions: s.questions,
    },
  });
});

// 공개: 이메일 인증코드 발송
router.post('/:serial/:id/send-code', async (req: Request, res: Response) => {
  const { email } = req.body;
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email))) {
    return res.status(400).json({ error: '이메일 형식이 올바르지 않습니다.' });
  }
  const s = await loadSurvey(req);
  if (!s) return res.status(404).json({ error: '문진을 찾을 수 없습니다.' });

  if (!Number(s.collects_personal_info)) return res.sendStatus(400);
  const session = req.session as any;
  const key = verificationKey(s);
  if (session[key]?.sentAt > Date.now()-30000)
    return res.status(429).json({error:'잠시 후 다시 요청해 주세요.'});
  const code = String(randomInt(100000,1000000));
  try {
    await sendEmail({
      templateKey: 'email_verification',
      to: String(email),
      vars: { contact_name: '고객', code },
      advertiserId: s.advertiser_id,
    });
    session[key] = {email:String(email),code,attempts:0,sentAt:Date.now()};
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: '인증코드 발송에 실패했습니다.' });
  }
});

// 공개: 인증코드 검증 + 회원 정보 prefill
router.post('/:serial/:id/verify-code', async (req: Request, res: Response) => {
  const { email, code } = req.body;
  if (!email || !code) return res.status(400).json({ error: '이메일과 코드를 입력하세요.' });
  const s = await loadSurvey(req);
  if (!s) return res.status(404).json({ error: '문진을 찾을 수 없습니다.' });

  const verification = (req.session as any)[verificationKey(s)];
  if (!verification?.code || verification.email !== email || verification.sentAt < Date.now()-600000 ||
      ++verification.attempts > 5 || verification.code !== String(code)) {
    return res.status(400).json({error:'인증코드가 올바르지 않거나 만료되었습니다.'});
  }
  delete verification.code;
  // Only prefill from the same hospital and agency.
  const fields = (s.personal_fields as string[]).filter(f => PERSONAL_FIELDS_ALLOWED.includes(f));
  const existing: Record<string,string> = {};
  const address = String(email).trim().toLowerCase();
  function fillMissing(profile: Record<string,unknown> | null) {
    for (const field of fields) {
      if (existing[field] || typeof profile?.[field] !== 'string') continue;
      let value = String(profile[field]).trim();
      if (!value) continue;
      if (field === 'gender') value = choices.genderCode(value);
      if (field === 'nationality') value = choices.countryCode(value);
      if (field === 'phone' || field === 'mobile') value = surveyPhone(value);
      if (value) existing[field] = value;
    }
  }
  let visitId: number | null = null;
  let directId: number | null = null;
  {
    const invitation = String(req.body.invitation || '');
    const selectCols = ['id', ...fields].map(f => 'cv.'+f).join(', ');
    const [vrows] = await pool.execute<any[]>(
      `SELECT ${selectCols} FROM customer_visits cv
         INNER JOIN campaigns c ON c.id = cv.campaign_id
         WHERE LOWER(TRIM(cv.email)) = ? AND c.advertiser_id = ? AND c.hospital_id=?
           ${invitation ? 'AND EXISTS (SELECT 1 FROM survey_invitations i WHERE i.visit_id=cv.id AND i.token=? AND i.survey_id=? AND i.expires_at>?)' : ''}
         ORDER BY cv.visited_at DESC,cv.id DESC LIMIT 1`,
      [address, s.advertiser_id, s.hospital_id, ...(invitation ? [invitation,s.id,Date.now()] : [])]
    );
    if (invitation && !vrows.length) return res.status(400).json({error:'문진 요청 링크가 만료되었거나 수신 이메일과 일치하지 않습니다.'});
    if (vrows.length) {
      visitId = vrows[0].id;
      fillMissing(vrows[0]);
    } else if (fields.length) {
      const [direct] = await pool.execute<any[]>(
        `SELECT id,${fields.join(',')} FROM direct_patients
          WHERE advertiser_id=? AND hospital_id=? AND LOWER(TRIM(email))=? LIMIT 1`,
        [s.advertiser_id,s.hospital_id,address]);
      if (direct.length) {
        directId = direct[0].id;
        fillMissing(direct[0]);
      }
    }
  }

  verification.profileFields = Object.keys(existing);
  verification.directId = directId;

  // Reuse only personal fields from this verified patient's own submissions.
  if (fields.some(field => !existing[field])) {
    const [history] = await pool.execute<any[]>(
      `SELECT personal_data FROM survey_submissions
        WHERE advertiser_id=? AND hospital_id=? AND LOWER(TRIM(email))=? AND submitted_at IS NOT NULL
          AND ${visitId === null ? 'matched_visit_id IS NULL' : 'matched_visit_id=?'}
        ORDER BY submitted_at DESC,id DESC`,
      [s.advertiser_id,s.hospital_id,address,...(visitId === null ? [] : [visitId])]);
    for (const row of history) {
      let profile;
      try { profile = JSON.parse(row.personal_data); } catch { continue; }
      fillMissing(profile);
      if (fields.every(field => existing[field])) break;
    }
  }

  verification.existing = existing;
  verification.verifiedAt = Date.now();
  verification.visitId = visitId;
  // 누락 항목 = 수집 항목 중 existing에 없는 것
  const missing = fields.filter(f => !existing[f]);

  res.json({
    ok: true,
    email,
    isExisting: missing.length < fields.length,
    visitId,
    existing,
    missingFields: missing,
  });
});

// 공개: 최종 제출
router.post('/:serial/:id/submit', async (req: Request, res: Response) => {
  const { email, personal, answers } = req.body;
  const s = await loadSurvey(req);
  if (!s) return res.status(404).json({ error: '문진을 찾을 수 없습니다.' });

  const key = verificationKey(s);
  const verification = (req.session as any)[key];
  const collect = Number(s.collects_personal_info) === 1;
  if (collect && (!verification?.verifiedAt || verification.email !== email ||
      verification.verifiedAt < Date.now() - 3600000))
    return res.status(400).json({error:'이메일 본인확인이 필요합니다.'});

  // personal_data sanitize — 화이트리스트 통과한 항목만
  const personalClean: any = {};
  if (collect) {
    for (const k of (s.personal_fields as string[])) {
      if (!PERSONAL_FIELDS_ALLOWED.includes(k)) continue;
      if (verification.existing?.[k]) {
        personalClean[k] = verification.existing[k];
        continue;
      }
      if (personal && personal[k] !== undefined && personal[k] !== null) {
        if (typeof personal[k] !== 'string') return res.status(400).json({error:'개인정보 입력값을 확인해 주세요.'});
        if (k === 'gender' || k === 'nationality') {
          const code = personal[k].trim().toUpperCase();
          const allowed = k === 'gender' ? choices.genders : choices.countries;
          if (!allowed.includes(code)) {
            return res.status(400).json({error:k === 'gender' ? '성별을 선택하세요.' : '목록에서 국가를 선택하세요.'});
          }
          personalClean[k] = code;
        } else if (k === 'mobile' || k === 'phone') {
          personalClean[k] = personal[k].trim().slice(0,500);
        } else {
          const value = personal[k].trim().slice(0, 500);
          if (value) personalClean[k] = value;
        }
      }
    }
  }

  // Nationality can appear after either number in older forms.
  const prefix = callingCodes[personalClean.nationality] || '';
  for (const field of ['phone','mobile']) {
    if (!collect || verification.existing?.[field] || !(field in personalClean)) continue;
    const local = choices.localPhone(personalClean[field],prefix);
    if (local === null) return res.status(400).json({error:'선택한 국적의 국가번호와 일치하지 않습니다.'});
    const number = surveyPhone(prefix && local ? prefix+' '+local : local);
    if (number) personalClean[field] = number;
    else delete personalClean[field];
  }

  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
           || req.socket.remoteAddress || '';
  const ua = String(req.headers['user-agent'] || '').slice(0, 500);

  const writes = [{
    sql: `INSERT INTO survey_submissions
       (survey_id, advertiser_id, hospital_id, email, personal_data, answers, matched_visit_id, ip, user_agent)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    params: [s.id, s.advertiser_id, s.hospital_id, collect ? verification.email : null,
     JSON.stringify(personalClean), JSON.stringify(answers || []),
     collect ? verification.visitId : null, ip.slice(0, 45), ua]
  }];

  if (collect && (verification.visitId || verification.directId)) {
    const direct = !verification.visitId;
    const fields = PERSONAL_FIELDS_ALLOWED.filter(field =>
      personalClean[field] && !verification.profileFields?.includes(field));
    if (fields.length) {
      // Staff may have filled a gap after verification. Test each field at write time.
      const assignments = fields.map(field =>
        `${field}=CASE WHEN NULLIF(TRIM(${field}),'') IS NULL THEN ? ELSE ${field} END`);
      const owner = direct ? 'advertiser_id=? AND hospital_id=?'
        : 'campaign_id IN (SELECT id FROM campaigns WHERE advertiser_id=? AND hospital_id=?)';
      writes.push({
        sql: `UPDATE ${direct ? 'direct_patients' : 'customer_visits'} SET ${assignments.join(',')}
              WHERE id=? AND LOWER(TRIM(email))=? AND ${owner}`,
        params: [...fields.map(field=>personalClean[field]), verification.visitId || verification.directId,
          verification.email.trim().toLowerCase(), s.advertiser_id, s.hospital_id]
      });
    }
  }

  try {
    await executeWrites(writes);
  } catch {
    return res.status(500).json({error:'문진을 저장하지 못했습니다. 다시 시도해 주세요.'});
  }

  delete (req.session as any)[key];
  res.json({ ok: true });
});

export default router;
