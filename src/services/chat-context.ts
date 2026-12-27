import pool, { inTransaction, TransactionDB } from '../config/database';
import { approvedHospitalSerial } from '../middleware/hospital';
import { getHolidayMap } from '../utils/holidays';

type Actor={type:'manager'|'doctor'|'advertiser',id?:number,hospitalId:number};
export class PlanError extends Error {}
function check(value:any,message:string){ if (!value) throw new PlanError(message); }
const scope=(adv:number,actor:Actor,cid:number)=>[adv,actor.hospitalId,cid];
const where='advertiser_id=? AND hospital_id=? AND conversation_id=?';
const clean=(s:string)=>String(s||'').replace(/[\w.+-]+@[\w.-]+/g,'[email]').replace(/\+?\d[\d -]{8,}\d/g,n=>/^\d{4}-\d\d-\d\d(?: \d\d)?$/.test(n)?n:'[number]').slice(0,550);

async function snapshot(adv:number,actor:Actor,cid:number,db:TransactionDB=pool,lock=false) {
  const ids=scope(adv,actor,cid);
  const [chat]=await db.execute<any[]>(`SELECT cc.customer_lang,p.assigned_doctor_id,d.name AS doctor,
    v.id AS visit_id FROM chat_conversations cc
    LEFT JOIN consult_posts p ON p.id=cc.post_id AND p.hospital_id=cc.hospital_id AND p.advertiser_id=cc.advertiser_id
    LEFT JOIN doctors d ON d.id=p.assigned_doctor_id AND d.hospital_id=cc.hospital_id AND d.advertiser_id=cc.advertiser_id
    LEFT JOIN (customer_visits v INNER JOIN campaigns c ON c.id=v.campaign_id)
      ON c.hospital_id=cc.hospital_id AND c.advertiser_id=cc.advertiser_id
      AND LOWER(TRIM(v.email))=LOWER(TRIM(cc.customer_email)) AND NULLIF(TRIM(cc.customer_email),'') IS NOT NULL
      AND (p.visit_id IS NULL OR p.visit_id=v.id)
    WHERE cc.advertiser_id=? AND cc.hospital_id=? AND cc.id=?
      AND (cc.post_id IS NULL OR (p.is_deleted=0 AND p.conversation_id=cc.id))
      AND (? IS NULL OR p.assigned_doctor_id=?) LIMIT 2 ${lock?'FOR UPDATE':''}`,
    [...ids,actor.type==='doctor'?actor.id:null,actor.type==='doctor'?actor.id:null]);
  check(chat.length,'상담 연결 또는 담당 의사를 확인해 주세요.');
  const visit=chat.length===1?chat[0].visit_id:null;
  const [appointments]=visit ? await db.execute<any[]>(`SELECT a.id AS appointment_id,a.status,a.doctor_id,d.name AS doctor_name,
    DATE_FORMAT(a.notified_at,'%Y-%m-%d %H:%i:%s') AS email_notice_at,
    DATE_FORMAT(a.start_at,'%Y-%m-%d %H:%i:%s') AS start_at,DATE_FORMAT(a.end_at,'%Y-%m-%d %H:%i:%s') AS end_at
    FROM appointments a JOIN doctors d ON d.id=a.doctor_id AND d.advertiser_id=a.advertiser_id
    WHERE a.advertiser_id=? AND d.hospital_id=? AND a.visit_id=? AND a.is_deleted=0 AND a.status<>'absent'
      AND a.start_at>NOW() AND (? IS NULL OR a.doctor_id=?) ORDER BY a.start_at LIMIT 30 ${lock?'FOR UPDATE':''}`,
    [adv,actor.hospitalId,visit,actor.type==='doctor'?actor.id:null,actor.type==='doctor'?actor.id:null]) : [[]];
  return {visit,doctor:chat[0].doctor,assigned:chat[0].assigned_doctor_id,lang:chat[0].customer_lang,appointments};
}

