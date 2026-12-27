import crypto from 'crypto';
import { systemSender, systemTransport } from './system-mail';
import type { Request, Response } from 'express';

const lifetime = 5 * 60_000;
const cooldown = 60_000;
const secret = crypto.randomBytes(32);
const digest = (value: string) => crypto.createHmac('sha256', secret).update(value).digest();

const roleNames = { advertiser: '대행사 관리자', doctor: '의사', manager: '병원 담당자', customer: '내 예약 일정' };
type LoginRole = keyof typeof roleNames;

export function loginEmail(code: string, role: LoginRole = 'advertiser') {
  return {
    subject: '[KmediCore] ' + roleNames[role] + ' 로그인 인증번호',
    text: `KmediCore 로그인 인증번호는 ${code}입니다. 5분 이내에 입력하세요. 본인이 요청하지 않았다면 비밀번호를 변경하세요. 인증번호를 누구에게도 알려주지 마세요.`,
    html: `<!doctype html><html lang="ko"><body style="margin:0;background:#f1f5f9;color:#172339;font-family:Arial,'Apple SD Gothic Neo','Malgun Gothic',sans-serif">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:32px 12px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:white;border-radius:16px;border:1px solid #dce5ef">
        <tr><td style="background:#102a43;border-radius:16px 16px 0 0;padding:22px 28px;color:white;font-size:21px;font-weight:bold"><span style="color:#53dfc9">✚</span> KmediCore</td></tr>
        <tr><td style="padding:30px 26px">
          <div style="font-size:13px;font-weight:bold;color:#087369">${roleNames[role]} · 2단계 인증</div>
          <h1 style="font-size:23px;margin:10px 0 12px">로그인 인증번호입니다</h1>
          <p style="font-size:15px;line-height:1.65;margin:0">로그인을 진행 중인 화면에 아래 6자리 숫자를 입력해 주세요.</p>
          <div style="text-align:center;background:#edf9f7;border:1px solid #c7ece6;border-radius:12px;padding:22px 0;margin:24px 0">
            <strong style="font:700 34px monospace;letter-spacing:6px;color:#103d42">${code}</strong>
            <div style="color:#08675d;font-size:13px;margin-top:10px">발급 후 5분간 유효 · 1회 사용</div>
          </div>
          <p style="font-size:13px;color:#475569;line-height:1.7;margin:0">인증번호는 누구에게도 알려주지 마세요. 본인이 요청하지 않았다면 로그인하지 말고 비밀번호를 변경해 주세요.</p>
        </td></tr>
        <tr><td style="border-top:1px solid #e2e8f0;padding:18px 26px;color:#64748b;font-size:12px">이 메일은 발송 전용입니다. 회신은 받지 않습니다.</td></tr>
      </table></td></tr></table></body></html>`
  };
}

// One active challenge per role and account. Only the opaque challenge ID goes into the session.
type Challenge = {
  nonce: string; fingerprint: Buffer; hash: Buffer; expires: number; retry: number; attempts: number;
};
const challenges = new Map<string, Challenge>();
const sending = new Set<string>();
setInterval(() => {
  for (const [id, item] of challenges) if (item.expires <= Date.now()) challenges.delete(id);
}, lifetime).unref();

type Account = { id: number; contact_email: string; password_hash: string; business_no?: string; advertiser_id?: number; staffBiz?: string };
function fingerprint(a: Account) {
  return digest(JSON.stringify([a.id, a.contact_email, a.password_hash, a.business_no, a.advertiser_id]));
}

export async function checkLoginCode(req: Request, res: Response, account: Account, initial: boolean, role: LoginRole) {
  res.set('Cache-Control', 'no-store');
  const session = req.session as any;
  const id = role + ":" + account.id;
  const current = challenges.get(id);
  if (!initial && (!current || current.attempts <= 0 || current.expires <= Date.now() ||
      current.nonce !== session.loginChallenge?.nonce ||
      !crypto.timingSafeEqual(current.fingerprint, fingerprint(account)))) {
    res.status(410).json({ error: '인증 요청이 만료되었습니다. 다시 로그인해 주세요.' });
    return false;
  }
  if (sending.has(id)) {
    res.status(429).json({ error: '메일 발송 중입니다. 잠시 후 다시 시도하세요.' });
    return false;
  }
  if (!initial && /\/verify\/?$/i.test(req.path)) {
    const code = req.body.code;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) ||
        !crypto.timingSafeEqual(current.hash, digest(current.nonce + code))) {
      if (--current.attempts <= 0) {
        current.retry = Date.now() + cooldown;
        res.status(410).json({ error: '인증번호를 5회 잘못 입력했습니다. 다시 로그인해 주세요.' });
      } else {
        res.status(401).json({ error: `인증번호가 일치하지 않습니다. 남은 횟수 ${current.attempts}회` });
      }
      return false;
    }
    challenges.delete(id);
    return true;
  }
  const now = Date.now();
  if (current && current.retry > now) {
    res.status(429).json({ error: `${Math.ceil((current.retry - now) / 1000)}초 후에 인증번호를 다시 요청하세요.` });
    return false;
  }
  const to = account.contact_email?.trim();
  if (!to || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(to)) {
    res.status(503).json({ error: '등록된 이메일과 인증 메일 발송 설정을 확인해 주세요.' });
    return false;
  }
  const code = crypto.randomInt(1000000).toString().padStart(6, '0');
  const nonce = crypto.randomUUID();
  sending.add(id);
  try {
    // The manual email logger stores message bodies. Never send login codes through it.
    await systemTransport().sendMail({ from: systemSender, to: { name: '', address: to }, ...loginEmail(code, role) });
    const sent = Date.now();
    challenges.set(id, { nonce, fingerprint: fingerprint(account), hash: digest(nonce + code),
      expires: sent + lifetime, retry: sent + cooldown, attempts: 5 });
    session.loginChallenge = { id: account.id, role, nonce, staffBiz: account.staffBiz };
    res.json({ codeRequired: true, expiresIn: lifetime / 1000, resendIn: cooldown / 1000,
      emailHint: to.replace(/^(.).*@/, '$1***@') });
  } catch {
    res.status(503).json({ error: '인증 메일을 보내지 못했습니다. 잠시 후 다시 시도하세요.' });
  } finally {
    sending.delete(id);
  }
  return false;
}
