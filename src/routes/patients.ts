import { Router, Request, Response, RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import pool from '../config/database';
import { requireAdvertiser } from '../middleware/auth';
import { hospitalId, requireHospital } from '../middleware/hospital';
import { gridConditions } from '../utils/grid-conditions';
import { sendRawEmail } from '../services/email.service';

const router = Router();
router.use(requireAdvertiser, requireHospital, (req,res,next)=>{
  if (!['advertiser','doctor','manager'].includes((req.session as any).user?.role))
    return res.status(403).json({error:'환자 관리 권한이 없습니다.'});
  next();
});
function handler(fn:(req:Request,res:Response)=>Promise<unknown>):RequestHandler {
  return (req,res,next)=>{fn(req,res).catch(next);};
}
const scope = (req:Request) => [(req.session as any).advertiser.id, hospitalId(req)];
async function rows(sql:string, params:any[]) {
  return (await pool.execute<any[]>(sql,params))[0];
}
const profile = ['name','mobile','phone','gender','nationality','birth_ymd','pronunciation_ko','address','postal_code','job','company','sns'];
const editable = [...profile,'email','user_id','hospital_patient_id','customer_note','referrer_name','referrer_email'];
const columns = [...editable,'visited_at','treated_at','visit_type','treatment_amount','treatment_discount_rate','payment_amount','payment_method','doctor_id','manager_id','recruiter_id'];
const visitScope = 'SELECT id FROM campaigns WHERE advertiser_id=? AND hospital_id=?';
const emailPattern = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

// The history button and the response dialog must resolve the same submitted records.
function linkedSubmissions(email:string, originalEmail:string, visitId:string) {
  return `FROM survey_submissions ss
    WHERE ss.advertiser_id=? AND ss.hospital_id=? AND ss.submitted_at IS NOT NULL
      AND NULLIF(TRIM(ss.email),'') IS NOT NULL
      AND (LOWER(TRIM(ss.email))=LOWER(TRIM(${email}))
           OR LOWER(TRIM(ss.email))=${originalEmail} OR ss.matched_visit_id=${visitId})`;
}

export const customerList = handler(async(req,res)=>{
  const args:any[] = [...scope(req), ...scope(req)];
  let where = 'WHERE 1=1';
  const {campaign,from_date,to_date} = req.query;
  if (campaign) {
    where += ' AND (cv.campaign_name LIKE ? OR cv.campaign_id LIKE ?)';
    args.push(`%${campaign}%`,`%${campaign}%`);
  }
  for (const [param,key] of Object.entries({customer_name:'name',email:'email',sns:'sns',channel:'channel'})) {
    if (req.query[param]) { where += ` AND cv.${key} LIKE ?`; args.push(`%${req.query[param]}%`); }
  }
  if (from_date) { where+=' AND DATE(cv.visited_at)>=?'; args.push(from_date); }
  if (to_date) { where+=' AND DATE(cv.visited_at)<=?'; args.push(to_date); }
  const filters = gridConditions(req,args,'groupedCustomers');
  const combined = `SELECT 'visit' AS kind, v.id AS visit_id, v.campaign_id,c.campaign_name,
        c.discount_rate AS campaign_discount_rate,v.channel,v.birth_ym,${columns.map(k=>'v.'+k).join(',')}
      FROM customer_visits v JOIN campaigns c ON c.id=v.campaign_id
      WHERE c.advertiser_id=? AND c.hospital_id=?
    UNION ALL
      SELECT 'direct',p.id,NULL,'문진 전환',0,NULL,NULL,${columns.map(k=>'p.'+k).join(',')}
      FROM direct_patients p WHERE p.advertiser_id=? AND p.hospital_id=?`;
  const source = `FROM (SELECT cv.*,d.name AS doctor_name,m.name AS manager_name,r.company_name AS recruiter_name,
       cv.visited_at AS latest, MAX(cv.visit_type='treated') OVER grp AS any_treated,
       SUM(cv.visit_type='treated') OVER grp AS treated_count,
       SUM(CASE WHEN cv.visit_type='treated' THEN COALESCE(cv.treatment_amount,cv.payment_amount,0) ELSE 0 END) OVER grp AS treated_amount,
       SUM(CASE WHEN cv.visit_type='treated' THEN COALESCE(cv.payment_amount,0) ELSE 0 END) OVER grp AS payment_amount_sum,
       ROW_NUMBER() OVER (grp ORDER BY cv.visited_at DESC,cv.visit_id DESC) AS rn
     FROM (${combined}) cv
     LEFT JOIN doctors d ON d.id=cv.doctor_id LEFT JOIN managers m ON m.id=cv.manager_id
     LEFT JOIN recruiters r ON r.id=cv.recruiter_id
     ${where} WINDOW grp AS (PARTITION BY cv.kind,cv.campaign_id,cv.name,LOWER(TRIM(cv.email)),
         CASE WHEN NULLIF(TRIM(cv.email),'') IS NULL OR cv.kind='direct' THEN cv.visit_id END)
    ) grouped_visits WHERE rn=1 ${filters}`;
  const size = Math.max(1, Math.min(1000,parseInt(String(req.query.size))||20));
  const page = Math.max(1,parseInt(String(req.query.page))||1);
  const [{total}] = await rows('SELECT COUNT(*) AS total '+source,args);
  const history = linkedSubmissions('pg.email','dp.source_email',"CASE WHEN pg.kind='visit' THEN pg.visit_id END");
  const data = await rows(`SELECT pg.*, EXISTS(SELECT 1 ${history}) AS has_survey_response
    FROM (SELECT * ${source} ORDER BY name,email,latest DESC,visit_id DESC LIMIT ? OFFSET ?) pg
    LEFT JOIN direct_patients dp ON pg.kind='direct' AND dp.id=pg.visit_id
    ORDER BY pg.name,pg.email,pg.latest DESC,pg.visit_id DESC`,
    [...scope(req),...args,size,(page-1)*size]);
  res.json({ok:true,total,data});
});

router.post('/convert',handler(async (req,res)=>{
  const ids = scope(req);
  if (!Number.isSafeInteger(req.body.submission_id)) return res.status(400).json({error:'문진 응답을 선택하세요.'});
  const [submission] = await rows('SELECT id, email FROM survey_submissions WHERE advertiser_id=? AND hospital_id=? AND id=? AND email IS NOT NULL',[...ids,req.body.submission_id]);
  if (!submission) return res.status(404).json({error:'문진 응답을 찾을 수 없습니다.'});
  const email = submission.email.trim().toLowerCase();
  const [existing] = await rows(`SELECT id FROM customer_visits WHERE campaign_id IN (${visitScope}) AND (LOWER(TRIM(email))=? OR id IN
      (SELECT matched_visit_id FROM survey_submissions WHERE advertiser_id=? AND hospital_id=? AND LOWER(TRIM(email))=?))
    UNION ALL SELECT id FROM direct_patients WHERE advertiser_id=? AND hospital_id=? AND (source_email=? OR LOWER(email)=?) LIMIT 1`,[...ids,email,...ids,email,...ids,email,email]);
  if (existing) return res.status(409).json({error:'이미 연결된 환자입니다.'});
  const history = await rows('SELECT personal_data FROM survey_submissions WHERE advertiser_id=? AND hospital_id=? AND LOWER(TRIM(email))=? ORDER BY submitted_at DESC,id DESC',[...ids,email]);
  const data:Record<string,string> = {};
  for (const item of history) {
    let fields;
    try { fields = JSON.parse(item.personal_data); } catch { continue; }
    for (const key of profile) if (!data[key] && typeof fields?.[key]==='string') data[key]=fields[key].trim();
  }
  data.name = String(req.body.name || data.name || '').trim();
  if (!data.name || data.name.length>500 || !emailPattern.test(email)) return res.status(400).json({error:'이름과 인증된 이메일이 필요합니다.'});
  try {
    const [result] = await pool.execute<any>(`INSERT INTO direct_patients (advertiser_id,hospital_id,source_submission_id,source_email,email,visited_at,${profile.join(',')})
      VALUES (?,?,?,?,?,NOW(),${profile.map(()=>'?').join(',')})`,[...ids,submission.id,email,email,...profile.map(k=>data[k]||null)]);
    res.json({ok:true,id:result.insertId});
  } catch (e:any) {
    if (['SQLITE_CONSTRAINT','ER_DUP_ENTRY'].includes(e.code)) return res.status(409).json({error:'이미 전환된 환자입니다.'});
    throw e;
  }
}));

async function patient(req:Request,kind=req.params.kind) {
  const direct=kind==='direct';
  if (!direct && kind!=='visit') return;
  const table=direct?'direct_patients':'customer_visits';
  const where=direct?'id=? AND advertiser_id=? AND hospital_id=?':`id=? AND campaign_id IN (${visitScope})`;
  const args=[req.params.id,...scope(req)];
  const [data]=await rows(`SELECT id,${columns.join(',')},${direct?'source_email':'campaign_id,channel,nickname'} FROM ${table} WHERE ${where}`,args);
  if (data) return {data,table,where,args,direct};
}

async function choices(req:Request) {
  const ids=scope(req);
  const staff=' WHERE advertiser_id=? AND hospital_id=? AND is_deleted=0 AND status=\'active\' ORDER BY name';
  return {
    doctor_id:await rows('SELECT id,name FROM doctors'+staff,ids),
    manager_id:await rows('SELECT id,name FROM managers'+staff,ids),
    recruiter_id:await rows('SELECT id,company_name AS name FROM recruiters WHERE advertiser_id=? AND is_deleted=0 ORDER BY company_name',[ids[0]]),
    campaign_id:await rows('SELECT id,campaign_name AS name,discount_rate FROM campaigns WHERE advertiser_id=? AND hospital_id=? AND COALESCE(is_deleted,0)=0 ORDER BY id DESC',ids),
  };
}

router.get('/:kind/:id',handler(async(req,res)=>{
  const record=await patient(req);
  if (!record) return res.status(404).json({error:'환자를 찾을 수 없습니다.'});
  const surveys=await rows("SELECT id,title FROM surveys WHERE advertiser_id=? AND hospital_id=? AND is_deleted=0 AND status='active' AND collects_personal_info=1 ORDER BY id DESC",scope(req));
  const links=await rows(`SELECT DISTINCT ss.email ${linkedSubmissions('?','?','?')}`,
    [...scope(req),record.data.email,record.direct?record.data.source_email:null,record.direct?null:record.data.id]);
  res.json({ok:true,data:record.data,options:await choices(req),surveys,links});
}));

router.put('/:kind/:id',handler(async(req,res)=>{
  const record=await patient(req);
  if (!record) return res.status(404).json({error:'환자를 찾을 수 없습니다.'});
  const {data,direct}=record;
  const changes:Record<string,any>={};
  const invalid=(error:string)=>res.status(400).json({error});
  const hospitalVisit=!direct && ['doctor','manager'].includes((req.session as any).user?.role);
  for (const key of hospitalVisit ? [...editable,'channel','nickname'] : editable) {
    if (!(key in req.body)) continue;
    const value=String(req.body[key]??'').trim();
    if (value.length>(key==='customer_note'?5000:500)) return invalid('입력값이 너무 깁니다.');
    if (key==='name' && !value) return invalid('이름을 입력하세요.');
    if ((key==='email' || key==='referrer_email') && value && !emailPattern.test(value)) return invalid('이메일을 확인하세요.');
    if (key==='email' && direct && !value) return invalid('이메일을 입력하세요.');
    changes[key]=value||null;
  }
  const options=await choices(req);
  for (const [key,list] of Object.entries(options)) {
    if (!(key in req.body) || String(req.body[key])===String(data[key]??'')) continue;
    const id=String(req.body[key]||'');
    if (key==='campaign_id' && (direct || !id)) return invalid('직접 전환과 캠페인 유입은 변경할 수 없습니다.');
    if (id && !list.some(item=>String(item.id)===id)) return invalid('선택한 항목을 확인하세요.');
    changes[key]=id||null;
  }
  const datetime=(raw:any)=>/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d)?$/.test(raw) && Number.isFinite(Date.parse(raw)) ? raw.replace('T',' ') : null;
  if ('visited_at' in req.body) {
    changes.visited_at=datetime(req.body.visited_at);
    if (!changes.visited_at) return invalid('방문일을 확인하세요.');
  }
  if ('visit_type' in req.body) {
    if (req.body.visit_type==='treated') {
      const amount=Number(req.body.treatment_amount), rate=Number(req.body.treatment_discount_rate||0);
      const method=String(req.body.payment_method||'').trim();
      const date=datetime(req.body.treated_at);
      if (!date || !method || !(amount>0) || !Number.isFinite(amount) || !(rate>=0 && rate<=100))
        return invalid('시술일시, 금액, 할인율(0~100), 결제수단을 확인하세요.');
      Object.assign(changes,{visit_type:'treated',treated_at:date,treatment_amount:amount,
        treatment_discount_rate:rate,payment_amount:Math.round(amount*(100-rate)/100),payment_method:method.slice(0,100)});
    } else if (req.body.visit_type==='lead') {
      Object.assign(changes,{visit_type:'lead',treated_at:null,treatment_amount:null,
        treatment_discount_rate:null,payment_amount:null,payment_method:null});
    } else return invalid('시술여부를 확인하세요.');
  }
  const keys=Object.keys(changes);
  if (!keys.length) return invalid('변경할 항목이 없습니다.');
  try {
    await pool.execute(`UPDATE ${record.table} SET ${keys.map(k=>k+'=?').join(',')} WHERE ${record.where}`,
      [...Object.values(changes),...record.args]);
  } catch (e:any) {
    if (['SQLITE_CONSTRAINT','ER_DUP_ENTRY'].includes(e.code)) return res.status(409).json({error:'이미 등록된 이메일입니다.'});
    throw e;
  }
  res.json({ok:true});
}));

