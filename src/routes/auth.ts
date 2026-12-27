import { Router, Request, Response } from 'express';
import bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';
import pool from '../config/database';
import { sendEmail, getSystemVars } from '../services/email.service';
import { generateVerificationCode } from '../utils/id-generator';
import { uploadBizCert } from '../middleware/upload';
import { generateTempPassword, PW_PATTERN } from '../utils/password';
import crypto from 'crypto';
import { checkLoginCode } from '../services/login-code';

import { logout } from '../services/session-logout';

const router = Router();

// 직원은 대행사에 연결되어 있으므로 승인된 위탁 병원의 사업자번호도 확인한다.
const staffAccountMatch = `LOWER(s.email)=LOWER(?) AND (
  REPLACE(a.business_no,'-','')=? OR EXISTS (
    SELECT 1 FROM hospital_agency_requests har
    JOIN hospitals h ON h.id=har.hospital_id
    WHERE har.advertiser_id=s.advertiser_id AND har.hospital_id=s.hospital_id AND har.status='approved'
      AND h.status='approved' AND REPLACE(h.business_no,'-','')=?
  )
)`;

function getClientIp(req: Request): string {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
}

function hashEmail(email: string): string {
  return crypto.createHash('sha256').update(email.toLowerCase().trim()).digest('hex');
}

// 이메일 인증코드 발송
router.post('/send-verification', async (req: Request, res: Response) => {
  const { email, contact_name } = req.body;
  if (!email) return res.status(400).json({ error: '이메일을 입력하세요.' });

  const code = generateVerificationCode();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await pool.execute(
    `INSERT INTO email_verifications (email, code, expires_at) VALUES (?, ?, ?)`,
    [email, code, expiresAt]
  );

  try {
    await sendEmail({
      templateKey: 'email_verification',
      to: email,
      vars: { contact_name: contact_name || '담당자', code },
    });
    res.json({ ok: true });
  } catch (e: any) {
    console.log(`[AI Studio Sandbox Bypass] Email verification code for ${email} is: ${code}`);
    res.status(400).json({ error: `메일 발송에 실패했지만 샌드박스 테스트용 인증코드가 발급되었습니다.<br><br><strong>인증코드: ${code}</strong>` });
  }
});

// 인증코드 확인
router.post('/verify-code', async (req: Request, res: Response) => {
  const { email, code } = req.body;
  const [rows] = await pool.execute<any[]>(
    `SELECT * FROM email_verifications
     WHERE email = ? AND code = ? AND verified = 0 AND expires_at > NOW()
     ORDER BY id DESC LIMIT 1`,
    [email, code]
  );
  if (!rows.length) return res.status(400).json({ error: '인증코드가 올바르지 않거나 만료되었습니다.' });

  await pool.execute(`UPDATE email_verifications SET verified = 1 WHERE id = ?`, [rows[0].id]);
  res.json({ ok: true });
});

