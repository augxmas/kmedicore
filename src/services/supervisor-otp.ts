import crypto from 'crypto';
import path from 'path';
import sqlite3 from 'sqlite3';
import { TOTP, Secret } from 'otpauth';
import { Request, Response, NextFunction } from 'express';
const QRCode = require('qrcode');

// Keep the single supervisor's second factor independent of the CRM DB fallback.
const filename = process.env.SUPERVISOR_OTP_DB || path.resolve('database/supervisor-otp.sqlite');
let connection: Promise<sqlite3.Database>;
function database() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filename, err => {
      if (err) return reject(err);
      db.run(`CREATE TABLE IF NOT EXISTS factor (
        id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL,
        encrypted TEXT NOT NULL, last_step INTEGER NOT NULL
      )`, error => error ? reject(error) : resolve(db));
    });
  });
  return connection;
}

type Factor = { version: string; encrypted: string; last_step: number };
async function current(): Promise<Factor | undefined> {
  const db = await database();
  return new Promise((resolve, reject) => db.get('SELECT * FROM factor WHERE id=1',
    (err, row: Factor) => err ? reject(err) : resolve(row)));
}

function key() {
  const value = process.env.SUPERVISOR_OTP_KEY || process.env.SESSION_SECRET;
  if (!value) throw new Error('Missing OTP encryption key');
  return crypto.createHash('sha256').update('supervisor-otp:v1:' + value).digest();
}

function seal(secret: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function open(value: string) {
  const data = Buffer.from(value, 'base64');
  const cipher = crypto.createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
}

function totp(label: string, secret: string) {
  return new TOTP({ issuer: 'Kmedicore', label, secret, digits: 6, period: 30, algorithm: 'SHA1' });
}

// Only count attempts after the correct supervisor password. A new session
// must not reset the failure limit for this single account.
let failures = 0;
let retryAt = 0;
export async function verifySupervisorOtp(req: Request, res: Response): Promise<string | null> {
  const { username, code } = req.body;
  const session = req.session as any;
  const active = await current();
  if (Date.now() < retryAt) {
    res.status(429).json({ error: '인증 시도가 많습니다. 잠시 후 다시 시도하세요.' });
    return null;
  }
  if (!code) {
    if (active) {
      res.json({ otpRequired: true });
    } else {
      const secret = new Secret({ size: 20 }).base32;
      const qr = await QRCode.toDataURL(totp(username, secret).toString(), { width: 224, margin: 4 });
      session.otpSetup = { encrypted: seal(secret), expires: Date.now() + 300000, username };
      res.json({ otpRequired: true, qr, secret });
    }
    return null;
  }
  const setup = session.otpSetup;
  if (!active && (!setup || setup.expires < Date.now() || setup.username !== username)) {
    res.status(410).json({ error: '등록 시간이 만료되었습니다. 처음부터 다시 시도하세요.' });
    return null;
  }
  const encrypted = active ? active.encrypted : setup.encrypted;
  const timestamp = Date.now();
  const delta = typeof code === 'string' && /^\d{6}$/.test(code)
    ? totp(username, open(encrypted)).validate({ token: code, window: 1, timestamp }) : null;
  if (delta === null) {
    if (++failures >= 5) { failures = 0; retryAt = Date.now() + 60000; }
    res.status(401).json({ error: '인증 코드가 올바르지 않습니다. 휴대폰 시간과 코드를 확인하세요.' });
    return null;
  }
  const step = Math.floor(timestamp / 30000) + delta;
  const version = active ? active.version : crypto.randomUUID();
  const db = await database();
  // Atomically claim the time step, even for simultaneous requests.
  const changed = await new Promise<number>((resolve, reject) => db.run(
    active ? 'UPDATE factor SET last_step=? WHERE version=? AND last_step<?'
      : 'INSERT OR IGNORE INTO factor VALUES (1,?,?,?)',
    active ? [step, version, step] : [version, encrypted, step],
    function(err) { if (err) reject(err); else resolve(this.changes); }));
  if (!changed) {
    res.status(409).json({ error: '이미 사용한 코드이거나 등록 상태가 변경됐습니다. 다음 코드를 입력하세요.' });
    return null;
  }
  failures = 0;
  return version;
}

export async function checkSupervisorSession(req: Request, res: Response, next: NextFunction) {
  const session = req.session as any;
  if (!session.supervisor) return next();
  try {
    const active = await current();
    if (!active || !active.version || session.supervisor.otpVersion !== active.version) {
      delete session.supervisor;
    }
    next();
  } catch {
    res.status(503).json({ error: '관리자 인증 상태를 확인할 수 없습니다.' });
  }
}
