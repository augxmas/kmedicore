// Run with node scripts/test-sqlite-dashboard.js from the project root.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('ts-node/register/transpile-only');

// The SQLite pool resolves its file relative to cwd at import time.
const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'care-dashboard-'));
process.chdir(temp);
process.env.DB_DRIVER = 'sqlite';
const { default: pool, checkDatabaseConnection, translateQueryForSqlite } = require('../src/config/database');

async function get(name, url) {
  const router = require('../src/routes/' + name).default;
  const route = router.stack.find(layer => layer.route?.path === url && layer.route.methods.get).route;
  const req = { session: { advertiser: { id: 1 }, selectedHospital:{id:3} }, query: {} };
  let result;
  await route.stack.at(-1).handle(req, {
    json(data) { result = data; },
    status(code) { throw Error(name + url + ' returned ' + code); },
  });
  assert.equal(result?.ok, true, name + url);
  return result;
}

async function test() {
  await checkDatabaseConnection();
  const empty = await get('campaign', '/customer-stats');
  assert.equal(empty.stats.total_customers, 0);

  await pool.execute(`INSERT INTO campaigns (id,advertiser_id,hospital_id,campaign_name,from_date,to_date)
    VALUES ('a',1,3,'A',CURDATE(),CURDATE()), ('b',2,4,'B',CURDATE(),CURDATE()), ('c',1,4,'C',CURDATE(),CURDATE())`);
  await pool.execute(`INSERT INTO customer_visits
    (campaign_id,visited_at,user_id,hospital_patient_id,email,visit_type,treated_at,payment_amount)
    VALUES ('a',NOW(),'p',NULL,'a@example.org','treated',NOW(),100),
           ('a',date('now','localtime','start of month','-1 day'),'  ','hospital-only','b@example.org','lead',NULL,NULL),
           ('a',date('now','localtime','start of month','+1 month'),'q',NULL,NULL,'lead',NULL,NULL),
           ('c',NOW(),'other-hospital',NULL,NULL,'lead',NULL,NULL),
           ('b',NOW(),'other',NULL,NULL,'treated',NOW(),500)`);
  const { stats } = await get('campaign', '/customer-stats');
  assert.deepEqual(stats, {
    total_customers: 3, total_patients: 2, month_customers: 1, month_patients: 1,
    today_customers: 1, today_patients: 1, channel_count: 0, recruiter_count: 0,
  });
  await pool.execute("INSERT INTO campaign_popup_views(token,campaign_id,clicked,visit_id) VALUES ('t1','a',1,1),('t2','a',1,2)");
  const list=await get('campaign','/');
  assert.equal(list.total,1);
  const campaign=list.data[0];
  assert.equal(campaign.patient_count,2);
  assert.equal(campaign.conversion_rate,66.7);
  assert.equal(campaign.popup_patients,1);
  await pool.execute("INSERT INTO surveys(id,advertiser_id,hospital_id,title) VALUES(1,1,3,'S')");
  await pool.execute("INSERT INTO survey_submissions(survey_id,advertiser_id,hospital_id,email) VALUES(1,1,3,'a@example.org'),(1,1,3,'b@example.org')");
  const survey=await get('survey','/dashboard-stats');
  assert.equal(survey.survey_customer_patients,1);
  assert.equal(survey.top_conversion.rate,50);
  await pool.execute("UPDATE customer_visits SET user_id=NULL WHERE id=1");
  assert.equal((await get('campaign','/customer-stats')).stats.today_patients,0);
  assert.equal((await get('survey','/dashboard-stats')).survey_customer_patients,0);
  assert.equal((await get('settlement', '/dashboard')).month_revenue, 100);
  assert.equal((await get('settlement', '/period')).data[0].revenue, 100);

  await pool.execute(`INSERT INTO notices (advertiser_id,hospital_id,title,created_at)
    VALUES (1,3,'current',NOW()), (1,3,'previous',NOW() - INTERVAL 7 DAY)`);
  assert.equal((await get('notice', '/stats')).week, 1);
  await pool.execute("INSERT INTO doctors(id,advertiser_id,hospital_id,name,email) VALUES(1,1,3,'A','doctor@example.org')");
  await pool.execute(`INSERT INTO appointments (advertiser_id,doctor_id,status,start_at,end_at)
    VALUES (1,1,'absent',CURDATE(),NOW()), (1,2,'absent',CURDATE()+INTERVAL 1 DAY,NOW()+INTERVAL 2 DAY)`);
  assert.equal((await get('schedule', '/dashboard-stats')).absent_doctors, 1);
  await get('video', '/stats');

  // Fix the SQLite clock after translation to exercise a Monday-Sunday week spanning New Year.
  const { sql } = translateQueryForSqlite(`SELECT
    YEARWEEK(d,1)=YEARWEEK(CURDATE(),1) AS same_week,
    DATE_FORMAT(NOW(),'%Y-%m-01') + INTERVAL 1 MONTH AS next_month,
    DATE_FORMAT(d,'%Y-%m-%d %H:%i:%s') AS stamp
    FROM (SELECT ? AS d)`, []);
  const fixed = sql.replaceAll("'now', 'localtime'", "'2020-12-31'");
  for (const [d, expected] of [['2020-12-27',0],['2020-12-28',1],['2021-01-03',1],['2021-01-04',0]]) {
    const stamp = d + ' 23:59:58';
    const [[row]] = await pool.query(fixed, [stamp]);
    assert.deepEqual(row, { same_week: expected, next_month: '2021-01-01', stamp });
  }
  console.log('SQLite dashboard checks passed');
}

test().finally(async () => {
  await pool.end();
  process.chdir(root);
  fs.rmSync(temp, { recursive: true, force: true });
}).catch(error => { console.error(error); process.exitCode = 1; });