export async function chatContext(adv:number,actor:Actor,cid:number,question:number) {
  const current=await snapshot(adv,actor,cid);
  const [messages]=await pool.execute<any[]>(`SELECT sender_type,staff_only,original_text,created_at FROM chat_messages
    WHERE advertiser_id=? AND conversation_id=? AND id<? AND original_text IS NOT NULL
    AND original_text<>'조회중입니다. 잠시만 기다려주세요' ORDER BY id DESC LIMIT 150`,[adv,cid,question]);
  const line=(m:any)=>({at:m.created_at,from:m.sender_type,internal:!!m.staff_only,text:clean(m.original_text)});
  const recent=messages.slice(0,30).reverse().map(line);
  // Extract short scheduling exchanges, keeping an adjacent reply with its offer.
  const older=messages.slice(30);
  const relevant=(m:any)=>m && /예약|변경|동의|취소|수술|진료|\d+시|[0-9]:|\d\s*(?:am|pm)\b|appointment|schedule|book/i.test(m.original_text);
  const earlier=older.filter((m,i)=>relevant(m)||(m.sender_type==='customer'&&relevant(older[i+1])))
    .slice(0,10).reverse().map(m=>({...line(m),text:clean(m.original_text).slice(0,130)}));
  const [actions]=await pool.execute<any[]>(`SELECT plan,state,result_id,message_id FROM chat_schedule_actions
    WHERE ${where} ORDER BY question_id DESC LIMIT 5`,scope(adv,actor,cid));
  const history=actions.map(row=>{
    const p=JSON.parse(row.plan);
    return {state:row.state,original:p.old.appointment_id,proposed:p.start,result:row.result_id,chatSent:!!row.message_id};
  });
  return {linked:!!current.visit,assignedDoctor:current.doctor,language:current.lang,appointments:current.appointments,history,earlier,recent};
}

const labels:Record<string,string>={
  ko:'예약 일정을 안내드립니다.',en:'Your appointment is scheduled for',ja:'ご予約日時のお知らせです。',
  zh:'您的预约时间为',th:'วันและเวลานัดหมายของคุณคือ',vi:'Lịch hẹn của bạn là',ar:'موعدك هو',
  ru:'Ваша запись назначена на',fr:'Votre rendez-vous est prévu le',es:'Su cita está programada para el',
  id:'Jadwal janji temu Anda',de:'Ihr Termin ist am',mn:'Таны цаг',pt:'Seu horário está marcado para',
  it:'Il suo appuntamento è fissato per',tr:'Randevu tarihiniz',ms:'Janji temu anda',nl:'Uw afspraak is op',pl:'Termin wizyty'
};
const fmt=(start:string,end:string)=>start.slice(0,16)+'~'+end.slice(11,16)+' (KST)';
const time=(value:string)=>Date.parse(value.replace(' ','T')+'+09:00');
const noMatch='이 상담에 연결된 환자와 현재 예약을 확인해 주세요.';