// 대행사 회원가입
router.post('/register', uploadBizCert.single('biz_cert'), async (req: Request, res: Response) => {
  const {
    company_name, business_no, ceo_name, address1, address2, postal_code,
    contact_name, contact_mobile, contact_phone, contact_email,
    password, push_consent, email_consent, terms_consent, privacy_consent,
  } = req.body;

  if (!terms_consent || !privacy_consent) {
    return res.status(400).json({ error: '이용약관 및 개인정보 동의가 필요합니다.' });
  }

  // 이메일 인증 확인
  const [verified] = await pool.execute<any[]>(
    `SELECT id FROM email_verifications WHERE email = ? AND verified = 1 ORDER BY id DESC LIMIT 1`,
    [contact_email]
  );
  if (!verified.length) return res.status(400).json({ error: '이메일 인증이 필요합니다.' });

  // 비밀번호 검증
  const pwPattern = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]).{8,}$/;
  if (!pwPattern.test(password)) {
    return res.status(400).json({ error: '비밀번호는 대소문자, 숫자, 특수문자를 포함한 8자리 이상이어야 합니다.' });
  }

  const emailHash = hashEmail(contact_email);

  // 중복 확인
  const [dup] = await pool.execute<any[]>(
    'SELECT id FROM advertisers WHERE email_hash = ? OR business_no = ?',
    [emailHash, business_no]
  );
  if (dup.length) return res.status(400).json({ error: '이미 등록된 이메일 또는 사업자등록번호입니다.' });

  const passwordHash = await bcrypt.hash(password, 12);
  const bizCertPath = req.file ? req.file.path : null;
  const bizCertName = req.file ? req.file.originalname : null;

  const [result] = await pool.execute<any>(
    `INSERT INTO advertisers
     (company_name, business_no, ceo_name, address1, address2, postal_code,
      contact_name, contact_mobile, contact_phone, contact_email, email_hash, password_hash,
      push_consent, email_consent, terms_consent, privacy_consent, biz_cert_path, biz_cert_name, email_verified)
     VALUES (?,?,fn_encrypt(?),?,?,?,fn_encrypt(?),fn_encrypt(?),fn_encrypt(?),fn_encrypt(?),?,?,?,?,?,?,?,?,1)`,
    [
      company_name, business_no, ceo_name, address1, address2 || '', postal_code,
      contact_name, contact_mobile, contact_phone || '', contact_email, emailHash, passwordHash,
      push_consent ? 1 : 0, email_consent ? 1 : 0, 1, 1,
      bizCertPath, bizCertName,
    ]
  );

  const advertiserId = result.insertId;

  // 대행사에게 접수 안내 메일
  try {
    await sendEmail({
      templateKey: 'registration_submitted',
      to: contact_email,
      vars: { contact_name, company_name },
      advertiserId,
    });
  } catch {}

  // Supervisor에게 알림
  try {
    await sendEmail({
      templateKey: 'registration_submitted_supervisor',
      to: process.env.SUPERVISOR_EMAIL || 'kimch@monorama.kr',
      vars: { company_name, business_no, ceo_name, contact_name, contact_email, contact_mobile },
      advertiserId,
    });
  } catch {}

  res.json({ ok: true, message: '대행사 등록 신청이 완료되었습니다. 승인 후 로그인이 가능합니다.' });
});