router.post('/visit/:id/request',handler(async(req,res)=>{
  const record=await patient(req,'visit');
  if (!record) return res.status(404).json({error:'환자를 찾을 수 없습니다.'});
  const email=String(record.data.email||'').trim();
  if (!emailPattern.test(email) || email!==req.body.email) return res.status(400).json({error:'저장된 환자 이메일을 확인하세요.'});
  if (!Number.isSafeInteger(Number(req.body.survey_id))) return res.status(400).json({error:'문진을 선택하세요.'});
  const [survey]=await rows("SELECT id FROM surveys WHERE advertiser_id=? AND hospital_id=? AND id=? AND status='active' AND is_deleted=0 AND collects_personal_info=1",[...scope(req),req.body.survey_id]);
  if (!survey) return res.status(404).json({error:'이메일 인증이 필요한 활성 문진을 선택하세요.'});
  const token=randomUUID();
  await pool.execute('DELETE FROM survey_invitations WHERE expires_at<=?',[Date.now()]);
  const base=(process.env.BASE_URL||'https://kmedicore.kr').replace(/\/$/,'');
  const url=`${base}/s/${encodeURIComponent(res.locals.hospitalSerial)}/${survey.id}?invitation=${token}`;
  await pool.execute('INSERT INTO survey_invitations(token,survey_id,visit_id,expires_at) VALUES (?,?,?,?)',
    [token,survey.id,record.data.id,Date.now()+7*86400000]);
  try {
    await sendRawEmail({to:email,advertiserId:scope(req)[0],subject:'병원 문진 작성 요청 / Patient questionnaire',
      html:`<p>7일 이내에 이 이메일 주소로 인증 후 문진을 작성해 주세요.</p>
        <p>Please verify this email address and complete the questionnaire within 7 days.</p>
        <a href="${url}">문진 작성 / Open questionnaire</a>`});
  } catch {
    await pool.execute('DELETE FROM survey_invitations WHERE token=?',[token]);
    return res.status(502).json({error:'문진 요청 메일을 발송하지 못했습니다.'});
  }
  res.json({ok:true});
}));

export default router;
