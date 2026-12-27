// Run after npm run build. Use the real template with a stub SMTP server and account.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcrypt');
const nodemailer = require('nodemailer');

test('password recovery activates a temporary password only after SMTP acceptance', async t => {
  const original = await bcrypt.hash('PreviousPassword!', 4);
  const account = {
    id: 123, business_no: '111-11-11111', status: 'approved', contact_name: 'Test',
    contact_email: 'test@example.invalid', password_hash: original
  };
  let failure = true;
  let message;
  const db = require.resolve('../dist/config/database');
  require.cache[db] = { loaded: true, exports: { execute: async (sql, params) => {
    if (sql.includes('FROM advertisers')) return [[{ ...account }]];
    if (sql.includes('UPDATE advertisers')) {
      assert.equal(params[2], original);
      account.password_hash = params[0];
      return [{ affectedRows: 1 }];
    }
    assert.match(sql, /INSERT INTO email_logs/);
    return [{}];
  } } };
  process.env.SMTP_USER = 'no-reply@kmedicore.kr';
  process.env.SMTP_PASS = 'test-only';
  t.mock.method(nodemailer, 'createTransport', options => ({
    sendMail: async mail => {
      assert.equal(account.password_hash, original);
      assert.equal(options.auth.user, 'no-reply@kmedicore.kr');
      assert.equal(options.requireTLS, true);
      message = mail;
      if (failure) throw new Error('535 test rejection');
    }
  }));
  const app = express();
  app.use(express.json(), require('../dist/routes/auth').default);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const recover = () => fetch('http://127.0.0.1:' + server.address().port + '/forgot-password', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ business_no: account.business_no, email: account.contact_email })
  });
  const failed = await recover();
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /535/);
  assert.equal(account.password_hash, original);
  failure = false;
  assert.equal((await recover()).status, 200);
  assert.equal(message.from.address, 'no-reply@kmedicore.kr');
  assert.equal(message.to, account.contact_email);
  assert.match(message.subject, /KmediCore/);
  const password = message.html.match(/>([a-zA-Z0-9!@#$%^&*]{8})<\/p>/)[1];
  assert.ok(await bcrypt.compare(password, account.password_hash));
});
