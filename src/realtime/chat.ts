import { Server as SocketServer, Socket } from 'socket.io';
import { approvedHospitalSerial } from '../middleware/hospital';
import pool from '../config/database';
import { translate, systemChat } from '../services/llm.service';
import { appendChatTrainingLog } from '../services/chat-log.service';
import { latestPlan, decidePlan, PlanError } from '../services/chat-context';
import { countryToLang } from '../utils/lang';

// socket.data 타입
type SockCtx = {
  role: 'manager' | 'doctor' | 'advertiser' | 'customer';
  advertiserId: number;
  hospitalId: number;
  participantType: 'manager' | 'doctor' | 'customer';
  participantId: number | null;
  name: string;
  email?: string;
  conversationId?: number; // 고객 토큰에 묶인 대화
  lang: string;
};

async function authSocket(socket: Socket): Promise<SockCtx | null> {
  const token = socket.handshake.auth?.chatToken;
  if (token) {
    const [rows] = await pool.execute<any[]>(
      `SELECT ct.advertiser_id, ct.conversation_id, ct.customer_email, cc.customer_lang, cc.hospital_id
         FROM chat_tokens ct INNER JOIN chat_conversations cc ON cc.id = ct.conversation_id
        WHERE cc.advertiser_id=ct.advertiser_id AND cc.hospital_id IS NOT NULL AND ct.token=? AND ct.revoked=0 AND ct.expires_at > NOW()`, [String(token)]);
    if (!rows.length) return null;
    const r = rows[0];
    return {
      role: 'customer', hospitalId:r.hospital_id, advertiserId: r.advertiser_id, participantType: 'customer', participantId: null,
      name: r.customer_email, email: r.customer_email, conversationId: r.conversation_id, lang: r.customer_lang || 'en',
    };
  }
  const sess: any = (socket.request as any).session;
  const adv = sess?.advertiser; const user = sess?.user;
  if (!adv || !user) return null;
  const role = user.role || 'advertiser';
  if (!['manager', 'doctor', 'advertiser'].includes(role)) return null;
  return {
    role, hospitalId:Number(sess.selectedHospital?.id), advertiserId: adv.id, participantType: role === 'doctor' ? 'doctor' : 'manager',
    participantId: user.id, name: user.name || '담당자', lang: 'ko',
  };
}

// 스탭이 해당 대화에 접근 가능한지
// Post-linked chats follow the current assignment even before the first join.
export const doctorChatScope = `(
  EXISTS (SELECT 1 FROM consult_posts p0 WHERE p0.id=cc.post_id
    AND p0.hospital_id=cc.hospital_id AND p0.advertiser_id=cc.advertiser_id
    AND p0.is_deleted=0 AND p0.assigned_doctor_id=?)
  OR (cc.post_id IS NULL AND EXISTS (SELECT 1 FROM chat_participants cp
    WHERE cp.conversation_id=cc.id AND cp.advertiser_id=cc.advertiser_id
      AND cp.participant_type='doctor' AND cp.participant_id=?))
)`;

export function refreshDoctorAccess(io: SocketServer, cid: number, doctorId: number) {
  for (const socket of io?.sockets?.sockets.values() ?? []) {
    const ctx = socket.data as SockCtx;
    if (ctx.role !== 'doctor' || ctx.participantId === doctorId || !socket.rooms.has('conv:' + cid)) continue;
    socket.leave('conv:' + cid);
    socket.leave('conv-staff:' + cid);
    const members = presence.get(cid);
    const ids = members?.get(memberKey(ctx));
    ids?.delete(socket.id);
    if (!ids?.size) members?.delete(memberKey(ctx));
    socket.emit('chat:unassigned', { conversationId: cid });
  }
}

async function canAccess(ctx: SockCtx, conversationId: number): Promise<any | null> {
  if (!ctx.hospitalId || (ctx.role!=='customer' && !await approvedHospitalSerial(ctx.advertiserId,ctx.hospitalId,{role:ctx.role,id:ctx.participantId??undefined}))) return null;
  const [rows] = await pool.execute<any[]>(
    'SELECT * FROM chat_conversations WHERE id=? AND advertiser_id=? AND hospital_id=?', [conversationId, ctx.advertiserId,ctx.hospitalId]);
  if (!rows.length) return null;
  const conv = rows[0];
  if (ctx.role === 'customer') return ctx.conversationId === conversationId ? conv : null;
  if (ctx.role === 'doctor') {
    const [p] = await pool.execute<any[]>(
      `SELECT 1 FROM chat_conversations cc WHERE cc.id=? AND ${doctorChatScope}`,
      [conversationId, ctx.participantId, ctx.participantId]);
    return p.length ? conv : null;
  }
  return conv; // advertiser/manager
}