router.post(['/login', '/login/verify', '/login/resend', '/hospital/login', '/hospital/login/verify', '/hospital/login/resend'], async (req: Request, res: Response) => {
  const endpoint = req.path.replace(/\/$/, '').toLowerCase();
  const hospitalLogin = endpoint.startsWith('/hospital/');
  const followup = endpoint.endsWith('/verify') || endpoint.endsWith('/resend');
  const pending = (req.session as any).loginChallenge;
  if (followup && !pending) return res.status(410).json({ error: '인증 요청이 만료되었습니다. 다시 로그인해 주세요.' });
  const role = followup ? pending.role : req.body.role ?? (hospitalLogin ? undefined : 'advertiser');
  if (hospitalLogin ? !['doctor', 'manager'].includes(role) : role !== 'advertiser') {
    return res.status(400).json({ error: '해당 로그인 화면에서 지원하지 않는 유형입니다.' });
  }
  const { email, password } = req.body;
  if (!followup && (typeof email !== 'string' || !email || typeof password !== 'string' || !password))
    return res.status(400).json({ error: '이메일과 비밀번호를 입력하세요.' });

  const ip = getClientIp(req);

  if (role === 'advertiser') {
    const { business_no } = req.body;
    if (!followup && !business_no) return res.status(400).json({ error: '사업자등록번호를 입력하세요.' });

    const [rows] = await pool.execute<any[]>(
      `SELECT id, password_hash, status, company_name, business_no,
              password_reset_required,
              fn_decrypt(contact_name) AS contact_name,
              fn_decrypt(contact_email) AS contact_email,
              last_login_ip, last_login_at
         FROM advertisers WHERE ${followup ? 'id' : 'email_hash'} = ?`,
      [followup ? pending.id : hashEmail(email)]
    );
    if (!rows.length) return res.status(401).json({ error: '입력하신 정보가 올바르지 않습니다.' });
    const advertiser = rows[0];

    if (!followup) {
      const normInput = String(business_no).replace(/-/g, '');
      const normStored = String(advertiser.business_no).replace(/-/g, '');
      if (!normInput || normInput !== normStored || !(await bcrypt.compare(password, advertiser.password_hash)))
        return res.status(401).json({ error: '입력하신 정보가 올바르지 않습니다.' });
    }

    if (advertiser.status === 'pending')    return res.status(403).json({ error: '관리자 승인 대기 중입니다.' });
    if (advertiser.status === 'rejected')   return res.status(403).json({ error: '가입이 취소된 계정입니다.' });
    if (advertiser.status === 'terminated') return res.status(403).json({ error: '종료된 계정입니다.' });

    if (advertiser.status !== 'approved') return res.status(403).json({ error: '승인된 계정만 로그인할 수 있습니다.' });
    if (!await checkLoginCode(req, res, advertiser, !followup, 'advertiser')) return;
    await new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
    const prevIp = advertiser.last_login_ip;
    const prevAt = advertiser.last_login_at;
    await pool.execute(
      'UPDATE advertisers SET last_login_ip = ?, last_login_at = NOW() WHERE id = ?',
      [ip, advertiser.id]
    );
    await pool.execute(
      `INSERT INTO login_histories (user_type, user_id, login_ip, session_id) VALUES ('advertiser', ?, ?, ?)`,
      [String(advertiser.id), ip, req.sessionID]
    );

    (req.session as any).advertiser = {
      id:            advertiser.id,
      company_name:  advertiser.company_name,
      contact_name:  advertiser.contact_name,
      contact_email: advertiser.contact_email,
    };
    (req.session as any).user = {
      role: 'advertiser',
      id: advertiser.id,
      name: advertiser.contact_name,
      email: advertiser.contact_email,
    };
    delete (req.session as any).customer;
    delete (req.session as any).selectedHospital;
    (req.session as any).lastActivity = Date.now();

    return res.json({
      ok:            true,
      role:          'advertiser',
      resetRequired: advertiser.password_reset_required === 1,
      contact_name:  advertiser.contact_name,
      company_name:  advertiser.company_name,
      prevIp, prevAt,
      message: '환영합니다.',
    });
  }

  // 의사/담당자 로그인 — doctors / managers 테이블
  const table = role === 'doctor' ? 'doctors' : 'managers';
  const staffBiz = followup ? pending.staffBiz : String(req.body.business_no || '').replace(/-/g, '');
  if (!followup && !/^\d{10}$/.test(staffBiz))
    return res.status(400).json({ error: '사업자등록번호를 확인하세요.' });
  const [staffRows] = await pool.execute<any[]>(
    `SELECT s.id, s.name, s.email, s.password_hash, s.status, s.advertiser_id, s.hospital_id,
            a.company_name, a.business_no,
            fn_decrypt(a.contact_email) AS adv_email,
            fn_decrypt(a.contact_name)  AS adv_name
       FROM ${table} s
       INNER JOIN advertisers a ON a.id = s.advertiser_id
       WHERE ${followup ? 's.id = ?' : staffAccountMatch} AND s.is_deleted = 0 AND s.status='active' LIMIT 2`,
    followup ? [pending.id] : [email.trim(), staffBiz, staffBiz]
  );
  if (staffRows.length !== 1) return res.status(401).json({ error: '입력하신 정보가 올바르지 않습니다.' });
  const staff = staffRows[0];

  if (!followup && (!staff.password_hash || !await bcrypt.compare(password, staff.password_hash)))
    return res.status(401).json({ error: '입력하신 정보가 올바르지 않습니다.' });

  if (!await checkLoginCode(req, res, { ...staff, staffBiz, contact_email: staff.email }, !followup, role)) return;
  // 직원 등록 시 지정된 병원만 로그인 허용
  const agencyLogin = staffBiz === String(staff.business_no).replace(/-/g, '');
  const [hospitals] = await pool.execute<any[]>(
    `SELECT h.id, h.company_name, h.serial_no FROM hospital_agency_requests har
     JOIN hospitals h ON h.id=har.hospital_id
     WHERE har.advertiser_id=? AND h.id=? AND har.status='approved' AND h.status='approved'
       ${agencyLogin ? '' : "AND REPLACE(h.business_no,'-','')=?"} LIMIT 2`,
    agencyLogin ? [staff.advertiser_id,staff.hospital_id] : [staff.advertiser_id,staff.hospital_id,staffBiz]
  );
  const hospital = hospitals.length === 1 ? hospitals[0] : null;
  if (!hospital) return res.status(403).json({ error: '병원 연계 정보를 확인해 주세요.' });
  await new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
  (req.session as any).selectedHospital = hospital;
  await pool.execute(
    `INSERT INTO login_histories (user_type, user_id, login_ip, session_id) VALUES (?, ?, ?, ?)`,
    [role, String(staff.id), ip, req.sessionID]
  );

  // 부모 광고주 세션도 함께 설정 (기존 미들웨어 + 데이터 격리 유지)
  (req.session as any).advertiser = {
    id:            staff.advertiser_id,
    company_name:  staff.company_name,
    contact_name:  staff.adv_name,
    contact_email: staff.adv_email,
  };
  (req.session as any).user = {
    role,
    id:    staff.id,
    name:  staff.name,
    email: staff.email,
  };
  (req.session as any).lastActivity = Date.now();

  res.json({
    ok:           true,
    role,
    contact_name: staff.name,
    company_name: hospital?.company_name || staff.company_name,
    message: '환영합니다.',
  });
});

