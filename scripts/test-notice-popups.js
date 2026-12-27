// Isolated SQLite database, Korean-only notices, no translation calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
require('ts-node/register/transpile-only');

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'care-notices-'));
process.chdir(temp);
process.env.DB_DRIVER = 'sqlite';
const { default: pool, checkDatabaseConnection } = require('../src/config/database');
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  req.session = {advertiser:{id:1}, selectedHospital:{id: Number(req.get('test-hospital') || 3)}};
  next();
});
app.use('/notices', require('../src/routes/notice').default);

async function test() {
  await checkDatabaseConnection();
  await pool.execute("INSERT INTO hospitals(id,company_name,hospital_id,business_no,serial_no,status) VALUES (3,'Clinic','mods','test','test','approved')");
  await pool.execute("INSERT INTO hospital_agency_requests(hospital_id,advertiser_id,status,token_hash) VALUES (3,1,'approved','test')");
  const server = app.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/notices';
  const feed = async () => (await (await fetch(url+'/popups/mods')).json()).data;
  const date = offset => new Date(Date.now()+9*3600000+offset*86400000).toISOString().slice(0,10);
  const day = date(0);
  const save = (id, fields, hospital=3) => fetch(id ? url+'/'+id : url, {
    method:id ? 'PUT' : 'POST', headers:{'Content-Type':'application/json','test-hospital':String(hospital)},
    body:JSON.stringify({ title:'공지',content:'본문', supported_languages:['ko'], ...fields })
  });
  try {
    const {id} = await (await save(null,{})).json();
    assert.ok(id);
    assert.deepEqual(await feed(),[]);
    const schedule = {popup_from:day,popup_to:day};
    for (const invalid of [{popup_from:day},{...schedule,popup_to:date(-1)},
      {...schedule,popup_from:'2026-02-30'},{...schedule,popup_position:'bad'}]) {
      assert.equal((await save(id,invalid)).status,400);
    }
    assert.equal((await save(id,schedule,4)).status,403);
    for (const position of ['top-left','center','top-right']) {
      assert.ok((await save(id,{...schedule,popup_position:position})).ok);
      assert.deepEqual(await feed(),[{id,position}]);
      const {notice} = await (await fetch(url+'/'+id+'?mode=edit')).json();
      assert.deepEqual([notice.popup_position,notice.popup_from,notice.popup_to],[position,day,day]);
    }
    assert.deepEqual((await (await fetch(url+'/popups/other')).json()).data,[]);
    await pool.execute("UPDATE hospital_agency_requests SET status='pending'");
    assert.deepEqual(await feed(),[]);
    await pool.execute("UPDATE hospital_agency_requests SET status='approved'");
    for (const offset of [-1,1]) {
      assert.ok((await save(id,{popup_from:date(offset),popup_to:date(offset)})).ok);
      assert.deepEqual(await feed(),[]);
    }
    assert.ok((await save(id,{popup_from:'',popup_to:''})).ok);
    assert.deepEqual(await feed(),[]);
    const second = await (await save(null,{...schedule,title:'새 공지',popup_position:'center'})).json();
    assert.deepEqual(await feed(),[{id:second.id,position:'center'}]);
    await pool.execute('UPDATE notices SET is_deleted=1 WHERE id=?',[second.id]);
    assert.deepEqual(await feed(),[]);
    console.log('Notice popup schedule, position and hospital scope passed');
  } finally { server.close(); }
}
test().catch(error => {console.error(error); process.exitCode=1;}).finally(async () => {
  await pool.end();
  process.chdir(root);
  fs.rmSync(temp,{recursive:true,force:true});
});
