import { hospitalId as selectedId, requireHospital } from '../middleware/hospital';
import { gridConditions } from '../utils/grid-conditions';
import { Router, Request, Response } from 'express';
import pool from '../config/database';
import { requireAdvertiser } from '../middleware/auth';
import { getActor } from '../utils/actor';
import { translateNotice } from '../services/llm.service';

const router = Router();
const NOTICE_LANGUAGES = ['ko', 'th', 'vi', 'ar', 'en', 'zh', 'ja'];

function normalizeLanguages(raw: any): string[] {
  const values = (Array.isArray(raw) ? raw : (raw ? [raw] : []))
    .flatMap((value: any) => String(value).split(','))
    .map((value: string) => value.trim().toLowerCase().split('-')[0])
    .filter((value: string, index: number, all: string[]) => NOTICE_LANGUAGES.includes(value) && all.indexOf(value) === index);
  return Array.from(new Set(['ko', ...values]));
}

function parseTranslations(raw: any): Record<string, { title: string; content: string }> {
  if (!raw) return {};
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return {}; }
}

function localizedNotice(row: any, requested: any) {
  const allowed = normalizeLanguages(row.supported_languages);
  const translations = parseTranslations(row.translations);
  const available = (lang: string) => lang === 'ko' || (allowed.includes(lang) && !!translations[lang]?.title);
  const requestedLanguages = String(requested || '').split(',').map(value => value.trim().toLowerCase().split('-')[0]).filter(Boolean);
  const lang = requestedLanguages.find(available) || (available('en') ? 'en' : 'ko');
  const selected = lang === 'ko' ? row : translations[lang];
  return {
    ...row,
    original_title: row.title,
    original_content: row.content || '',
    title: selected.title || row.title,
    content: selected.content ?? row.content ?? '',
    selected_language: lang,
    supported_languages: allowed,
    translations,
  };
}

// 목록
router.get('/', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const { keyword, page = 1, size = 10 } = req.query;
  let where = 'WHERE advertiser_id = ? AND hospital_id=? AND is_deleted = 0 AND merged_into IS NULL';
  const params: any[] = [adv.id,selectedId(req)];
  if (keyword) { where += ' AND title LIKE ?'; params.push(`%${keyword}%`); }

  where += gridConditions(req, params, 'notices');
  const pageNum = Math.max(1, parseInt(String(page)));
  const sizeNum = Math.min(1000, Math.max(1, parseInt(String(size))));
  const offset  = (pageNum - 1) * sizeNum;

  const [countRows] = await pool.execute<any[]>(`SELECT COUNT(*) AS total FROM notices ${where}`, params);
  const total = countRows[0].total;
  const [data] = await pool.execute<any[]>(
    `SELECT id, title, is_pinned, view_count, created_by, created_at, updated_at
       FROM notices ${where}
       ORDER BY is_pinned DESC, created_at DESC
       LIMIT ? OFFSET ?`,
    [...params, sizeNum, offset]
  );
  for (const row of data) row.hospital_serial = res.locals.hospitalSerial;
  res.json({ ok: true, data, total });
});

// ── 공지 대시보드 통계 ──────────────────────────────────────
// 전체/금일/금주 공지 개수, 전체·평균 조회수
router.get('/stats', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const [rows] = await pool.execute<any[]>(
    `SELECT
       COUNT(*)                                                      AS total,
       COALESCE(SUM(DATE(created_at)=CURDATE()),0)                   AS today,
       COALESCE(SUM(YEARWEEK(created_at,1)=YEARWEEK(CURDATE(),1)),0) AS week,
       COALESCE(SUM(view_count),0)                                   AS total_views,
       COALESCE(ROUND(AVG(view_count),1),0)                          AS avg_views
     FROM notices WHERE advertiser_id=? AND hospital_id=? AND is_deleted=0 AND merged_into IS NULL`, [adv.id,selectedId(req)]);
  const r: any = rows[0] || {};
  res.json({
    ok: true,
    total: Number(r.total) || 0,
    today: Number(r.today) || 0,
    week: Number(r.week) || 0,
    total_views: Number(r.total_views) || 0,
    avg_views: Number(r.avg_views) || 0,
  });
});

const popupPositions = ['top-left','center','top-right'];
function calendarDate(value: unknown): string {
  if (value instanceof Date) return new Date(value.getTime() + 9 * 3600000).toISOString().slice(0,10);
  return String(value ?? '');
}
function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value;
}