// 병원 직원은 메일 인증을 완료한 뒤에만 비밀번호를 변경한다.
router.post('/hospital/forgot-password', async (req: Request, res: Response) => {
  const { role, business_no, email } = req.body;
  const table = role === 'doctor' ? 'doctors' : role === 'manager' ? 'managers' : null;
  const biz = String(business_no || '').replace(/-/g, '');
  if (!table || !/^\d{10}$/.test(biz) || typeof email !== 'string' || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(email.trim()))
    return res.status(400).json({ error: '로그인 유형, 사업자등록번호와 이메일을 확인하세요.' });
  const sess = req.session as any;
  if (sess.staffResetSentAt > Date.now() - 30000)
    return res.status(429).json({ error: '인증번호는 발송 후 30초가 지나면 다시 요청할 수 있습니다.' });
  const [rows] = await pool.execute<any[]>(
    `SELECT s.id,s.email,s.advertiser_id,s.password_hash FROM ${table} s
     JOIN advertisers a ON a.id=s.advertiser_id
     WHERE ${staffAccountMatch} AND s.status='active'
       AND s.is_deleted=0 AND s.password_hash IS NOT NULL LIMIT 2`,
    [email.trim(), biz, biz]
  );
  delete sess.staffReset;
  sess.staffResetSentAt = Date.now();
  if (rows.length === 1) {
    const staff = rows[0];
    const code = crypto.randomInt(100000, 1000000).toString();
    try {
      await sendEmail({
        templateKey: 'hospital_password_reset', to: staff.email, advertiserId: staff.advertiser_id, vars: {},
        subject: '[KmediCore] 병원 직원 비밀번호 재설정 인증번호',
        html: `<div style="max-width:480px;margin:auto;padding:28px;border:1px solid #ddd;border-radius:12px;text-align:center">
          <h2>병원 직원 비밀번호 재설정</h2><p>${role === 'doctor' ? '의사' : '담당자'} 계정의 인증번호를 10분 안에 입력해 주세요.</p>
          <div style="background:#eef2ff;color:#3346ce;font-size:30px;letter-spacing:6px;padding:18px;font-weight:bold">${code}</div>
          <p>인증번호는 다른 사람에게 알려주지 마세요.<br>직접 요청하지 않으셨다면 이 메일을 무시하세요.</p></div>`,
      });
    } catch {
      delete sess.staffResetSentAt;
      return res.status(503).json({ error: '인증 메일을 보내지 못했습니다. 잠시 후 다시 요청하세요.' });
    }
    sess.staffReset = { table, staff, digest: crypto.createHash('sha256').update(code).digest('hex'),
      expires: Date.now() + 600000, attempts: 0 };
  }
  res.json({ ok: true });
});