async function ensureCustomerLang(conv: any): Promise<string | null> {
  if (conv.customer_lang) return conv.customer_lang;
  const [rows] = await pool.execute<any[]>(
    `SELECT cv.nationality
       FROM customer_visits cv INNER JOIN campaigns c ON c.id = cv.campaign_id
      WHERE c.advertiser_id = ? AND c.hospital_id=? AND cv.email = ? AND cv.nationality IS NOT NULL AND cv.nationality <> ''
      ORDER BY cv.visited_at DESC LIMIT 1`,
    [conv.advertiser_id, conv.hospital_id, conv.customer_email]);
  const lang = rows.length ? countryToLang(rows[0].nationality) : null;
  if (lang && conv.customer_lang !== lang) {
    await pool.execute('UPDATE chat_conversations SET customer_lang=? WHERE id=?', [lang, conv.id]);
    conv.customer_lang = lang;
  }
  return conv.customer_lang || lang || null;
}

function rowToMsg(m: any) {
  // 카카오톡식 읽음: 상대가 읽었으면 unread=0, 아니면 1 (고객발신→스탭읽음 / 스탭발신→고객읽음)
  const otherRead = m.sender_type === 'customer' ? !!m.read_by_staff_at : !!m.read_by_customer_at;
  return {
    id: m.id, conversation_id: m.conversation_id, sender_type: m.sender_type, sender_id: m.sender_id,
    original_text: m.original_text, original_lang: m.original_lang,
    translated_text: m.translated_text, translated_lang: m.translated_lang,
    attachment: m.attachment_id ? { id: m.attachment_id, name: m.original_name, path: m.file_path, mime: m.mime_type } : null,
    staff_only: m.staff_only ? 1 : 0,
    unread: otherRead ? 0 : 1,
    created_at: m.created_at,
  };
}

function nowStamp(): string { return new Date().toISOString().slice(0, 19).replace('T', ' '); }

// ── 읽음 표시: 채팅방 접속 프레즌스(메모리) ─────────────────
const presence = new Map<number, Map<string, Set<string>>>(); // cid -> (memberKey -> socketIds)
function memberKey(ctx: SockCtx): string {
  return ctx.role === 'customer' ? `c:${ctx.email || ctx.conversationId}` : `s:${ctx.participantType}:${ctx.participantId}`;
}
function senderKeyOf(m: { sender_type: string; sender_id: any }, customerEmail: string): string {
  return m.sender_type === 'customer' ? `c:${customerEmail}` : `s:${m.sender_type}:${m.sender_id}`;
}
function addPresence(cid: number, key: string, socketId: string) {
  let mm = presence.get(cid); if (!mm) { mm = new Map(); presence.set(cid, mm); }
  let set = mm.get(key); if (!set) { set = new Set(); mm.set(key, set); }
  set.add(socketId);
}
function removeSocketPresence(socketId: string) {
  for (const [cid, mm] of presence) {
    for (const [key, set] of mm) { if (set.delete(socketId) && set.size === 0) mm.delete(key); }
    if (mm.size === 0) presence.delete(cid);
  }
}
function presentMembers(cid: number): string[] { const mm = presence.get(cid); return mm ? [...mm.keys()] : []; }