router.get('/popups/:hospital', async (req, res, next) => {
  try {
    const day = calendarDate(new Date());
    const [data] = await pool.execute<any[]>(
      `SELECT n.id, n.popup_position AS position
         FROM notices n JOIN hospitals h ON h.id=n.popup_hospital_id AND h.id=n.hospital_id
         JOIN advertisers a ON a.id=n.advertiser_id
        WHERE h.hospital_id=? AND h.status='approved' AND a.status='approved'
          AND EXISTS (SELECT 1 FROM hospital_agency_requests r
                       WHERE r.hospital_id=h.id AND r.advertiser_id=a.id AND r.status='approved')
          AND n.is_deleted=0 AND n.merged_into IS NULL AND ? BETWEEN n.popup_from AND n.popup_to
        ORDER BY n.is_pinned DESC,n.created_at DESC,n.id DESC`, [req.params.hospital, day]);
    res.set('Cache-Control','no-store').json({ ok:true, day, data });
  } catch (error) { next(error); }
});

// 외부 공지 목록
router.get('/public-list/all', async (req: Request, res: Response) => {
  const [rows] = await pool.execute<any[]>(
    `SELECT n.*,h.serial_no FROM notices n
       JOIN hospitals h ON h.id=n.hospital_id
       JOIN hospital_agency_requests r ON r.hospital_id=h.id AND r.advertiser_id=n.advertiser_id
       JOIN advertisers a ON a.id=n.advertiser_id
       WHERE h.hospital_id=? AND h.status='approved' AND r.status='approved' AND a.status='approved'
         AND n.is_deleted=0 AND n.merged_into IS NULL
       ORDER BY n.is_pinned DESC,n.created_at DESC LIMIT 100`,
    [String(req.query.hospital || 'mods')],
  );
  res.json({ ok: true, data: rows.map(row => {
    const notice = localizedNotice(row, req.query.lang);
    return { id: notice.id, hospital_serial:row.serial_no, title: notice.title, selected_language: notice.selected_language, is_pinned: notice.is_pinned, created_at: notice.created_at };
  }) });
});

// 외부 공지 팝업 조회 (브라우저 언어 우선, 미지원 언어는 영어 폴백)
router.get(['/public/:serial/:id','/public/:id'], async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid_notice_id' });
  // The original MODS homepage requests its scheduled notices by ID only.
  const [rows] = await pool.execute<any[]>(
    `SELECT n.* FROM notices original
       JOIN notices n ON n.id=COALESCE(original.merged_into,original.id)
          AND original.hospital_id=n.hospital_id AND original.advertiser_id=n.advertiser_id
       JOIN hospitals h ON h.id=n.hospital_id
       JOIN hospital_agency_requests r ON r.hospital_id=h.id AND r.advertiser_id=n.advertiser_id
       JOIN advertisers a ON a.id=n.advertiser_id
       WHERE original.id=? AND original.is_deleted=0 AND n.is_deleted=0 AND n.merged_into IS NULL
         AND h.status='approved' AND r.status='approved' AND a.status='approved'
         AND ${req.params.serial ? 'h.serial_no=?' : 'h.hospital_id=?'}`,
    [id,req.params.serial || 'mods'],
  );
  if (!rows.length) return res.status(404).json({ error: 'notice_not_found' });
  await pool.execute('UPDATE notices SET view_count=view_count+1 WHERE id=?', [rows[0].id]);
  const notice = localizedNotice(rows[0], req.query.lang);
  res.json({
    ok: true,
    notice: {
      id: notice.id,
      title: notice.title,
      content: notice.content,
      selected_language: notice.selected_language,
      supported_languages: notice.supported_languages,
      created_at: notice.created_at,
      updated_at: notice.updated_at,
    },
  });
});

// The live preview and the save request can overlap. Share only exact matches
// within one signed-in session, including requests that are still in flight.
type NoticeTranslation = Awaited<ReturnType<typeof translateNotice>>;
const noticePreviews = new Map<string, { task: Promise<NoticeTranslation>; expiry: NodeJS.Timeout }>();
function forgetPreview(key: string) {
  const entry = noticePreviews.get(key);
  if (entry) clearTimeout(entry.expiry);
  noticePreviews.delete(key);
}
function translateVersion(req: Request, id: number | null, title: string, content: string, lang: string) {
  const { advertiser, user } = req.session as any;
  const key = JSON.stringify([req.sessionID, advertiser.id, selectedId(req), user?.id, id, title, content, lang]);
  const pending = noticePreviews.get(key);
  if (pending) return pending.task;
  const task = translateNotice(title || '공지사항', content, lang, {
    advertiserId: advertiser.id, actorType: user?.role || 'advertiser', actorId: user?.id || advertiser.id,
  });
  if (noticePreviews.size >= 200) forgetPreview(noticePreviews.keys().next().value);
  const discard = () => {
    if (noticePreviews.get(key)?.task === task) forgetPreview(key);
  };
  const expiry = setTimeout(discard, 15 * 60_000);
  expiry.unref();
  noticePreviews.set(key, { task, expiry });
  task.then(value => { if (!value) discard(); }, discard);
  return task;
}