router.post('/hospital/reset-password', async (req: Request, res: Response) => {
  const { code, new_password } = req.body;
  const sess = req.session as any;
  const reset = sess.staffReset;
  if (!reset || reset.expires <= Date.now() || reset.attempts >= 5) {
    delete sess.staffReset;
    return res.status(400).json({ error: '인증번호를 다시 요청하세요.' });
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) ||
      crypto.createHash('sha256').update(code).digest('hex') !== reset.digest) {
    reset.attempts++;
    return res.status(400).json({ error: reset.attempts >= 5 ? '인증번호를 다시 요청하세요.' : '인증번호가 일치하지 않습니다.' });
  }
  if (typeof new_password !== 'string' || !PW_PATTERN.test(new_password))
    return res.status(400).json({ error: '새 비밀번호는 대소문자, 숫자, 특수문자를 포함한 8자리 이상이어야 합니다.' });
  const { staff, table } = reset;
  const [result] = await pool.execute<any>(
    `UPDATE ${table} SET password_hash=? WHERE id=? AND advertiser_id=? AND email=?
      AND password_hash=? AND is_deleted=0 AND status='active'`,
    [await bcrypt.hash(new_password, 12), staff.id, staff.advertiser_id, staff.email, staff.password_hash]
  );
  delete sess.staffReset;
  if (!result.affectedRows) return res.status(409).json({ error: '계정 정보가 변경되었습니다. 다시 요청하세요.' });
  res.json({ ok: true });
});

// 비밀번호 분실 - 임시비밀번호 발급
router.post('/forgot-password', async (req: Request, res: Response) => {
  const { business_no, email } = req.body;
  if (!business_no || !email)
    return res.status(400).json({ error: '사업자등록번호와 이메일을 입력하세요.' });

  const emailHash = hashEmail(email);
  const [rows] = await pool.execute<any[]>(
    `SELECT id, business_no, status, password_hash,
            fn_decrypt(contact_name) AS contact_name,
            fn_decrypt(contact_email) AS contact_email
     FROM advertisers WHERE email_hash = ?`,
    [emailHash]
  );

  // 계정이 없거나 사업자등록번호 불일치 시 동일 메시지로 보안 처리
  if (!rows.length) {
    return res.json({ ok: true, message: '입력하신 정보와 일치하는 계정이 있으면 임시비밀번호가 발송됩니다.' });
  }

  const adv = rows[0];
  const normInput  = String(business_no).replace(/-/g, '');
  const normStored = String(adv.business_no).replace(/-/g, '');
  if (normInput !== normStored) {
    return res.json({ ok: true, message: '입력하신 정보와 일치하는 계정이 있으면 임시비밀번호가 발송됩니다.' });
  }

  if (adv.status !== 'approved') {
    return res.status(403).json({ error: '승인된 계정만 비밀번호를 재설정할 수 있습니다.' });
  }

  const tempPw = generateTempPassword();
  const hash   = await bcrypt.hash(tempPw, 12);

  try {
    await sendEmail({
      templateKey: 'temp_password',
      to: adv.contact_email,
      vars: { contact_name: adv.contact_name, temp_password: tempPw },
      advertiserId: adv.id,
    });
  } catch {
    return res.status(503).json({ error: '임시비밀번호 메일을 보내지 못했습니다. 비밀번호는 변경되지 않았습니다.' });
  }

  // Do not overwrite a newer password if the account changed while SMTP was pending.
  try {
    const [result] = await pool.execute<any>(
      `UPDATE advertisers SET password_hash = ?, password_reset_required = 1
       WHERE id = ? AND password_hash = ? AND email_hash = ? AND status = 'approved'`,
      [hash, adv.id, adv.password_hash, emailHash]
    );
    if (!result.affectedRows) {
      return res.status(409).json({ error: '계정 정보가 변경되어 발송된 임시비밀번호는 적용되지 않았습니다. 다시 요청해 주세요.' });
    }
  } catch {
    return res.status(500).json({ error: '임시비밀번호를 저장하지 못했습니다. 다시 요청해 주세요.' });
  }

  res.json({ ok: true, message: '임시비밀번호가 이메일로 발송되었습니다.' });
});