async function validate(adv:number,actor:Actor,p:any,db:TransactionDB) {
  const [docs]=await db.execute<any[]>(`SELECT id FROM doctors WHERE id=? AND advertiser_id=? AND hospital_id=?
    AND name=? AND is_deleted=0 AND status='active' FOR UPDATE`,[p.old.doctor_id,adv,actor.hospitalId,p.old.doctor_name]);
  check(docs.length,'의사 정보를 다시 확인해 주세요.');
  if (!p.change) return;
  const date=p.start.slice(0,10);
  check(time(p.start)>Date.now() && p.end.slice(0,10)===date,'같은 날의 미래 시간대를 선택해 주세요.');
  const holidays=await getHolidayMap(adv,date,date,actor.hospitalId,db);
  check(holidays[date]?.effective_type!=='closed','해당 날짜는 병원 휴무일입니다.');
  const [overlap]=await db.execute<any[]>(`SELECT id FROM appointments WHERE doctor_id=? AND id<>? AND is_deleted=0
    AND start_at<? AND end_at>? FOR UPDATE`,[p.old.doctor_id,p.old.appointment_id,p.end,p.start]);
  check(!overlap.length,'해당 시간에는 다른 일정이 있습니다. 다른 시간을 선택해 주세요.');
}
export async function preparePlan(adv:number,actor:Actor,cid:number,question:number,input:any,change:boolean) {
  check(actor.type!=='advertiser','병원 직원만 예약을 처리할 수 있습니다.');
  const cur=await snapshot(adv,actor,cid);
  check(cur.visit&&cur.appointments.length,noMatch);
  const old=input.appointment_id?cur.appointments.find(a=>a.appointment_id===Number(input.appointment_id)):
    cur.appointments.length===1?cur.appointments[0]:null;
  check(old,'변경할 예약 번호를 확인해 주세요.');
  check(!input.doctor_name||input.doctor_name===old.doctor_name,'의사 변경은 일정관리에서 진행해 주세요.');
  const duration=(time(old.end_at)-time(old.start_at))/60000;
  check(!input.duration_min||Number(input.duration_min)===duration,'소요 시간 변경은 일정관리에서 진행해 주세요.');
  const start=change?input.date+' '+input.time+':00':old.start_at;
  check(/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d:00$/.test(start)&&Number.isFinite(time(start)),'변경할 날짜와 시간을 확인해 주세요.');
  const end=change?new Date(time(start)+(duration+540)*60000).toISOString().slice(0,19).replace('T',' '):old.end_at;
  check(!change||new Date(time(start)+540*60000).toISOString().slice(0,10)===input.date,'올바른 날짜를 선택해 주세요.');
  const lang=String(cur.lang||'').split('-')[0];
  check(Object.hasOwnProperty.call(labels,lang),'환자의 채팅 언어를 먼저 확인해 주세요.');
  const notice=labels[lang]+' '+fmt(start,end);
  const [exchange]=await pool.execute<any[]>(`SELECT sender_type,original_text FROM chat_messages
    WHERE advertiser_id=? AND conversation_id=? AND id<? AND staff_only=0 AND sender_type<>'system'
    ORDER BY id DESC LIMIT 2`,[adv,cid,question]);
  const evidence=exchange[0]?.sender_type==='customer' && exchange[1] && exchange[1].sender_type!=='customer'
    ? [clean(exchange[1].original_text).slice(0,120),clean(exchange[0].original_text).slice(0,120)] : [];
  const [sent]=await pool.execute<any[]>(`SELECT message_id FROM chat_schedule_actions WHERE ${where}
    AND state='sent' AND result_id=? ORDER BY question_id DESC LIMIT 1`,[...scope(adv,actor,cid),old.appointment_id]);
  const plan={old,start,end,evidence,chatSent:!!sent.length,change:change&&start!==old.start_at,notice,lang,visit:cur.visit,assigned:cur.assigned};
  await validate(adv,actor,plan,pool);
  await pool.execute(`INSERT INTO chat_schedule_actions(question_id,advertiser_id,hospital_id,conversation_id,state,plan)
    VALUES (?,?,?,?,'pending',?)`,[question,...scope(adv,actor,cid),JSON.stringify(plan)]);
  return plan;
}

export async function latestPlan(adv:number,actor:Actor,cid:number) {
  const [rows]=await pool.execute<any[]>(`SELECT question_id,plan,state FROM chat_schedule_actions WHERE ${where}
    ORDER BY question_id DESC LIMIT 1`,scope(adv,actor,cid));
  if (!rows.length||actor.type==='advertiser') return null;
  const {question_id,state,plan}=rows[0],p=JSON.parse(plan);
  return {id:question_id,state,emailAt:p.old.email_notice_at,chatSent:p.chatSent,evidence:p.evidence,change:p.change,notice:p.notice,doctor:p.old.doctor_name,
    type:p.old.status==='operating'?'수술':'진료',before:fmt(p.old.start_at,p.old.end_at),after:fmt(p.start,p.end)};
}