router.post('/translate', requireAdvertiser, requireHospital, async (req, res, next) => {
  try {
    const id = req.body.id ? Number(req.body.id) : null;
    const title = String(req.body.title || '').trim().slice(0,300);
    const content = String(req.body.content || '');
    const lang = String(req.body.lang || '');
    if (!NOTICE_LANGUAGES.includes(lang) || lang === 'ko' || !/[가-힣]/.test(title + content.replace(/<[^>]*>/g,' '))) {
      return res.status(400).json({ error:'한국어 원문과 번역 언어를 확인하세요.' });
    }
    if (id !== null) {
      if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(400);
      const [rows] = await pool.execute<any[]>(
        'SELECT title,content,translations FROM notices WHERE id=? AND advertiser_id=? AND hospital_id=? AND is_deleted=0 AND merged_into IS NULL',
        [id, (req.session as any).advertiser.id,selectedId(req)]);
      const saved = rows[0];
      if (!saved) return res.status(404).json({ error:'공지를 찾을 수 없습니다.' });
      if (saved.title === title && (saved.content || '') === content) {
        const version = parseTranslations(saved.translations)?.[lang];
        if (version?.title && typeof version.content === 'string') {
          return res.json({ ok:true, title:version.title, content:version.content });
        }
      }
    }
    const version = await translateVersion(req, id, title, content, lang);
    if (!version) return res.status(502).json({ error:'번역하지 못했습니다. 다시 시도해 주세요.' });
    res.json({ ok:true, title:title ? version.title : '', content:version.content });
  } catch (error) { next(error); }
});

// Preview the saved versions without counting a public view or substituting another language.
router.get('/:id/preview', requireAdvertiser, requireHospital, async (req, res, next) => {
  try {
    const [rows] = await pool.execute<any[]>(
      `SELECT title,content,supported_languages,translations,created_at FROM notices
       WHERE id=? AND advertiser_id=? AND hospital_id=? AND is_deleted=0 AND merged_into IS NULL`,
      [req.params.id, (req.session as any).advertiser.id,selectedId(req)]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: '공지를 찾을 수 없습니다.' });
    const translations = parseTranslations(row.translations);
    const versions = [{ lang:'ko', title:row.title, content:row.content || '' }];
    for (const lang of normalizeLanguages(row.supported_languages)) {
      const value = translations?.[lang];
      if (lang !== 'ko' && value?.title && typeof value.content === 'string') {
        versions.push({ lang, title:value.title, content:value.content });
      }
    }
    res.set('Cache-Control','private, no-store').json({ ok:true, created_at:row.created_at, versions });
  } catch (err) { next(err); }
});

router.get('/:id', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const id  = parseInt(req.params.id);
  const [rows] = await pool.execute<any[]>(
    `SELECT id,title,content,supported_languages,is_pinned,view_count,created_by,created_at,updated_at,
            popup_hospital_id,popup_position,popup_from,popup_to FROM notices WHERE id = ? AND advertiser_id = ? AND hospital_id=? AND is_deleted = 0 AND merged_into IS NULL`,
    [id, adv.id,selectedId(req)]
  );
  if (!rows.length) return res.status(404).json({ error: '공지를 찾을 수 없습니다.' });
  if (req.query.mode !== 'edit') {
    await pool.execute('UPDATE notices SET view_count = view_count + 1 WHERE id = ?', [id]);
    rows[0].view_count = Number(rows[0].view_count) + 1;
  }
  res.json({ ok: true, notice: { ...rows[0], popup_from:calendarDate(rows[0].popup_from), popup_to:calendarDate(rows[0].popup_to), supported_languages: normalizeLanguages(rows[0].supported_languages) } });
});