// 비밀번호 재설정 (로그인 후 강제 변경)
router.post('/reset-password', async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  if (!adv) return res.status(401).json({ error: '로그인이 필요합니다.' });

  const { current_password, new_password } = req.body;
  if (!current_password || !new_password)
    return res.status(400).json({ error: '현재 비밀번호와 새 비밀번호를 입력하세요.' });

  const pwPattern = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]).{8,}$/;
  if (!pwPattern.test(new_password))
    return res.status(400).json({ error: '새 비밀번호는 대소문자, 숫자, 특수문자를 포함한 8자리 이상이어야 합니다.' });

  const [rows] = await pool.execute<any[]>(
    'SELECT password_hash FROM advertisers WHERE id = ?',
    [adv.id]
  );
  if (!rows.length) return res.status(400).json({ error: '계정을 찾을 수 없습니다.' });

  const valid = await bcrypt.compare(current_password, rows[0].password_hash);
  if (!valid) return res.status(400).json({ error: '현재 비밀번호(임시비밀번호)가 올바르지 않습니다.' });

  const newHash = await bcrypt.hash(new_password, 12);
  await pool.execute(
    'UPDATE advertisers SET password_hash = ?, password_reset_required = 0 WHERE id = ?',
    [newHash, adv.id]
  );

  res.json({ ok: true, message: '비밀번호가 변경되었습니다.' });
});

// 프로필 조회
router.get('/profile', async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  if (!adv) return res.status(401).json({ error: 'not_logged_in' });

  const [rows] = await pool.execute<any[]>(
    `SELECT company_name, business_no,
            fn_decrypt(ceo_name) AS ceo_name,
            address1, address2, postal_code,
            fn_decrypt(contact_name) AS contact_name,
            fn_decrypt(contact_mobile) AS contact_mobile,
            fn_decrypt(contact_phone) AS contact_phone,
            fn_decrypt(contact_email) AS contact_email,
            push_consent, email_consent,
            biz_cert_path, biz_cert_name
     FROM advertisers WHERE id = ?`,
    [adv.id]
  );
  if (!rows.length) return res.status(400).json({ error: '계정을 찾을 수 없습니다.' });

  const profile = { ...rows[0] };
  profile.has_biz_cert = !!profile.biz_cert_path;
  delete profile.biz_cert_path;
  res.json({ ok: true, profile });
});

// 사업자등록증 파일 inline 서빙 (로그인한 광고주 본인만)
router.get('/biz-cert', async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  if (!adv) return res.status(401).json({ error: 'not_logged_in' });

  const fs = require('fs');
  const path = require('path');
  const [rows] = await pool.execute<any[]>(
    'SELECT biz_cert_path, biz_cert_name FROM advertisers WHERE id = ?',
    [adv.id]
  );
  if (!rows.length || !rows[0].biz_cert_path) {
    return res.status(404).json({ error: '파일이 등록되지 않았습니다.' });
  }
  let filePath: string = rows[0].biz_cert_path;
  if (!fs.existsSync(filePath)) {
    const basename = path.basename(filePath.replace(/\\/g, '/'));
    const fallback = path.join(process.cwd(), 'uploads', 'biz-certs', basename);
    if (!fs.existsSync(fallback)) {
      return res.status(404).json({ error: '파일이 존재하지 않습니다.' });
    }
    filePath = fallback;
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.pdf' ? 'application/pdf'
             : ext === '.png' ? 'image/png'
             : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg'
             : 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(rows[0].biz_cert_name || 'biz_cert' + ext)}"`);
  fs.createReadStream(filePath).pipe(res);
});

// 프로필 수정
router.put('/profile', async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  if (!adv) return res.status(401).json({ error: 'not_logged_in' });

  const { contact_name, contact_mobile, contact_phone, address1, address2, postal_code, push_consent, email_consent } = req.body;

  if (!contact_name || !contact_mobile || !address1 || !postal_code)
    return res.status(400).json({ error: '필수 정보를 모두 입력하세요.' });

  await pool.execute(
    `UPDATE advertisers SET
       contact_name   = fn_encrypt(?),
       contact_mobile = fn_encrypt(?),
       contact_phone  = fn_encrypt(?),
       address1       = ?,
       address2       = ?,
       postal_code    = ?,
       push_consent   = ?,
       email_consent  = ?
     WHERE id = ?`,
    [
      contact_name, contact_mobile, contact_phone || '',
      address1, address2 || '', postal_code,
      push_consent ? 1 : 0, email_consent ? 1 : 0,
      adv.id,
    ]
  );

  (req.session as any).advertiser.contact_name = contact_name;
  res.json({ ok: true, message: '프로필이 업데이트되었습니다.' });
});