export async function decidePlan(adv:number,actor:Actor,cid:number,id:number,confirm:boolean) {
  check(['manager','doctor'].includes(actor.type)&&await approvedHospitalSerial(adv,actor.hospitalId,{role:actor.type,id:actor.id}),'병원 직원만 처리할 수 있습니다.');
  const args=[...scope(adv,actor,cid),id];
  const by=actor.type+'#'+actor.id;
  return inTransaction(async db=>{
    const [rows]=await db.execute<any[]>(`SELECT plan FROM chat_schedule_actions WHERE ${where} AND question_id=? AND state='pending' FOR UPDATE`,args);
    check(rows.length,'이미 처리했거나 유효하지 않은 요청입니다.');
    const p=JSON.parse(rows[0].plan);
    const current=await snapshot(adv,actor,cid,db,true);
    if (!confirm) {
      await db.execute(`UPDATE chat_schedule_actions SET state='cancelled',decided_by=? WHERE ${where} AND question_id=?`,[by,...args]);
      return {changed:false,message:null};
    }
    const [last]=await db.execute<any[]>(`SELECT id FROM chat_messages WHERE advertiser_id=? AND conversation_id=? AND (sender_type<>'system' OR staff_only=0)
      ORDER BY id DESC LIMIT 1 FOR UPDATE`,[adv,cid]);
    check(last[0]?.id===id,'새 대화가 있습니다. 최신 내용을 확인하고 다시 요청해 주세요.');
    const old=current.appointments.find(a=>a.appointment_id===p.old.appointment_id);
    check(current.visit===p.visit&&current.assigned===p.assigned&&current.lang?.split('-')[0]===p.lang&&old&&
      old.email_notice_at===p.old.email_notice_at&&old.start_at===p.old.start_at&&old.end_at===p.old.end_at&&old.doctor_id===p.old.doctor_id&&old.status===p.old.status,
      '예약 또는 상담 정보가 변경되었습니다. 다시 조회해 주세요.');
    await validate(adv,actor,p,db);
    let result=old.appointment_id;
    if (p.change) {
      const [del]=await db.execute(`UPDATE appointments SET is_deleted=1,deleted_by=?,deleted_at=NOW()
        WHERE id=? AND advertiser_id=? AND is_deleted=0`,[by,result,adv]);
      check(del.affectedRows===1,noMatch);
      const [ins]=await db.execute(`INSERT INTO appointments
        (advertiser_id,doctor_id,manager_id,customer_id,visit_id,status,title,start_at,end_at,note,created_by,doctor_alert)
        SELECT advertiser_id,doctor_id,manager_id,customer_id,visit_id,status,title,?,?,note,?,1
        FROM appointments WHERE id=? AND advertiser_id=?`,[p.start,p.end,'@시스템 변경 '+by,result,adv]);
      check(ins.affectedRows===1,noMatch);
      result=ins.insertId;
    }
    const original=labels.ko+' '+fmt(p.start,p.end);
    const translated=p.lang==='ko'?null:p.notice;
    const [msg]=await db.execute(`INSERT INTO chat_messages
      (advertiser_id,conversation_id,sender_type,sender_id,original_text,original_lang,translated_text,translated_lang,staff_only)
      VALUES (?,?,?, ?,?,'ko',?,?,0)`,[adv,cid,actor.type,actor.id,original,translated,translated?p.lang:null]);
    await db.execute('UPDATE chat_conversations SET last_message_at=NOW() WHERE id=? AND advertiser_id=? AND hospital_id=?',[cid,adv,actor.hospitalId]);
    await db.execute(`UPDATE chat_schedule_actions SET state='sent',result_id=?,message_id=?,decided_by=?
      WHERE ${where} AND question_id=?`,[result,msg.insertId,by,...args]);
    const [messages]=await db.execute<any[]>('SELECT * FROM chat_messages WHERE id=? AND conversation_id=?',[msg.insertId,cid]);
    return {changed:p.change,message:messages[0]};
  });
}