// Serialize matching submissions while translation is in progress.
const saving = new Set<string>();
async function saveNotice(req: Request, res: Response, next: import('express').NextFunction) {
  const adv = (req.session as any).advertiser;
  const id = req.params.id === undefined ? null : Number(req.params.id);
  const title = String(req.body.title || '').trim().slice(0, 300);
  const content = String(req.body.content || '');
  const pinned = req.body.is_pinned ? 1 : 0;
  if (!title) return res.status(400).json({ error: '제목은 필수입니다.' });
  if (id !== null && (!Number.isSafeInteger(id) || id <= 0)) return res.sendStatus(400);
  const key = JSON.stringify([adv.id, selectedId(req), id, title, content]);
  if (saving.has(key)) return res.status(409).json({ error: '같은 공지사항을 저장 중입니다.' });
  saving.add(key);
  try {
    const [rows] = await pool.execute<any[]>(
      `SELECT id,title,content,supported_languages,translations,popup_hospital_id,popup_position,popup_from,popup_to FROM notices WHERE advertiser_id=? AND hospital_id=? AND is_deleted=0 AND merged_into IS NULL
       AND (id=? OR (title=? AND COALESCE(content,'')=?))`, [adv.id, selectedId(req), id, title, content]);
    const existing = rows.find(row => row.id === id);
    if (id !== null && !existing) return res.status(404).json({ error:'공지를 찾을 수 없습니다.' });
    if (rows.some(row => row.id !== id && row.title === title && (row.content || '') === content)) {
      return res.status(409).json({ error:'동일한 제목과 내용의 공지가 이미 있습니다. 목록에서 수정해 주세요.' });
    }
    const from = calendarDate(req.body.popup_from ?? existing?.popup_from);
    const to = calendarDate(req.body.popup_to ?? existing?.popup_to);
    const position = req.body.popup_position ?? existing?.popup_position ?? 'center';
    if (!popupPositions.includes(position)) return res.status(400).json({error:'팝업 위치를 확인하세요.'});
    if ((from || to) && (!validDate(from) || !validDate(to) || from > to)) {
      return res.status(400).json({error:'공지 시작일과 종료일을 올바르게 입력하세요.'});
    }
    const hospitalId = (req.session as any).selectedHospital?.id;
    if (existing?.popup_hospital_id && existing.popup_hospital_id !== hospitalId) {
      return res.status(403).json({error:'팝업이 설정된 병원을 선택한 뒤 수정하세요.'});
    }
    if (req.body.popup_hospital_id != null && Number(req.body.popup_hospital_id) !== hospitalId) {
      return res.status(400).json({error:'팝업을 게시할 병원을 확인하고 공지를 다시 열어 주세요.'});
    }
    const scope = 'WHERE id=? AND advertiser_id=? AND hospital_id=? AND is_deleted=0 AND merged_into IS NULL';
    const languages = normalizeLanguages(req.body.supported_languages ?? existing?.supported_languages ?? ['ko','en']);
    const sameSource = existing && existing.title === title && (existing.content || '') === content;
    const cached = sameSource ? parseTranslations(existing.translations) : {};
    if (!sameSource && !/[가-힣]/.test(title + content.replace(/<[^>]*>/g, ' '))) {
      return res.status(400).json({ error:'공지 제목과 내용은 한국어로 작성하세요.' });
    }
    const translations = { ...cached, ko: { title, content } };
    await Promise.all(languages.filter(lang => lang !== 'ko' && !translations[lang]?.title).map(async lang => {
      const result = await translateVersion(req, id, title, content, lang);
      if (result) translations[lang] = result;
    }));
    const values = [title, content, languages.join(','), JSON.stringify(translations), pinned,
      from ? hospitalId : null, position, from || null, to || null];
    let savedId = id;
    if (existing) {
      const [result] = await pool.execute<any>(
        'UPDATE notices SET title=?,content=?,supported_languages=?,translations=?,is_pinned=?,popup_hospital_id=?,popup_position=?,popup_from=?,popup_to=?,updated_at=NOW() ' + scope +
        " AND title=? AND COALESCE(content,'')=?", [...values,id,adv.id,hospitalId,existing.title,existing.content || '']);
      if (!result.affectedRows) return res.status(409).json({ error:'공지가 변경되었습니다. 다시 열어 주세요.' });
    } else {
      const [result] = await pool.execute<any>(
        `INSERT INTO notices (advertiser_id,hospital_id,title,content,supported_languages,translations,is_pinned,popup_hospital_id,popup_position,popup_from,popup_to,created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [adv.id,hospitalId,...values,adv.contact_name || '']);
      savedId = result.insertId;
    }
    res.json({ ok:true, id:savedId, translationIncomplete: languages.some(lang => !translations[lang]?.title) });
  } catch (err) { next(err); }
  finally { saving.delete(key); }
}
router.post('/', requireAdvertiser, requireHospital, saveNotice);
router.put('/:id', requireAdvertiser, requireHospital, saveNotice);

// 삭제 (soft delete)
router.delete('/:id', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const actor = getActor(req);
  const [result]: any = await pool.execute(
    `UPDATE notices SET is_deleted=1, deleted_at=NOW(), deleted_by=?
       WHERE id=? AND advertiser_id=? AND hospital_id=? AND is_deleted=0 AND merged_into IS NULL`,
    [actor, req.params.id, adv.id,selectedId(req)]
  );
  if (!result.affectedRows) return res.status(404).json({ error: '공지를 찾을 수 없습니다.' });
  res.json({ ok: true });
});

export default router;