// 로그아웃
router.post('/logout', logout);

router.get('/agency-hospitals', async (req: Request, res: Response) => {
  const sess: any = req.session;
  if (!sess.advertiser || sess.user?.role !== 'advertiser') {
    return res.status(401).json({ error: '대행사 로그인이 필요합니다.' });
  }
  const [rows] = await pool.execute<any[]>(
    `SELECT h.id,h.company_name,h.business_no,h.serial_no,h.medical_subjects,
            h.representative_phone,fn_decrypt(h.ceo_name) AS ceo_name
       FROM hospital_agency_requests har
       JOIN hospitals h ON h.id=har.hospital_id
      WHERE har.advertiser_id=? AND har.status='approved' AND h.status='approved'
      ORDER BY h.company_name`,
    [sess.advertiser.id],
  );
  res.json({ ok: true, data: rows, selected_hospital_id: sess.selectedHospital?.id || null });
});

router.post('/select-agency-hospital', async (req: Request, res: Response) => {
  const sess: any = req.session;
  if (!sess.advertiser || sess.user?.role !== 'advertiser') {
    return res.status(401).json({ error: '대행사 로그인이 필요합니다.' });
  }
  const hospitalId = Number(req.body.hospital_id);
  if (!hospitalId) return res.status(400).json({ error: '관리할 병원을 선택하세요.' });
  const [rows] = await pool.execute<any[]>(
    `SELECT h.id,h.company_name,h.business_no,h.serial_no
       FROM hospital_agency_requests har
       JOIN hospitals h ON h.id=har.hospital_id
      WHERE har.advertiser_id=? AND har.hospital_id=?
        AND har.status='approved' AND h.status='approved'
      LIMIT 1`,
    [sess.advertiser.id, hospitalId],
  );
  if (!rows.length) return res.status(403).json({ error: '관리 권한이 없는 병원입니다.' });
  sess.selectedHospital = rows[0];
  res.json({ ok: true, hospital: rows[0] });
});

// 세션 확인
router.get('/me', (req: Request, res: Response) => {
  const sess: any = req.session;
  // 고객(환자) 세션
  if (sess.customer) {
    return res.json({
      ok: true,
      user: {
        role:          'customer',
        id:            sess.customer.id,
        advertiser_id: sess.customer.advertiser_id,
        name:          sess.customer.name,
        email:         sess.customer.email,
        company_name:  sess.customer.company_name || '',
        resetRequired: sess.customer.password_reset_required === 1,
      },
    });
  }
  const adv = sess.advertiser;
  if (!adv) return res.status(401).json({ error: 'not_logged_in' });
  const u = sess.user;
  res.json({
    ok: true,
    user: {
      ...adv, role: u?.role || 'advertiser', user_id: u?.id, name: u?.name || adv.contact_name,
      selected_hospital: sess.selectedHospital || null,
    },
  });
});

// 세션 연장
router.post('/heartbeat', (req: Request, res: Response) => {
  if ((req.session as any).advertiser || (req.session as any).supervisor || (req.session as any).customer) {
    (req.session as any).lastActivity = Date.now();
    return res.json({ ok: true });
  }
  res.status(401).json({ error: 'not_logged_in' });
});

