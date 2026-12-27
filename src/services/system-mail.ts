import nodemailer from 'nodemailer';

export const systemSender = { name: 'KmediCore', address: 'no-reply@kmedicore.kr' };

export function systemTransport() {
  // Support installations that still have separate login-mail credentials.
  const legacy = !!process.env.ADMIN_OTP_SMTP_PASS;
  const host = legacy ? process.env.ADMIN_OTP_SMTP_HOST : process.env.SMTP_HOST;
  const port = Number((legacy ? process.env.ADMIN_OTP_SMTP_PORT : process.env.SMTP_PORT) || 587);
  const pass = legacy ? process.env.ADMIN_OTP_SMTP_PASS : process.env.SMTP_PASS;
  if (!pass || (!legacy && process.env.SMTP_USER && process.env.SMTP_USER !== systemSender.address)) {
    throw new Error('Kmedicore SMTP 설정을 확인해 주세요.');
  }
  return nodemailer.createTransport({
    host: host || 'muon.kr', port, secure: port === 465, requireTLS: true,
    auth: { user: systemSender.address, pass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000
  });
}