export function initChat(io: SocketServer) {
  io.on('connection', async (socket) => {
    const ctx = await authSocket(socket);
    if (!ctx) { socket.emit('chat:error', { message: '인증 실패' }); socket.disconnect(true); return; }
    socket.data = ctx;
    if (ctx.role !== 'customer') socket.join('adv:' + ctx.advertiserId); // 스탭 기관방
    if (ctx.role!=='customer' && ctx.hospitalId) {
      approvedHospitalSerial(ctx.advertiserId,ctx.hospitalId,{role:ctx.role,id:ctx.participantId??undefined})
        .then(serial=>{ if (serial && socket.connected) socket.join('consult:'+ctx.hospitalId); })
        .catch(()=>{});
    }
    if (ctx.role === 'customer' && ctx.conversationId) socket.join('conv:' + ctx.conversationId);

    function onChat(event: string, handler: (payload: any) => Promise<void>) {
      socket.on('chat:' + event, payload => {
        handler(payload).catch(error => {
          console.error('[chat]', event, error?.code || error?.name);
          socket.emit('chat:error', { message: '상담 처리 중 오류가 발생했습니다. 다시 시도해 주세요.' });
        });
      });
    }

    const actor=()=>({type:ctx.role as 'doctor'|'manager'|'advertiser',id:ctx.participantId,hospitalId:ctx.hospitalId});
    async function sendPlan(cid:number,broadcast=false) {
      if (ctx.role==='customer') return;
      const plan=await latestPlan(ctx.advertiserId,actor(),cid);
      const target=broadcast && ctx.role!=='advertiser'?io.to('conv-staff:'+cid):socket;
      target.emit('chat:plan',{conversationId:cid,plan});
    }
    onChat('plan-decision',async payload=>{
      const cid=Number(payload?.conversationId);
      if (!['doctor','manager'].includes(ctx.role)||!socket.rooms.has('conv-staff:'+cid)||
          typeof payload.confirm!=='boolean'||!await canAccess(ctx,cid)) return;
      try {
        const result=await decidePlan(ctx.advertiserId,actor(),cid,Number(payload.id),payload.confirm);
        if (result.message) {
          io.to('conv:'+cid).emit('chat:message',rowToMsg(result.message));
          io.to('consult:'+ctx.hospitalId).emit('chat:conversation-updated',{conversationId:cid});
          if (result.changed) io.to('consult:'+ctx.hospitalId).emit('schedule:changed');
        }
      } catch(error) {
        if (!(error instanceof PlanError)) console.error('[chat:plan-decision]',error?.code||error?.name);
        socket.emit('chat:error',{message:error instanceof PlanError?error.message:'처리 결과를 확인할 수 없습니다. 일정을 다시 확인해 주세요.'});
      }
      await sendPlan(cid,true);
    });

    onChat('join', async (payload: any) => {
      const cid = parseInt(payload?.conversationId);
      const conv = await canAccess(ctx, cid);
      if (!conv) { socket.emit('chat:error', { message: '대화 접근 권한이 없습니다.' }); return; }
      socket.join('conv:' + cid);
      addPresence(cid, memberKey(ctx), socket.id);  // 접속 인원 등록
      // 스탭 참가자 등록(없으면) + 스탭 전용 방 입장
      if (ctx.role !== 'customer') {
        socket.join('conv-staff:' + cid);
        await pool.execute(
          `INSERT IGNORE INTO chat_participants (conversation_id, advertiser_id, participant_type, participant_id, display_name, lang)
           VALUES (?,?,?,?,?, 'ko')`, [cid, ctx.advertiserId, ctx.participantType, ctx.participantId, ctx.name]);
      }
      // 고객은 staff_only 메시지(시스템 질문/미공유 답변) 제외
      const onlyShared = ctx.role === 'customer' ? 'AND m.staff_only=0' : '';
      const [rows] = await pool.execute<any[]>(
        `SELECT m.*, att.original_name, att.file_path, att.mime_type
           FROM chat_messages m LEFT JOIN chat_attachments att ON att.id=m.attachment_id
          WHERE m.conversation_id=? ${onlyShared} ORDER BY m.id DESC LIMIT 100`, [cid]);
      socket.emit('chat:history', { conversationId: cid, messages: rows.reverse().map(rowToMsg) });
      await sendPlan(cid);
    });

    onChat('message', async (payload: any) => {
      const cid = parseInt(payload?.conversationId);
      const text = String(payload?.text || '').trim();
      if (!text) return;
      const conv = await canAccess(ctx, cid);
      if (!conv) { socket.emit('chat:error', { message: '대화 접근 권한이 없습니다.' }); return; }
      const customerLang = await ensureCustomerLang(conv);

      const senderType = ctx.participantType;
      // 수신자 언어: 고객발신→스탭(ko), 스탭발신→고객(conversation.customer_lang|en)
      const targetLang = ctx.role === 'customer' ? 'ko' : (customerLang || 'en');
      const tr = await translate(text, targetLang, {
        advertiserId: ctx.advertiserId, conversationId: cid,
        actorType: ctx.role === 'customer' ? 'manager' : (ctx.participantType as any),
        actorId: ctx.participantId, customerEmail: conv.customer_email,
      });
      const origLang = tr.detectedLang || (ctx.role === 'customer' ? null : 'ko');
      // 고객 언어 캐시
      if (ctx.role === 'customer' && origLang && !conv.customer_lang) {
        await pool.execute('UPDATE chat_conversations SET customer_lang=? WHERE id=?', [origLang, cid]);
      }
      const [r]: any = await pool.execute(
        `INSERT INTO chat_messages
          (advertiser_id, conversation_id, sender_type, sender_id, original_text, original_lang, translated_text, translated_lang)
         VALUES (?,?,?,?,?,?,?,?)`,
        [ctx.advertiserId, cid, senderType, ctx.participantId, text, origLang, tr.translatedText, tr.translatedText ? targetLang : null]);
      await pool.execute('UPDATE chat_conversations SET last_message_at=NOW() WHERE id=?', [cid]);
      const msg = rowToMsg({
        id: r.insertId, conversation_id: cid, sender_type: senderType, sender_id: ctx.participantId,
        original_text: text, original_lang: origLang, translated_text: tr.translatedText,
        translated_lang: tr.translatedText ? targetLang : null, attachment_id: null,
        read_by_staff_at: null, read_by_customer_at: null,  // 방금 발신 → 상대 미독(unread=1)
        created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      });
      await appendChatTrainingLog({
        event: 'message_created',
        advertiserId: ctx.advertiserId,
        conversationId: cid,
        messageId: r.insertId,
        senderType,
        senderId: ctx.participantId,
        originalText: text,
        originalLang: origLang,
        translatedText: tr.translatedText,
        translatedLang: tr.translatedText ? targetLang : null,
        customerEmail: conv.customer_email,
        customerLang: customerLang || null,
      });
      io.to('conv:' + cid).emit('chat:message', msg);
      io.to('consult:' + ctx.hospitalId).emit('chat:conversation-updated', { conversationId: cid });
    });

    // @시스템: 스탭 전용 LLM 질의 — 고객에게 보이지 않음(staff_only=1)
    onChat('system', async (payload: any) => {
      if (ctx.role === 'customer') return; // 스탭 전용
      const cid = parseInt(payload?.conversationId);
      const text = String(payload?.text || '').trim();
      if (!text) return;
      const conv = await canAccess(ctx, cid);
      if (!conv) { socket.emit('chat:error', { message: '대화 접근 권한이 없습니다.' }); return; }

      // 질문 저장(스탭 전용) → 스탭 방에만 표시
      const [q]: any = await pool.execute(
        `INSERT INTO chat_messages (advertiser_id, conversation_id, sender_type, sender_id, original_text, original_lang, staff_only)
         VALUES (?,?,?,?,?, 'ko', 1)`, [ctx.advertiserId, cid, ctx.participantType, ctx.participantId, text]);
      io.to('conv-staff:' + cid).emit('chat:system-msg', rowToMsg({
        id: q.insertId, conversation_id: cid, sender_type: ctx.participantType, sender_id: ctx.participantId,
        original_text: text, original_lang: 'ko', staff_only: 1, created_at: nowStamp(),
      }));
      await appendChatTrainingLog({
        event: 'message_created',
        advertiserId: ctx.advertiserId,
        conversationId: cid,
        messageId: q.insertId,
        senderType: ctx.participantType,
        senderId: ctx.participantId,
        originalText: text,
        originalLang: 'ko',
        customerEmail: conv.customer_email,
        customerLang: conv.customer_lang || null,
        staffOnly: true,
      });

      // Internal prompts and drafts stay in the staff room.
      // LLM 호출
      let answer: string;
      try {
        const today = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul'}).format(new Date());
        const out = await systemChat(ctx.advertiserId,actor(),cid,[{role:'user',content:text}],today,
          ()=>io.to('consult:'+ctx.hospitalId).emit('schedule:changed'),q.insertId);
        answer = out.answer;
      } catch (e) {
        answer = e instanceof PlanError ? e.message : '시스템 처리에 실패했습니다. 다시 시도해 주세요.';
      }
      const [aRow]: any = await pool.execute(
        `INSERT INTO chat_messages (advertiser_id, conversation_id, sender_type, sender_id, original_text, original_lang, staff_only)
         VALUES (?,?, 'system', NULL, ?, 'ko', 1)`, [ctx.advertiserId, cid, answer]);
      io.to('conv-staff:' + cid).emit('chat:system-msg', rowToMsg({
        id: aRow.insertId, conversation_id: cid, sender_type: 'system', sender_id: null,
        original_text: answer, original_lang: 'ko', staff_only: 1, created_at: nowStamp(),
      }));
      await sendPlan(cid,true);
      await appendChatTrainingLog({
        event: 'message_created',
        advertiserId: ctx.advertiserId,
        conversationId: cid,
        messageId: aRow.insertId,
        senderType: 'system',
        senderId: null,
        originalText: answer,
        originalLang: 'ko',
        customerEmail: conv.customer_email,
        customerLang: conv.customer_lang || null,
        staffOnly: true,
      });
    });

    // 시스템 답변을 고객에게 공유 → 고객 언어로 번역 후 일반 메시지로 브로드캐스트
    onChat('share-system', async (payload: any) => {
      if (ctx.role === 'customer') return;
      const cid = parseInt(payload?.conversationId);
      const mid = parseInt(payload?.messageId);
      const conv = await canAccess(ctx, cid);
      if (!conv) { socket.emit('chat:error', { message: '대화 접근 권한이 없습니다.' }); return; }
      const [mr] = await pool.execute<any[]>(
        `SELECT * FROM chat_messages WHERE id=? AND conversation_id=? AND advertiser_id=? AND sender_type='system' AND staff_only=1`,
        [mid, cid, ctx.advertiserId]);
      if (!mr.length) { socket.emit('chat:error', { message: '공유할 수 없는 메시지입니다.' }); return; }
      const row = mr[0];
      const customerLang = await ensureCustomerLang(conv);
      const targetLang = customerLang || 'en';
      const tr = await translate(row.original_text, targetLang, {
        advertiserId: ctx.advertiserId, conversationId: cid,
        actorType: ctx.participantType as any, actorId: ctx.participantId, customerEmail: conv.customer_email,
      });
      await pool.execute(
        'UPDATE chat_messages SET staff_only=0, translated_text=?, translated_lang=?, read_by_customer_at=NULL WHERE id=?',
        [tr.translatedText, tr.translatedText ? targetLang : null, mid]);
      await pool.execute('UPDATE chat_conversations SET last_message_at=NOW() WHERE id=?', [cid]);
      io.to('conv:' + cid).emit('chat:message', rowToMsg({
        id: mid, conversation_id: cid, sender_type: 'system', sender_id: null,
        original_text: row.original_text, original_lang: row.original_lang,
        translated_text: tr.translatedText, translated_lang: tr.translatedText ? targetLang : null,
        staff_only: 0, read_by_customer_at: null, created_at: nowStamp(),
      }));
      await appendChatTrainingLog({
        event: 'system_shared',
        advertiserId: ctx.advertiserId,
        conversationId: cid,
        messageId: mid,
        senderType: 'system',
        senderId: null,
        originalText: row.original_text,
        originalLang: row.original_lang,
        translatedText: tr.translatedText,
        translatedLang: tr.translatedText ? targetLang : null,
        customerEmail: conv.customer_email,
        customerLang: customerLang || null,
      });
      io.to('consult:' + ctx.hospitalId).emit('chat:conversation-updated', { conversationId: cid });
    });

    onChat('typing', async (payload: any) => {
      const cid = parseInt(payload?.conversationId);
      if (!socket.rooms.has('conv:'+cid)) return;
      socket.to('conv:' + cid).emit('chat:typing', { conversationId: cid, who: ctx.participantType });
    });

    onChat('read', async (payload: any) => {
      const cid = parseInt(payload?.conversationId);
      const conv = await canAccess(ctx, cid);
      if (!conv) return;
      // 내가 읽음 → 상대 발신 메시지만 읽음 처리 (고객=스탭 메시지 읽음 / 스탭=고객 메시지 읽음)
      const col = ctx.role === 'customer' ? 'read_by_customer_at' : 'read_by_staff_at';
      const senderCond = ctx.role === 'customer' ? "sender_type<>'customer'" : "sender_type='customer'";
      await pool.execute(`UPDATE chat_messages SET ${col}=NOW() WHERE conversation_id=? AND ${col} IS NULL AND ${senderCond}`, [cid]);
      // 상대에게 "읽음" 알림 → 상대 화면의 unread 배지 제거
      io.to('conv:' + cid).emit('chat:read', { conversationId: cid, by: ctx.role });
    });

    socket.on('disconnect', () => { removeSocketPresence(socket.id); });
  });
}

// 업로드 라우트에서 첨부 메시지 브로드캐스트용
export function broadcastAttachment(io: SocketServer, hospitalId: number, conversationId: number, msg: any) {
  io.to('conv:' + conversationId).emit('chat:message', msg);
  io.to('consult:' + hospitalId).emit('chat:conversation-updated', { conversationId });
}