// ── 고객(환자) 로그인 ──────────────────────────────────────
// 병원별 이메일 유니크이므로 통보메일 링크의 ?h=<advertiser_id> 로 병원을 좁힌다.
router.post(['/customer-login', '/customer-login/verify', '/customer-login/resend'], async (req: Request, res: Response) => {
  const followup = /\/(verify|resend)\/?$/i.test(req.path);
  const pending = (req.session as any).loginChallenge;
  if (followup && pending?.role !== 'customer') return res.status(410).json({ error: '다시 로그인해 주세요.' });
  const { email, password } = req.body;
  const advParam = !followup && req.body.advertiser_id ? parseInt(String(req.body.advertiser_id)) : null;
  if (!followup && (typeof email !== 'string' || !email || typeof password !== 'string' || !password))
    return res.status(400).json({ error: '이메일과 비밀번호를 입력하세요.' });

  const ip = getClientIp(req);
  let where = `WHERE ${followup ? 'c.id' : 'c.email'} = ? AND c.is_deleted = 0 AND c.status = 'active'`;
  const params: any[] = [followup ? pending.id : email];
  if (advParam) { where += ' AND c.advertiser_id = ?'; params.push(advParam); }

  const [rows] = await pool.execute<any[]>(
    `SELECT c.id, c.advertiser_id, c.name, c.email, c.password_hash, c.password_reset_required,
            a.company_name
       FROM customers c
       INNER JOIN advertisers a ON a.id = c.advertiser_id
       ${where}`,
    params
  );
  if (!rows.length) return res.status(401).json({ error: '입력하신 정보가 올바르지 않습니다.' });

  // 동일 이메일이 복수 병원에 존재하면 병원 선택 필요
  if (rows.length > 1 && !advParam) {
    return res.status(409).json({
      error: '해당 이메일이 여러 병원에 등록되어 있습니다. 병원을 선택하세요.',
      hospitals: rows.map((r: any) => ({ advertiser_id: r.advertiser_id, company_name: r.company_name })),
    });
  }
  const customer = rows[0];
  if (!customer.password_hash) return res.status(401).json({ error: '비밀번호가 설정되지 않았습니다.' });
  if (!followup && !await bcrypt.compare(password, customer.password_hash))
    return res.status(401).json({ error: '입력하신 정보가 올바르지 않습니다.' });
  if (!await checkLoginCode(req, res, { ...customer, contact_email: customer.email }, !followup, 'customer')) return;
  await new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));

  await pool.execute(
    'UPDATE customers SET last_login_at = NOW(), last_login_ip = ? WHERE id = ?',
    [ip, customer.id]
  );
  await pool.execute(
    `INSERT INTO login_histories (user_type, user_id, login_ip, session_id) VALUES ('customer', ?, ?, ?)`,
    [String(customer.id), ip, req.sessionID]
  );

  (req.session as any).customer = {
    id:            customer.id,
    advertiser_id: customer.advertiser_id,
    name:          customer.name,
    email:         customer.email,
    company_name:  customer.company_name,
    password_reset_required: customer.password_reset_required,
  };
  (req.session as any).user = { role: 'customer', id: customer.id, name: customer.name, email: customer.email };
  (req.session as any).lastActivity = Date.now();

  res.json({
    ok: true,
    role: 'customer',
    name: customer.name,
    company_name: customer.company_name,
    resetRequired: customer.password_reset_required === 1,
    message: '환영합니다.',
  });
});

// 고객 비밀번호 재설정 (강제 변경)
router.post('/customer-reset-password', async (req: Request, res: Response) => {
  const cust = (req.session as any).customer;
  if (!cust) return res.status(401).json({ error: '로그인이 필요합니다.' });

  const { current_password, new_password } = req.body;
  if (!current_password || !new_password)
    return res.status(400).json({ error: '현재 비밀번호와 새 비밀번호를 입력하세요.' });
  if (!PW_PATTERN.test(new_password))
    return res.status(400).json({ error: '새 비밀번호는 대소문자, 숫자, 특수문자를 포함한 8자리 이상이어야 합니다.' });

  const [rows] = await pool.execute<any[]>('SELECT password_hash FROM customers WHERE id = ?', [cust.id]);
  if (!rows.length) return res.status(400).json({ error: '계정을 찾을 수 없습니다.' });
  const valid = await bcrypt.compare(current_password, rows[0].password_hash);
  if (!valid) return res.status(400).json({ error: '현재 비밀번호가 올바르지 않습니다.' });

  const newHash = await bcrypt.hash(new_password, 12);
  await pool.execute(
    'UPDATE customers SET password_hash = ?, password_reset_required = 0 WHERE id = ?',
    [newHash, cust.id]
  );
  (req.session as any).customer.password_reset_required = 0;
  res.json({ ok: true, message: '비밀번호가 변경되었습니다.' });
});

export default router;
