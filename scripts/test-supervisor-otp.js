// Run after npm run build. Use a separate in-memory factor and stub only CRM history.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const express = require('express');
const session = require('express-session');
const { TOTP } = require('otpauth');

test('supervisor enrollment, session invalidation, single use and throttling', async t => {
  const username = process.env.SUPERVISOR_USERNAME = 'otp-test';
  const password = process.env.SUPERVISOR_PASSWORD = randomUUID();
  process.env.SUPERVISOR_OTP_KEY = randomUUID();
  process.env.SUPERVISOR_OTP_DB = ':memory:';
  const database = require.resolve('../dist/config/database');
  require.cache[database] = { loaded: true, exports: { execute: async () => [[]] } };
  const app = express();
  app.use(express.json(), session({ secret: randomUUID(), resave: false, saveUninitialized: false }));
  app.use((req, _res, next) => {
    if (req.headers['x-test-legacy']) req.session.supervisor = { username, otpVersion: 'password-only' };
    next();
  });
  app.use('/api/admin', require('../dist/routes/admin').default);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  function client(legacy = false) {
    let cookie = '';
    return async (status, fields) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/admin/' +
        (fields ? 'login' : 'me'), {
        method: fields ? 'POST' : 'GET',
        headers: { cookie, 'Content-Type': 'application/json', ...(legacy && { 'x-test-legacy': '1' }) },
        body: fields && JSON.stringify({ username, password, ...fields })
      });
      cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie;
      assert.equal(response.status, status);
      return response.json();
    };
  }
  const previous = client(), setup = client(), login = client();
  await client(true)(401);
  assert.ok((await previous(200, { enroll: false })).otpRequired);
  await previous(401);
  await setup(401, { password: 'wrong' });
  await client()(410, { code: '123456' });
  const enrollment = await setup(200, {});
  assert.equal(enrollment.otpRequired, true);
  assert.ok(!enrollment.ok);
  assert.match(enrollment.qr, /^data:image\/png;base64,/);
  await setup(401);
  await setup(401, { code: 'bad' });
  await setup(401);
  const otp = new TOTP({ secret: enrollment.secret });
  const code = otp.generate({ timestamp: Date.now() - 30000 });
  assert.ok((await setup(200, { code })).ok);
  await setup(200);
  await client(true)(401);
  await previous(401);
  assert.deepEqual(await login(200, {}), { otpRequired: true });
  assert.deepEqual(await login(200, { enroll: false }), { otpRequired: true });
  assert.deepEqual(await login(200, { enroll: true }), { otpRequired: true });
  await login(401);
  await login(409, { code });
  assert.ok((await login(200, { code: otp.generate() })).ok);
  await login(200);
  for (let i = 0; i < 5; i++) await client()(401, { code: 'bad' });
  await client()(429, { code: 'bad' });
});
