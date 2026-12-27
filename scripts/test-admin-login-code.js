// npm run build && node --test scripts/test-admin-login-code.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');
const { checkLoginCode } = require('../dist/services/login-code');

test('agency email verification is session-bound, expires and is single-use', async t => {
  const messages = [];
  process.env.ADMIN_OTP_SMTP_PASS = 'test-only';
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async msg => messages.push(msg)
  }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const account = { id: 42, contact_email: 'admin@example.com', business_no: '123', password_hash: 'test' };
  const session = {};
  const lastCode = () => messages.at(-1).text.match(/\d{6}/)[0];
  async function attempt(action, code, expected, state = session, role = 'advertiser') {
    let status = 200;
    const res = {
      set() {}, status(value) { status = value; return this; },
      json(body) { assert.ok(!body.ok); }
    };
    const verified = await checkLoginCode({ path: '/login/' + action, session: state, body: { code } },
      res, account, action === 'start', role);
    assert.equal(status, expected);
    assert.equal(verified, expected === 200 && action === 'verify');
  }
  await attempt('start', null, 200);
  assert.equal(messages[0].from.address, 'no-reply@kmedicore.kr');
  assert.equal(messages[0].to.address, account.contact_email);
  assert.ok(messages[0].html.includes(lastCode()));
  const agencyCode = lastCode();
  for (const role of ['doctor', 'manager', 'customer']) {
    const other = {};
    await attempt('start', null, 200, other, role);
    assert.equal(other.loginChallenge.role, role);
    await attempt('verify', lastCode(), 410, session, role);
    await attempt('verify', lastCode(), 200, other, role);
  }
  assert.equal(session.loginChallenge.role, 'advertiser');
  await attempt('verify', agencyCode, 410, {});
  await attempt('verify', lastCode(), 410, {});
  await attempt('resend', null, 429);
  const previous = { ...session };
  now += 61000;
  await attempt('resend', null, 200);
  await attempt('verify', lastCode(), 410, previous);
  await attempt('verify', lastCode(), 200);
  await attempt('verify', lastCode(), 410);
  await attempt('start', null, 200);
  now += 301000;
  await attempt('verify', lastCode(), 410);
  await attempt('start', null, 200);
  for (let i = 1; i <= 5; i++) await attempt('verify', 'bad', i === 5 ? 410 : 401);
  await attempt('verify', lastCode(), 410);
  await attempt('start', null, 429);
});
