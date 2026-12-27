import { hasPatientId } from '../utils/patient-conversion';
import { customerList } from './patients';
import { hospitalId, requireHospital } from '../middleware/hospital';
import { gridConditions } from '../utils/grid-conditions';
import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import ExcelJS from 'exceljs';
import pool, { getIsSqlite } from '../config/database';
import { requireAdvertiser } from '../middleware/auth';
import { uploadAdFiles } from '../middleware/upload';
import { sendEmail } from '../services/email.service';
import { calculateFee, adTypeLabel, backupCampaignFiles, buildQuotationVars } from '../services/campaign.service';
import { translate } from '../services/llm.service';
import { generateCampaignId } from '../utils/id-generator';

const router = Router();
const campaignMetrics = [
  ['customer_count','유입고객'], ['patient_count','전환환자'], ['conversion_rate','전환율(%)'],
  ['popup_views', '팝업 노출'], ['popup_clicks', '팝업 클릭'],
  ['popup_leads', '팝업 신청'], ['popup_patients', '팝업 환자 전환'],
];
function withConversionRate(row:any) {
  row.conversion_rate=row.customer_count ? Math.round(1000*row.patient_count/row.customer_count)/10 : 0;
  return row;
}
const metricSql = `
  (SELECT COUNT(*) FROM customer_visits cv WHERE cv.campaign_id=c.id) AS customer_count,
  (SELECT COUNT(*) FROM customer_visits cv WHERE cv.campaign_id=c.id AND ${hasPatientId('cv')}) AS patient_count,
  (SELECT COUNT(*) FROM campaign_popup_views p WHERE p.campaign_id=c.id) AS popup_views,
  (SELECT COUNT(*) FROM campaign_popup_views p WHERE p.campaign_id=c.id AND p.clicked=1) AS popup_clicks,
  (SELECT COUNT(p.visit_id) FROM campaign_popup_views p WHERE p.campaign_id=c.id) AS popup_leads,
  (SELECT COUNT(*) FROM campaign_popup_views p JOIN customer_visits v ON v.id=p.visit_id
    WHERE p.campaign_id=c.id AND v.campaign_id=c.id AND ${hasPatientId('v')}) AS popup_patients`;

// Both the feed and event endpoint enforce the same approval and date rules.
const popupScope = `FROM campaigns c
  JOIN hospitals h ON h.id=c.hospital_id
  JOIN hospital_agency_requests r ON r.hospital_id=h.id AND r.advertiser_id=c.advertiser_id
  JOIN advertisers a ON a.id=c.advertiser_id
  WHERE h.hospital_id=? AND h.status='approved' AND r.status='approved' AND a.status='approved'
    AND c.status IN ('입금확인','광고중') AND COALESCE(c.is_deleted,0)=0
    AND c.has_image=1 AND ? BETWEEN c.from_date AND c.to_date`;
const koreaDate = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0,10);
const popupToken = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

router.get('/popups/:hospital', async (req, res, next) => {
  try {
    const day = koreaDate();
    const [rows] = await pool.execute<any[]>(
      `SELECT c.id,c.campaign_name,c.collect_item_options,c.image_url
       ${popupScope} ORDER BY c.from_date DESC,c.id DESC`, [req.params.hospital, day]);
    const preferred = String(req.query.lang || '').toLowerCase().split(',').map(v => v.trim().split('-')[0]);
    const data = rows.flatMap(row => {
      const options = parseCollectOptions(row.collect_item_options);
      const languages = normalizeFormLanguages(options.__languages);
      const order = [...preferred, 'en', 'ko', ...languages].filter(l => languages.includes(l));
      const assets = options.__localizedAssets || {};
      const imageLanguage = order.find(l => assets[l]?.image_url);
      const image = imageLanguage ? assets[imageLanguage].image_url : row.image_url;
      if (!image) return [];
      const lang = order[0];
      const text = localizedCampaignText(row, options, lang);
      return [{ id: row.id, title: text.campaign_name, image, lang, token: uuidv4() }];
    });
    res.set('Cache-Control','no-store').json({ ok:true, day, data });
  } catch (error) { next(error); }
});

router.post('/popups/:hospital/:id', async (req, res, next) => {
  const { token, event } = req.body || {};
  if (typeof token !== 'string' || !popupToken.test(token) || !['view','click'].includes(event)) return res.sendStatus(400);
  try {
    // Repeated slides and out-of-order click/view requests count once per page.
    const upsert = getIsSqlite()
      ? 'ON CONFLICT(token) DO UPDATE SET clicked=MAX(clicked,excluded.clicked) WHERE campaign_id=excluded.campaign_id'
      : 'ON DUPLICATE KEY UPDATE clicked=IF(campaign_id=VALUES(campaign_id),GREATEST(clicked,VALUES(clicked)),clicked)';
    await pool.execute(`INSERT INTO campaign_popup_views (token,campaign_id,clicked)
      SELECT ?,c.id,? ${popupScope} AND c.id=? ${upsert}`,
      [token, event === 'click' ? 1 : 0, req.params.hospital, koreaDate(), req.params.id]);
    res.sendStatus(204);
  } catch (error) { next(error); }
});

const ALLOWED_COLLECT = ['channel','name','nickname','gender','birth_ym','birth_ymd','mobile','phone','email','address','job','company','postal_code','sns','user_id','nationality','referrer_name','referrer_email','payment_method','payment_amount','pronunciation_ko','hospital_patient_id'];
const ALLOWED_CHANNELS = ['facebook', 'x', 'line', 'instagram', 'tiktok'];
const ALLOWED_FORM_LANGUAGES = ['ko', 'th', 'vi', 'ar', 'en', 'zh', 'ja'];
const LOCALIZED_UPLOAD_FIELDS = [
  { name: 'image_file', maxCount: 1 },
  { name: 'html_file', maxCount: 1 },
  ...ALLOWED_FORM_LANGUAGES.flatMap((lang) => [
    { name: `lang_image_file_${lang}`, maxCount: 1 },
    { name: `lang_html_file_${lang}`, maxCount: 1 },
  ]),
];
const ALLOWED_NATIONALITIES = ['KR', 'CN', 'JP', 'US', 'VN', 'th', '한국', '중국', '일본', '미국', '베트남', '태국', '북미', '중동', '기타'];
const COLLECT_LABELS: Record<string, string> = {
  user_id: '환자 ID',
  hospital_patient_id: '병원ID(환자일련번호)',
  nationality: '국적',
  channel: '채널',
  name: '이름',
  pronunciation_ko: '이름(한국어 발음)',
  nickname: '닉네임',
  gender: '성별',
  birth_ym: '생년월',
  birth_ymd: '생년월일',
  referrer_name: '추천인 이름',
  referrer_email: '추천인 이메일',
  mobile: '모바일폰',
  phone: '전화',
  email: '이메일',
  address: '주소',
  job: '직업',
  company: '소속',
  postal_code: '우편번호',
  sns: 'SNS',
  payment_method: '결제수단',
  payment_amount: '결제금액',
};

function normalizeDiscountRate(raw: any): number {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('할인율은 숫자만 입력하세요.');
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error('할인율은 0~100 사이의 숫자여야 합니다.');
  return n;
}

function normalizeCollectItems(raw: any): string[] {
  return (Array.isArray(raw) ? raw : (raw ? [raw] : []))
    .flatMap((v: any) => String(v).split(','))
    .map((s: string) => s.trim())
    .filter((s: string, idx: number, arr: string[]) => ALLOWED_COLLECT.includes(s) && arr.indexOf(s) === idx);
}

function normalizeChannels(raw: any): string[] {
  return (Array.isArray(raw) ? raw : (raw ? [raw] : []))
    .flatMap((v: any) => String(v).split(','))
    .map((s: string) => s.trim().toLowerCase())
    .filter((s: string, idx: number, arr: string[]) => ALLOWED_CHANNELS.includes(s) && arr.indexOf(s) === idx);
}

function normalizeFormLanguages(raw: any): string[] {
  const values = (Array.isArray(raw) ? raw : (raw ? [raw] : []))
    .flatMap((v: any) => String(v).split(','))
    .map((s: string) => s.trim().toLowerCase().split('-')[0])
    .filter((s: string, idx: number, arr: string[]) => ALLOWED_FORM_LANGUAGES.includes(s) && arr.indexOf(s) === idx);
  return Array.from(new Set(['ko', ...values, 'en']));
}

function normalizeLocalizedText(body: any, languages: string[]): Record<string, { campaign_name: string; description: string }> {
  const result: Record<string, { campaign_name: string; description: string }> = {};
  for (const lang of languages) {
    const campaignName = String(body[`lang_campaign_name_${lang}`] || '').trim();
    const description = String(body[`lang_campaign_description_${lang}`] || '').trim();
    if (campaignName || description) result[lang] = { campaign_name: campaignName, description };
  }
  return result;
}

function localizedCampaignText(campaign: any, options: Record<string, any>, requested: any) {
  const localized = options.__localizedText || {};
  const requestedLanguages = String(requested || '').split(',').map(value => value.trim().toLowerCase().split('-')[0]).filter(Boolean);
  const lang = requestedLanguages.find(value => localized[value]) || 'en';
  const chosen = localized[lang] || localized.en || localized.ko || {};
  return {
    lang: localized[lang] ? lang : (localized.en ? 'en' : 'ko'),
    campaign_name: chosen.campaign_name || campaign.campaign_name,
    description: chosen.description || campaign.description || '',
  };
}

function normalizeCollectOptions(body: any, selected: string[]): Record<string, any> {
  const options: Record<string, any> = {
    __successMessage: String(body.collect_success_message || '').slice(0, 500),
    __languages: normalizeFormLanguages(body.supported_languages),
  };
  for (const key of selected) {
    const defaultValue = key === 'channel'
      ? normalizeChannels(body[`collect_default_${key}`]).join(',')
      : String(body[`collect_default_${key}`] || '').slice(0, 500);
    options[key] = {
      hidden: body[`collect_hidden_${key}`] === '1' || body[`collect_hidden_${key}`] === 'on',
      required: body[`collect_required_${key}`] === '1' || body[`collect_required_${key}`] === 'on',
      defaultValue,
      placeholder: String(body[`collect_placeholder_${key}`] || '').slice(0, 200),
    };
  }
  return options;
}

function parseCollectOptions(raw: any): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function hasChannelOption(options: Record<string, any>): boolean {
  return normalizeChannels(options.channel?.defaultValue).length > 0;
}

function localizedAssetsFromRequest(
  body: any,
  files: { [fieldname: string]: Express.Multer.File[] },
  campaignDir: string,
  advertiserId: any,
  campaignId: string,
  languages: string[],
  existing: Record<string, any> = {},
): Record<string, any> {
  const result: Record<string, any> = {};
  for (const lang of languages) {
    const previous = existing[lang] && typeof existing[lang] === 'object' ? existing[lang] : {};
    const imageFile = files?.[`lang_image_file_${lang}`]?.[0];
    const htmlFile = files?.[`lang_html_file_${lang}`]?.[0];
    let imageUrl = String(body[`lang_image_url_${lang}`] ?? previous.image_url ?? '').trim();
    let htmlUrl = String(body[`lang_html_url_${lang}`] ?? previous.html_url ?? '').trim();
    if (imageFile) {
      fs.renameSync(imageFile.path, path.join(campaignDir, imageFile.filename));
      imageUrl = `/uploads/active/${advertiserId}/${campaignId}/${imageFile.filename}`;
    }
    if (htmlFile) {
      fs.renameSync(htmlFile.path, path.join(campaignDir, htmlFile.filename));
      htmlUrl = `/uploads/active/${advertiserId}/${campaignId}/${htmlFile.filename}`;
    }
    result[lang] = {
      image_url: imageUrl,
      image_filename: imageFile?.originalname || previous.image_filename || '',
      html_url: htmlUrl,
      html_filename: htmlFile?.originalname || previous.html_filename || '',
      youtube_url: String(body[`lang_youtube_url_${lang}`] ?? previous.youtube_url ?? '').trim(),
    };
  }
  return result;
}

function digitsOnly(v: any): string {
  return String(v || '').replace(/\D/g, '');
}

function normalizeCollectValue(key: string, raw: any, opt: any = {}): { ok: boolean; value: string; message?: string } {
  if (key === 'gender') {
    const v = String(raw || '').trim().toUpperCase();
    if (v === 'M' || v === 'F') return { ok: true, value: v };
    if (v === '남') return { ok: true, value: 'M' };
    if (v === '여') return { ok: true, value: 'F' };
    return { ok: !v, value: '', message: '성별은 남 또는 여 중 선택하세요.' };
  }
  if (key === 'nationality') {
    const v = String(raw || '').trim();
    return { ok: !v || ALLOWED_NATIONALITIES.includes(v), value: v, message: '국적을 선택 목록 중에서 선택하세요.' };
  }
  if (key === 'birth_ymd') {
    const v = digitsOnly(raw).slice(0, 8);
    return { ok: !v || /^\d{8}$/.test(v), value: v, message: '생년월일은 yyyymmdd 형식의 숫자 8자리로 입력하세요.' };
  }
  if (key === 'birth_ym') {
    const v = digitsOnly(raw).slice(0, 6);
    return { ok: !v || /^\d{6}$/.test(v), value: v, message: '생년월은 yyyymm 형식의 숫자 6자리로 입력하세요.' };
  }
  if (key === 'mobile') {
    const v = digitsOnly(raw).slice(0, 11);
    return { ok: !v || /^\d{11}$/.test(v), value: v, message: '모바일은 숫자 11자리로 입력하세요.' };
  }
  if (key === 'phone') {
    const v = digitsOnly(raw).slice(0, 11);
    return { ok: !v || /^02\d{8}$/.test(v) || /^\d{11}$/.test(v), value: v, message: '전화는 숫자 10~11자리로 입력하세요. 02로 시작하는 서울 번호는 10자리도 가능합니다.' };
  }
  if (key === 'postal_code') {
    const v = digitsOnly(raw).slice(0, 10);
    return { ok: true, value: v };
  }
  if (key === 'email' || key === 'referrer_email') {
    const v = String(raw || '').trim();
    return { ok: !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), value: v, message: `${COLLECT_LABELS[key] || key} 양식을 확인하세요.` };
  }
  if (key === 'channel') {
    const allowedChannels = normalizeChannels(opt.defaultValue);
    const submitted = normalizeChannels(raw);
    const value = submitted.find((ch) => allowedChannels.includes(ch)) || '';
    return { ok: !String(raw || '').trim() || !!value, value, message: '채널을 선택 목록 중에서 선택하세요.' };
  }
  return { ok: true, value: String(raw || '') };
}

// 광고료 미리보기 (견적 계산)
router.post('/preview-fee', requireAdvertiser, (req: Request, res: Response) => {
  const { has_image, has_html, has_youtube, from_date, to_date } = req.body;
  if (!from_date || !to_date) return res.status(400).json({ error: '광고 기간을 입력하세요.' });
  if (new Date(to_date) < new Date(from_date)) {
    return res.status(400).json({ error: '종료일은 시작일보다 이후여야 합니다.' });
  }
  const adTypes = {
    hasImage:   !!has_image,
    hasHtml:    !!has_html,
    hasYoutube: !!has_youtube,
  };
  if (!adTypes.hasImage && !adTypes.hasHtml && !adTypes.hasYoutube) {
    return res.status(400).json({ error: '광고물 유형을 하나 이상 선택하세요.' });
  }
  const fee = calculateFee(adTypes, from_date, to_date);
  res.json({ ok: true, ...fee });
});

// 캠페인 목록 조회
router.get('/', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const { campaign_name, ad_type, from_date, to_date, status, page = 1, size = 10 } = req.query;

  let where = 'WHERE c.advertiser_id = ? AND c.hospital_id=?';
  const params: any[] = [adv.id,hospitalId(req)];

  if (campaign_name) { where += ' AND c.campaign_name LIKE ?'; params.push(`%${campaign_name}%`); }
  if (ad_type === 'image')   { where += ' AND c.has_image = 1'; }
  if (ad_type === 'html')    { where += ' AND c.has_html = 1'; }
  if (ad_type === 'youtube') { where += ' AND c.has_youtube = 1'; }
  if (from_date) { where += ' AND c.from_date >= ?'; params.push(from_date); }
  if (to_date)   { where += ' AND c.to_date <= ?';   params.push(to_date); }
  if (status)    { where += ' AND c.status = ?';     params.push(status); }
  where += gridConditions(req, params, 'campaigns');

  const pageNum  = Math.max(1, parseInt(String(page)));
  const pageSize = parseInt(String(size));
  const offset   = (pageNum - 1) * pageSize;

  const [countRows] = await pool.execute<any[]>(
    `SELECT COUNT(*) AS total FROM campaigns c ${where}`, params
  );
  const total = countRows[0].total;

  const [rows] = await pool.execute<any[]>(
    `SELECT c.*, ${metricSql}
       FROM campaigns c ${where}
     ORDER BY c.created_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  res.json({ ok: true, data: rows.map(withConversionRate), total, page: pageNum, size: pageSize });
});

// Send only status metadata. The socket event carries no campaign content.
router.get('/statuses', requireAdvertiser, async (req, res, next) => {
  try {
    const advertiserId = (req.session as any).advertiser.id;
    const [data] = await pool.execute<any[]>(
      `SELECT id, campaign_name, status, edit_version,
              CASE WHEN pending_edit IS NOT NULL THEN 'pending' ELSE edit_decision END AS review
         FROM campaigns WHERE advertiser_id=? AND COALESCE(is_deleted,0)=0 ORDER BY id`,
      [advertiserId]
    );
    res.set('Cache-Control','private, no-cache').json({ ok: true, advertiserId, data });
  } catch (err) { next(err); }
});

router.post('/translate', requireAdvertiser, async (req: Request, res: Response) => {
  const advertiser = (req.session as any).advertiser;
  const user = (req.session as any).user || {};
  const campaignName = String(req.body.campaign_name || '').trim();
  const description = String(req.body.description || '').trim();
  const languages = normalizeFormLanguages(req.body.languages);
  if (!campaignName || !description) return res.status(400).json({ error: '한국어 캠페인명과 캠페인 설명을 입력하세요.' });
  if (!/[가-힣]/.test(`${campaignName} ${description}`)) return res.status(400).json({ error: '캠페인명과 설명은 한국어로 작성하세요.' });

  const translations: Record<string, any> = {
    ko: { campaign_name: campaignName, description },
  };
  for (const lang of languages.filter(lang => lang !== 'ko')) {
    const ctx = { advertiserId: advertiser.id, actorType: user.role || 'advertiser', actorId: user.id || advertiser.id } as any;
    const [nameResult, descriptionResult] = await Promise.all([
      translate(campaignName, lang, ctx),
      translate(description, lang, ctx),
    ]);
    translations[lang] = {
      campaign_name: nameResult.translatedText || '',
      description: descriptionResult.translatedText || '',
    };
  }
  const failed = languages.find(lang => lang !== 'ko' && (!translations[lang]?.campaign_name || !translations[lang]?.description));
  if (failed) return res.status(502).json({ error: `${failed} 번역을 생성하지 못했습니다. ANTHROPIC_API_KEY와 모델 설정을 확인하세요.` });
  res.json({ ok: true, data: translations });
});

// 캠페인 상세 (캠페인 ID 패턴: yymmdd_NNNN)
router.get('/:id(\\d{6}_\\d{4})', requireAdvertiser, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const [rows] = await pool.execute<any[]>(
    'SELECT * FROM campaigns WHERE id = ? AND advertiser_id = ?',
    [req.params.id, adv.id]
  );
  if (!rows.length) return res.status(404).json({ error: '캠페인을 찾을 수 없습니다.' });
  res.json({ ok: true, data: rows[0] });
});

// 캠페인 등록
router.post('/', requireAdvertiser,
  uploadAdFiles.fields(LOCALIZED_UPLOAD_FIELDS),
  (req: Request, res: Response) => {
    createCampaign(req, res).catch(error => {
      console.error('[Campaign] registration failed:', error);
      if (!res.headersSent) res.status(500).json({ error: '캠페인을 등록하지 못했습니다. 입력 내용은 유지됩니다. 잠시 후 다시 시도해 주세요.' });
    });
  }
);

async function createCampaign(req: Request, res: Response) {
    const adv = (req.session as any).advertiser;
    const {
      campaign_name, description, discount_rate,
      has_image, has_html, has_youtube,
      image_url, html_url, youtube_url,
      from_date, to_date,
      image_width, image_height,
      collect_items,
    } = req.body;
    let discountRate = 0;
    try {
      discountRate = normalizeDiscountRate(discount_rate);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }

    // collect_items: FormData 다중값일 수 있고 단일값일 수도 있음 -> CSV 정규화
    const collectList = normalizeCollectItems(collect_items);
    const collectCsv = collectList.join(',');
    const collectOptions = normalizeCollectOptions(req.body, collectList);
    if (collectList.includes('channel') && !hasChannelOption(collectOptions)) {
      return res.status(400).json({ error: '채널 수집항목은 Facebook, X, LINE, Instagram 중 1개 이상 선택하세요.' });
    }

    const ALLOWED_SNS = ['instagram','x','tiktok','line'];
    const normSns = (raw: any) =>
      (Array.isArray(raw) ? raw : (raw ? [raw] : []))
        .flatMap((v: any) => String(v).split(','))
        .map((s: string) => s.trim().toLowerCase())
        .filter((s: string) => ALLOWED_SNS.includes(s))
        .join(',');
    const imageSnsCsv   = normSns(req.body.image_sns);
    const htmlSnsCsv    = normSns(req.body.html_sns);
    const youtubeSnsCsv = normSns(req.body.youtube_sns);

    if (!campaign_name || !from_date || !to_date) {
      return res.status(400).json({ error: '필수 항목을 입력하세요.' });
    }
    if (new Date(to_date) < new Date(from_date)) {
      return res.status(400).json({ error: '종료일은 시작일보다 이후여야 합니다.' });
    }

    const formLanguages = normalizeFormLanguages(req.body.supported_languages);
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    const hasLocalizedImage = formLanguages.some(lang => !!String(req.body[`lang_image_url_${lang}`] || '').trim() || !!files?.[`lang_image_file_${lang}`]?.[0]);
    const hasLocalizedHtml = formLanguages.some(lang => !!String(req.body[`lang_html_url_${lang}`] || '').trim() || !!files?.[`lang_html_file_${lang}`]?.[0]);
    const hasLocalizedYoutube = formLanguages.some(lang => !!String(req.body[`lang_youtube_url_${lang}`] || '').trim());
    const adTypes = {
      hasImage:   !!has_image || hasLocalizedImage,
      hasHtml:    !!has_html || hasLocalizedHtml,
      hasYoutube: !!has_youtube || hasLocalizedYoutube,
    };
    if (!adTypes.hasImage && !adTypes.hasHtml && !adTypes.hasYoutube) {
      return res.status(400).json({ error: '광고물 유형을 하나 이상 선택하세요.' });
    }

    const imageFile   = files?.image_file?.[0];
    const htmlFile    = files?.html_file?.[0];

    // 광고물 검증
    if (!!has_image && !image_url && !imageFile) {
      return res.status(400).json({ error: '이미지 URL 또는 파일을 입력하세요.' });
    }
    if (!!has_html && !html_url && !htmlFile) {
      return res.status(400).json({ error: 'HTML URL 또는 파일을 입력하세요.' });
    }
    if (!!has_youtube && !youtube_url) {
      return res.status(400).json({ error: 'YouTube URL을 입력하세요.' });
    }

    // 견적(fee) 기능 제거 — 광고일수만 보존, 금액은 0
    const adDays = Math.max(1, Math.round((new Date(to_date).getTime() - new Date(from_date).getTime()) / 86400000) + 1);
    const campaignId = await generateCampaignId();

    // 파일을 캠페인 ID 디렉토리로 이동
    let imagePath = null, imageFilename = null;
    let htmlPath  = null, htmlFilename  = null;
    let finalImageUrl = image_url || null;
    let finalHtmlUrl  = html_url  || null;
    let finalYoutubeUrl = youtube_url || null;

    const campaignDir = path.join(process.cwd(), 'uploads', 'active', String(adv.id), campaignId);
    fs.mkdirSync(campaignDir, { recursive: true });

    if (imageFile) {
      const dest = path.join(campaignDir, imageFile.filename);
      fs.renameSync(imageFile.path, dest);
      imagePath = dest;
      imageFilename = imageFile.originalname;
      finalImageUrl = `/uploads/active/${adv.id}/${campaignId}/${imageFile.filename}`;
    }
    if (htmlFile) {
      const dest = path.join(campaignDir, htmlFile.filename);
      fs.renameSync(htmlFile.path, dest);
      htmlPath = dest;
      htmlFilename = htmlFile.originalname;
      finalHtmlUrl = `/uploads/active/${adv.id}/${campaignId}/${htmlFile.filename}`;
    }
    collectOptions.__localizedAssets = localizedAssetsFromRequest(
      req.body, files, campaignDir, adv.id, campaignId, formLanguages,
    );
    collectOptions.__localizedText = normalizeLocalizedText(req.body, formLanguages);
    collectOptions.__localizedText.ko = { campaign_name: String(campaign_name).trim(), description: String(description || '').trim() };
    const localizedValues = Object.values(collectOptions.__localizedAssets) as any[];
    const fallbackImage = localizedValues.find(asset => asset.image_url);
    const fallbackHtml = localizedValues.find(asset => asset.html_url);
    const fallbackYoutube = localizedValues.find(asset => asset.youtube_url);
    if (!finalImageUrl && fallbackImage) { finalImageUrl = fallbackImage.image_url; imageFilename = fallbackImage.image_filename || null; }
    if (!finalHtmlUrl && fallbackHtml) { finalHtmlUrl = fallbackHtml.html_url; htmlFilename = fallbackHtml.html_filename || null; }
    if (!finalYoutubeUrl && fallbackYoutube) finalYoutubeUrl = fallbackYoutube.youtube_url;
    const collectItemOptions = JSON.stringify(collectOptions);

    const imgW = image_width  ? parseInt(String(image_width))  : null;
    const imgH = image_height ? parseInt(String(image_height)) : null;

    await pool.execute(
      `INSERT INTO campaigns
       (id, advertiser_id, hospital_id, campaign_name, description,
        discount_rate,
        has_image, has_html, has_youtube,
        image_url, image_path, image_filename, image_width, image_height,
        html_url, html_path, html_filename,
        youtube_url, from_date, to_date,
        ad_days, base_fee, vat, total_fee, quotation_token, collect_items, collect_item_options,
        image_sns, html_sns, youtube_sns, quotation_sent_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
      [
        campaignId, adv.id, (req.session as any).selectedHospital?.id ?? null, campaign_name, description || '', discountRate,
        adTypes.hasImage ? 1 : 0, adTypes.hasHtml ? 1 : 0, adTypes.hasYoutube ? 1 : 0,
        finalImageUrl, imagePath, imageFilename, imgW, imgH,
        finalHtmlUrl, htmlPath, htmlFilename,
        finalYoutubeUrl, from_date, to_date,
        adDays, 0, 0, 0, null, collectCsv, collectItemOptions,
        adTypes.hasImage ? imageSnsCsv : '', adTypes.hasHtml ? htmlSnsCsv : '', adTypes.hasYoutube ? youtubeSnsCsv : '',
      ]
    );

    req.app.get('io')?.to('adv:' + adv.id).emit('campaign:changed');
    res.json({ ok: true, campaignId, message: '캠페인이 등록되었습니다.' });
}

// 캠페인 수정
router.put('/:id(\\d{6}_\\d{4})', requireAdvertiser,
  uploadAdFiles.fields(LOCALIZED_UPLOAD_FIELDS),
  async (req: Request, res: Response) => {
    const adv = (req.session as any).advertiser;
    const [rows] = await pool.execute<any[]>(
      'SELECT * FROM campaigns WHERE id = ? AND advertiser_id = ?',
      [req.params.id, adv.id]
    );
    if (!rows.length) return res.status(404).json({ error: '캠페인을 찾을 수 없습니다.' });
    const live = rows[0];
    if (live.is_deleted) return res.status(404).json({ error: '삭제된 캠페인입니다.' });
    const day = (value: any) => value instanceof Date
      ? new Date(value.getTime() + 9 * 3600000).toISOString().slice(0,10) : String(value).slice(0,10);
    if (['from_date','to_date'].some(key => req.body[key] !== undefined && req.body[key] !== day(live[key]))) {
      return res.status(400).json({ error: '캠페인 기간은 변경할 수 없습니다. 그 외 수정사항은 관리자 승인 후 반영됩니다.' });
    }
    if (req.body.edit_version != null && req.body.edit_version !== (live.edit_version || '')) {
      return res.status(409).json({ error: '수정 요청 상태가 변경되었습니다. 캠페인을 다시 열어 주세요.' });
    }
    const existing = { ...live, ...JSON.parse(live.pending_edit || '{}') };
    if (!String(req.body.campaign_name || '').trim()) return res.status(400).json({ error: '캠페인명을 입력하세요.' });

    const {
      campaign_name, description, discount_rate,
      has_image, has_html, has_youtube,
      image_url, html_url, youtube_url,
      image_width, image_height,
      collect_items,
    } = req.body;
    let discountRate = 0;
    try {
      discountRate = normalizeDiscountRate(discount_rate);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }

    const collectList = normalizeCollectItems(collect_items);
    const collectCsv = collectList.join(',');
    const collectOptions = normalizeCollectOptions(req.body, collectList);
    if (collectList.includes('channel') && !hasChannelOption(collectOptions)) {
      return res.status(400).json({ error: '채널 수집항목은 Facebook, X, LINE, Instagram 중 1개 이상 선택하세요.' });
    }

    const ALLOWED_SNS_PUT = ['instagram','x','tiktok','line'];
    const normSnsPut = (raw: any) =>
      (Array.isArray(raw) ? raw : (raw ? [raw] : []))
        .flatMap((v: any) => String(v).split(','))
        .map((s: string) => s.trim().toLowerCase())
        .filter((s: string) => ALLOWED_SNS_PUT.includes(s))
        .join(',');
    const imageSnsCsv   = normSnsPut(req.body.image_sns);
    const htmlSnsCsv    = normSnsPut(req.body.html_sns);
    const youtubeSnsCsv = normSnsPut(req.body.youtube_sns);

    const adTypes = { hasImage: !!has_image, hasHtml: !!has_html, hasYoutube: !!has_youtube };

    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    const imageFile = files?.image_file?.[0];
    const htmlFile  = files?.html_file?.[0];

    const campaignDir = path.join(process.cwd(), 'uploads', 'active', String(adv.id), existing.id);
    fs.mkdirSync(campaignDir, { recursive: true });

    let finalImageUrl = image_url || existing.image_url;
    let imagePath     = existing.image_path;
    let imageFilename = existing.image_filename;
    let imgW = image_width  ? parseInt(String(image_width))  : (existing.image_width  || null);
    let imgH = image_height ? parseInt(String(image_height)) : (existing.image_height || null);
    let finalHtmlUrl  = html_url  || existing.html_url;
    let htmlPath      = existing.html_path;
    let htmlFilename  = existing.html_filename;
    let finalYoutubeUrl = youtube_url || existing.youtube_url;

    if (imageFile) {
      const dest = path.join(campaignDir, imageFile.filename);
      fs.renameSync(imageFile.path, dest);
      imagePath     = dest;
      imageFilename = imageFile.originalname;
      finalImageUrl = `/uploads/active/${adv.id}/${existing.id}/${imageFile.filename}`;
    }
    if (htmlFile) {
      const dest = path.join(campaignDir, htmlFile.filename);
      fs.renameSync(htmlFile.path, dest);
      htmlPath     = dest;
      htmlFilename = htmlFile.originalname;
      finalHtmlUrl = `/uploads/active/${adv.id}/${existing.id}/${htmlFile.filename}`;
    }
    const previousOptions = parseCollectOptions(existing.collect_item_options);
    // A base URL copied from a language must follow that language's replacement.
    const oldAssets = Object.values(previousOptions.__localizedAssets || {}) as any[];
    if (!imageFile && finalImageUrl === existing.image_url && oldAssets.some(a => a.image_url === finalImageUrl)) {
      finalImageUrl = imagePath = imageFilename = null;
    }
    if (!htmlFile && finalHtmlUrl === existing.html_url && oldAssets.some(a => a.html_url === finalHtmlUrl)) {
      finalHtmlUrl = htmlPath = htmlFilename = null;
    }
    if (finalYoutubeUrl === existing.youtube_url && oldAssets.some(a => a.youtube_url === finalYoutubeUrl)) {
      finalYoutubeUrl = null;
    }
    const formLanguages = normalizeFormLanguages(req.body.supported_languages);
    collectOptions.__localizedAssets = localizedAssetsFromRequest(
      req.body, files, campaignDir, adv.id, existing.id, formLanguages, previousOptions.__localizedAssets || {},
    );
    collectOptions.__localizedText = normalizeLocalizedText(req.body, formLanguages);
    collectOptions.__localizedText.ko = { campaign_name: String(campaign_name).trim(), description: String(description || '').trim() };
    const localizedValues = Object.values(collectOptions.__localizedAssets) as any[];
    adTypes.hasImage = !!finalImageUrl || localizedValues.some(asset => !!asset.image_url);
    adTypes.hasHtml = !!finalHtmlUrl || localizedValues.some(asset => !!asset.html_url);
    adTypes.hasYoutube = !!finalYoutubeUrl || localizedValues.some(asset => !!asset.youtube_url);
    if (!adTypes.hasImage && !adTypes.hasHtml && !adTypes.hasYoutube) return res.status(400).json({ error: '지원 언어 중 하나 이상에 광고물을 등록하세요.' });
    const fallbackImage = localizedValues.find(asset => asset.image_url);
    const fallbackHtml = localizedValues.find(asset => asset.html_url);
    const fallbackYoutube = localizedValues.find(asset => asset.youtube_url);
    if (!finalImageUrl && fallbackImage) { finalImageUrl = fallbackImage.image_url; imageFilename = fallbackImage.image_filename || null; }
    if (!finalHtmlUrl && fallbackHtml) { finalHtmlUrl = fallbackHtml.html_url; htmlFilename = fallbackHtml.html_filename || null; }
    if (!finalYoutubeUrl && fallbackYoutube) finalYoutubeUrl = fallbackYoutube.youtube_url;
    const collectItemOptions = JSON.stringify(collectOptions);

    const pending = {
      campaign_name: String(campaign_name).trim(), description: description || '', discount_rate: discountRate,
      has_image: +adTypes.hasImage, has_html: +adTypes.hasHtml, has_youtube: +adTypes.hasYoutube,
      image_url: finalImageUrl, image_path: imagePath, image_filename: imageFilename,
      image_width: imgW, image_height: imgH,
      html_url: finalHtmlUrl, html_path: htmlPath, html_filename: htmlFilename,
      youtube_url: finalYoutubeUrl, collect_items: collectCsv, collect_item_options: collectItemOptions,
      image_sns: adTypes.hasImage ? imageSnsCsv : '', html_sns: adTypes.hasHtml ? htmlSnsCsv : '',
      youtube_sns: adTypes.hasYoutube ? youtubeSnsCsv : '',
    };
    const [result] = await pool.execute<any>(
      `UPDATE campaigns SET pending_edit=?, edit_version=?, edit_decision=NULL
       WHERE id=? AND advertiser_id=? AND COALESCE(is_deleted,0)=0 AND COALESCE(edit_version,'')=?`,
      [JSON.stringify(pending), uuidv4(), live.id, adv.id, live.edit_version || '']
    );
    if (!result.affectedRows) return res.status(409).json({ error: '캠페인을 다시 열어 주세요.' });
    req.app.get('io')?.to('adv:' + adv.id).emit('campaign:changed');
    res.json({ ok: true, message: '수정 요청을 접수했습니다. 관리자 승인 후 반영됩니다.' });
  }
);

// 캠페인 취소
router.delete('/:id(\\d{6}_\\d{4})', requireAdvertiser, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const [rows] = await pool.execute<any[]>(
    'SELECT * FROM campaigns WHERE id = ? AND advertiser_id = ?',
    [req.params.id, adv.id]
  );
  if (!rows.length) return res.status(404).json({ error: '캠페인을 찾을 수 없습니다.' });
  const campaign = rows[0];

  if (campaign.status === '광고중') {
    return res.status(400).json({ error: '진행중인 캠페인은 삭제, 취소할 수 없습니다.' });
  }
  if (campaign.status === '취소') {
    return res.status(400).json({ error: '이미 취소된 캠페인입니다.' });
  }
  if (campaign.status === '광고종료') {
    return res.status(400).json({ error: '종료된 캠페인은 취소할 수 없습니다.' });
  }

  await pool.execute('UPDATE campaigns SET status = ?, files_backed_up = 0 WHERE id = ?', ['취소', campaign.id]);
  req.app.get('io')?.to('adv:' + adv.id).emit('campaign:changed');

  backupCampaignFiles(campaign.id, adv.id);
  await pool.execute('UPDATE campaigns SET files_backed_up = 1 WHERE id = ?', [campaign.id]);

  const [advRows] = await pool.execute<any[]>(
    `SELECT company_name, fn_decrypt(contact_name) AS contact_name, fn_decrypt(contact_email) AS contact_email FROM advertisers WHERE id = ?`,
    [adv.id]
  );
  const advertiser = advRows[0];

  try {
    await sendEmail({
      templateKey: 'campaign_cancelled_advertiser',
      to: advertiser.contact_email,
      vars: { contact_name: advertiser.contact_name, campaign_id: campaign.id, campaign_name: campaign.campaign_name, supervisor_email: process.env.SUPERVISOR_EMAIL || 'kimch@monorama.kr' },
      campaignId: campaign.id, advertiserId: adv.id,
    });
  } catch {}
  try {
    await sendEmail({
      templateKey: 'campaign_cancelled_supervisor',
      to: process.env.SUPERVISOR_EMAIL || 'kimch@monorama.kr',
      vars: { company_name: advertiser.company_name, campaign_id: campaign.id, campaign_name: campaign.campaign_name, cancelled_at: new Date().toLocaleString('ko-KR') },
      campaignId: campaign.id, advertiserId: adv.id,
    });
  } catch {}

  res.json({ ok: true });
});

// Excel 다운로드 (조회조건 전체)
router.get('/excel/download', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const { campaign_name, ad_type, from_date, to_date, status } = req.query;

  let where = 'WHERE c.advertiser_id = ? AND c.hospital_id=?';
  const params: any[] = [adv.id,hospitalId(req)];
  if (campaign_name) { where += ' AND c.campaign_name LIKE ?'; params.push(`%${campaign_name}%`); }
  if (ad_type === 'image')   { where += ' AND c.has_image = 1'; }
  if (ad_type === 'html')    { where += ' AND c.has_html = 1'; }
  if (ad_type === 'youtube') { where += ' AND c.has_youtube = 1'; }
  if (from_date) { where += ' AND c.from_date >= ?'; params.push(from_date); }
  if (to_date)   { where += ' AND c.to_date <= ?';   params.push(to_date); }
  if (status)    { where += ' AND c.status = ?';     params.push(status); }
  where += gridConditions(req, params, 'campaigns');

  const [rows] = await pool.execute<any[]>(
    `SELECT c.*, ${metricSql} FROM campaigns c ${where} ORDER BY c.created_at DESC`, params
  );

  const wb  = new ExcelJS.Workbook();
  const ws  = wb.addWorksheet('캠페인 목록');
  ws.columns = [
    { header: '캠페인명',    key: 'campaign_name', width: 30 },
    ...campaignMetrics.map(([key, header]) => ({ key, header, width: 17 })),
    { header: '이미지',      key: 'has_image',     width: 8  },
    { header: 'HTML',        key: 'has_html',      width: 8  },
    { header: 'YouTube',     key: 'has_youtube',   width: 10 },
    { header: '시작일',      key: 'from_date',     width: 12 },
    { header: '종료일',      key: 'to_date',       width: 12 },
    { header: '할인율(%)',   key: 'discount_rate', width: 12 },
    { header: '광고료(원)',  key: 'total_fee',     width: 14 },
    { header: '상태',        key: 'status',        width: 10 },
  ];
  ws.getRow(1).font = { bold: true };
  for (const r of rows.map(withConversionRate)) {
    ws.addRow({
      campaign_name: r.campaign_name,
      ...Object.fromEntries(campaignMetrics.map(([key]) => [key, r[key]])),
      has_image:     r.has_image  ? 'O' : '',
      has_html:      r.has_html   ? 'O' : '',
      has_youtube:   r.has_youtube? 'O' : '',
      from_date:     r.from_date?.split('T')[0] || r.from_date,
      to_date:       r.to_date?.split('T')[0]   || r.to_date,
      discount_rate: r.discount_rate || 0,
      total_fee:     r.total_fee,
      status:        r.status,
    });
  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="campaigns.xlsx"');
  await wb.xlsx.write(res);
  res.end();
});

// ── 캠페인 방문 추적 (public, no auth) ──────────────────────
// GET /api/campaigns/image-page/:campaign_id
router.get('/image-page/:campaign_id', async (req: Request, res: Response) => {
  const [rows] = await pool.execute<any[]>(
    `SELECT id, campaign_name, description, image_url, html_url, youtube_url, collect_item_options, status
       FROM campaigns
      WHERE id = ?`,
    [req.params.campaign_id]
  );
  if (!rows.length) return res.status(404).json({ error: 'campaign_image_not_found' });
  const campaign = rows[0];
  const options = parseCollectOptions(campaign.collect_item_options);
  const localizedText = localizedCampaignText(campaign, options, req.query.lang);
  const requestedLang = localizedText.lang;
  const localized = options.__localizedAssets?.[requestedLang] || {};
  const imageUrl = localized.image_url || campaign.image_url;
  const htmlUrl = localized.html_url || campaign.html_url;
  const youtubeUrl = localized.youtube_url || campaign.youtube_url;
  if (!imageUrl && !htmlUrl && !youtubeUrl) return res.status(404).json({ error: 'campaign_asset_not_found' });
  res.json({
    ok: true,
    data: {
      id: campaign.id,
      campaign_name: localizedText.campaign_name,
      description: localizedText.description,
      image_url: imageUrl,
      html_url: htmlUrl,
      youtube_url: youtubeUrl,
      status: campaign.status,
      form_url: `/campaign-form/${campaign.id}${requestedLang ? `?lang=${encodeURIComponent(requestedLang)}` : ''}`,
    },
  });
});

// GET /api/campaigns/form/:campaign_id
router.get('/form/:campaign_id', async (req: Request, res: Response) => {
  const [rows] = await pool.execute<any[]>(
    `SELECT id, campaign_name, description, collect_items, collect_item_options, status
       FROM campaigns WHERE id = ?`,
    [req.params.campaign_id]
  );
  if (!rows.length) return res.status(404).json({ error: 'campaign_not_found' });
  const campaign = rows[0];
  const items = normalizeCollectItems(campaign.collect_items);
  const options = parseCollectOptions(campaign.collect_item_options);
  const localizedText = localizedCampaignText(campaign, options, req.query.lang);
  res.json({
    ok: true,
    data: {
      id: campaign.id,
      campaign_name: localizedText.campaign_name,
      description: localizedText.description,
      status: campaign.status,
      success_message: String(options.__successMessage || ''),
      supported_languages: normalizeFormLanguages(options.__languages),
      fields: items.map((key) => ({
        key,
        label: COLLECT_LABELS[key] || key,
        hidden: !!options[key]?.hidden,
        required: !!options[key]?.required,
        defaultValue: String(options[key]?.defaultValue || ''),
        placeholder: String(options[key]?.placeholder || ''),
      })),
    },
  });
});

// POST /api/campaigns/form/:campaign_id
router.post('/form/:campaign_id', async (req: Request, res: Response, next) => {
  const campaignId = req.params.campaign_id;
  const [rows] = await pool.execute<any[]>(
    'SELECT id, collect_items, collect_item_options, status FROM campaigns WHERE id = ?',
    [campaignId]
  );
  if (!rows.length) return res.status(404).json({ error: 'campaign_not_found' });
  const campaign = rows[0];
  const allowed = normalizeCollectItems(campaign.collect_items);
  if (!allowed.length) return res.status(400).json({ error: '수집항목이 설정되지 않았습니다.' });

  const options = parseCollectOptions(campaign.collect_item_options);
  const cols: string[] = ['campaign_id'];
  const vals: any[] = [campaignId];

  for (const key of allowed) {
    const opt = options[key] || {};
    const raw = opt.hidden ? opt.defaultValue : (req.body[key] ?? opt.defaultValue ?? '');
    const normalized = normalizeCollectValue(key, raw, opt);
    const value = normalized.value;
    if (!normalized.ok) {
      return res.status(400).json({ error: normalized.message || `${COLLECT_LABELS[key] || key} 항목을 확인하세요.` });
    }
    if (opt.required && !value.trim()) {
      return res.status(400).json({ error: `${COLLECT_LABELS[key] || key} 항목을 입력하세요.` });
    }
    cols.push(key);
    vals.push(value.slice(0, 500));
  }

  cols.push('visitor_ip', 'user_agent');
  vals.push(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').slice(0, 45));
  vals.push(String(req.headers['user-agent'] || '').slice(0, 500));

  try {
    const [visit] = await pool.execute<any>(
      `INSERT INTO customer_visits (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      vals
    );
    const token = req.body.popup_token;
    if (typeof token === 'string' && popupToken.test(token)) {
      await pool.execute(
        'UPDATE campaign_popup_views SET visit_id=? WHERE token=? AND campaign_id=? AND clicked=1 AND visit_id IS NULL',
        [visit.insertId, token, campaignId]
      ).catch(error => console.error('[Popup] attribution failed', error));
    }
  } catch (error) { return next(error); }
  res.json({ ok: true, message: String(options.__successMessage || '') || '제출되었습니다.' });
});

// GET /api/campaigns/visit/:campaign_id?channel=...&name=...&...
router.get('/visit/:campaign_id', async (req: Request, res: Response) => {
  const campaignId = req.params.campaign_id;
  // 캠페인 존재 및 수집항목 확인
  const [rows] = await pool.execute<any[]>(
    'SELECT id, collect_items, collect_item_options, status FROM campaigns WHERE id = ?',
    [campaignId]
  );
  if (!rows.length) return res.status(404).json({ error: 'campaign_not_found' });
  const campaign = rows[0];
  const allowed = normalizeCollectItems(campaign.collect_items);
  if (!allowed.length) return res.status(204).end();

  const q = req.query || {};
  const cols: string[] = ['campaign_id'];
  const vals: any[] = [campaignId];
  for (const k of ALLOWED_COLLECT) {
    if (!allowed.includes(k)) continue;
    const v = (q as any)[k];
    if (v === undefined) continue;
    const options = parseCollectOptions(campaign.collect_item_options);
    const normalized = normalizeCollectValue(k, v, options[k] || {});
    if (!normalized.ok || !normalized.value) continue;
    cols.push(k);
    vals.push(normalized.value.slice(0, 500));
  }
  cols.push('visitor_ip', 'user_agent');
  vals.push(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').slice(0, 45));
  vals.push(String(req.headers['user-agent'] || '').slice(0, 500));

  await pool.execute(
    `INSERT INTO customer_visits (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    vals
  );
  res.json({ ok: true });
});

// ── 광고주의 고객 데이터 조회 ────────────────────────────────
// GET /api/campaigns/customers?campaign=&customer_name=&email=&sns=&channel=&from_date=&to_date=&page=1&size=10
router.get('/customers', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const { campaign, customer_name, email, sns, channel, from_date, to_date, page = 1, size = 10 } = req.query;

  let where = 'WHERE c.advertiser_id = ? AND c.hospital_id=?';
  const params: any[] = [adv.id,hospitalId(req)];
  if (campaign)      { where += ' AND (c.campaign_name LIKE ? OR c.id LIKE ?)'; params.push(`%${campaign}%`, `%${campaign}%`); }
  if (customer_name) { where += ' AND cv.name LIKE ?';   params.push(`%${customer_name}%`); }
  if (email)         { where += ' AND cv.email LIKE ?';  params.push(`%${email}%`); }
  if (sns)           { where += ' AND cv.sns LIKE ?';    params.push(`%${sns}%`); }
  if (channel)       { where += ' AND cv.channel LIKE ?';params.push(`%${channel}%`); }
  if (from_date)     { where += ' AND DATE(cv.visited_at) >= ?'; params.push(from_date); }
  if (to_date)       { where += ' AND DATE(cv.visited_at) <= ?'; params.push(to_date); }

  where += gridConditions(req, params, 'customers');
  const pageNum = Math.max(1, parseInt(String(page)));
  const sizeNum = Math.min(1000, Math.max(1, parseInt(String(size))));
  const offset  = (pageNum - 1) * sizeNum;

  const [countRows] = await pool.execute<any[]>(
    `SELECT COUNT(*) AS total FROM customer_visits cv INNER JOIN campaigns c ON c.id = cv.campaign_id
       LEFT JOIN doctors d ON d.id=cv.doctor_id LEFT JOIN managers m ON m.id=cv.manager_id
       LEFT JOIN recruiters r ON r.id=cv.recruiter_id ${where}`,
    params
  );
  const total = countRows[0].total;

  const [data] = await pool.execute<any[]>(
    `SELECT cv.*, c.campaign_name, c.discount_rate AS campaign_discount_rate,
            d.name AS doctor_name, m.name AS manager_name,
            r.id AS recruiter_id, r.company_name AS recruiter_name
       FROM customer_visits cv
       INNER JOIN campaigns c ON c.id = cv.campaign_id
       LEFT  JOIN doctors    d ON d.id = cv.doctor_id
       LEFT  JOIN managers   m ON m.id = cv.manager_id
       LEFT  JOIN recruiters r ON r.id = cv.recruiter_id
       ${where}
       ORDER BY cv.visited_at DESC
       LIMIT ? OFFSET ?`,
    [...params, sizeNum, offset]
  );
  res.json({ ok: true, data, total });
});

// ── 고객정보 대시보드 통계 ──────────────────────────────────
// 고객=customer_visits 1행(유입). 환자 ID가 등록된 유입만 환자 전환으로 집계.
router.get('/customer-stats', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const monthStart = "DATE_FORMAT(NOW(),'%Y-%m-01')";
  const inMonth = `(cv.visited_at >= ${monthStart} AND cv.visited_at < ${monthStart} + INTERVAL 1 MONTH)`;
  const isToday = `DATE(cv.visited_at) = CURDATE()`;
  const isPatient = hasPatientId('cv');
  const [rows] = await pool.execute<any[]>(
    `SELECT
       COUNT(*)                                       AS total_customers,
       COALESCE(SUM(${isPatient}), 0)                 AS total_patients,
       COALESCE(SUM(${inMonth}), 0)                   AS month_customers,
       COALESCE(SUM(${inMonth} AND ${isPatient}), 0)  AS month_patients,
       COALESCE(SUM(${isToday}), 0)                   AS today_customers,
       COALESCE(SUM(${isToday} AND ${isPatient}), 0)  AS today_patients,
       COUNT(DISTINCT NULLIF(cv.channel, ''))         AS channel_count,
       COUNT(DISTINCT cv.recruiter_id)                AS recruiter_count
     FROM customer_visits cv
     INNER JOIN campaigns c ON c.id = cv.campaign_id
     WHERE c.advertiser_id = ? AND c.hospital_id=?`,
    [adv.id,hospitalId(req)]
  );
  const r: any = rows[0] || {};
  const stats: any = {};
  Object.keys(r).forEach(k => { stats[k] = Number(r[k]) || 0; });
  res.json({ ok: true, stats });
});

function normalizeTreatmentDatetime(v: any): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/);
  if (!m) return null;
  return `${m[1]} ${m[2]}:00`;
}
function normalizeMoney(raw: any, label: string): number {
  const s = String(raw ?? '').replace(/,/g, '').trim();
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label}은 0보다 큰 숫자여야 합니다.`);
  return n;
}
function normalizeTreatmentDiscount(raw: any): number {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('할인율은 0~100 사이의 숫자여야 합니다.');
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error('할인율은 0~100 사이의 숫자여야 합니다.');
  return n;
}
function calcPaymentAmount(amount: number, discountRate: number): number {
  return Math.max(0, Math.round(amount * (100 - discountRate) / 100));
}

// ── 단일 방문 수정 (병원ID / 노트 / 시술정보) ─────────────────
// PUT /api/campaigns/customer-visits/:id
// body: { hospital_patient_id?, customer_note?, visit_type?, treated_at?, treatment_amount?, treatment_discount_rate?, payment_method? }
router.put('/customer-visits/:id', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const id  = parseInt(req.params.id);
  const sets: string[] = [];
  const vals: any[] = [];
  if (req.body.hospital_patient_id !== undefined) {
    const v = req.body.hospital_patient_id;
    sets.push('cv.hospital_patient_id = ?');
    vals.push((v == null || v === '') ? null : String(v).slice(0, 50));
  }
  if (req.body.customer_note !== undefined) {
    const v = req.body.customer_note;
    sets.push('cv.customer_note = ?');
    vals.push((v == null || v === '') ? null : String(v).slice(0, 500));
  }
  const treatmentKeys = ['visit_type', 'treated_at', 'treatment_amount', 'treatment_discount_rate', 'payment_amount', 'payment_method'];
  if (treatmentKeys.some(k => req.body[k] !== undefined)) {
    const visitType = String(req.body.visit_type || '').trim();
    if (visitType !== 'treated' && visitType !== 'consulted') {
      return res.status(400).json({ error: '시술여부 값이 잘못되었습니다.' });
    }
    if (visitType === 'treated') {
      const treatedAt = normalizeTreatmentDatetime(req.body.treated_at);
      const method = String(req.body.payment_method || '').trim();
      let treatmentAmount = 0;
      let discountRate = 0;
      try {
        treatmentAmount = normalizeMoney(req.body.treatment_amount ?? req.body.payment_amount, '금액');
        discountRate = normalizeTreatmentDiscount(req.body.treatment_discount_rate);
      } catch (e) {
        return res.status(400).json({ error: (e as Error).message });
      }
      const paymentAmount = calcPaymentAmount(treatmentAmount, discountRate);
      if (!treatedAt) return res.status(400).json({ error: '시술일시를 YYYY-MM-DD HH:MM 형식으로 입력하세요.' });
      if (!method) return res.status(400).json({ error: '결제수단을 입력하세요.' });
      sets.push('cv.visit_type = ?', 'cv.treated_at = ?', 'cv.treatment_amount = ?', 'cv.treatment_discount_rate = ?', 'cv.payment_amount = ?', 'cv.payment_method = ?');
      vals.push('treated', treatedAt, treatmentAmount, discountRate, paymentAmount, method.slice(0, 100));
    } else {
      sets.push('cv.visit_type = ?', 'cv.treated_at = ?', 'cv.treatment_amount = ?', 'cv.treatment_discount_rate = ?', 'cv.payment_amount = ?', 'cv.payment_method = ?');
      vals.push('consulted', null, null, null, null, null);
    }
  }
  if (!sets.length) return res.status(400).json({ error: '변경할 항목이 없습니다.' });
  vals.push(id, adv.id, hospitalId(req));
  const [result]: any = await pool.execute(
    `UPDATE customer_visits SET ${sets.map(s => s.replace(/^cv\./, '')).join(', ')}
       WHERE id = ? AND campaign_id IN (SELECT id FROM campaigns WHERE advertiser_id = ? AND hospital_id=?)`,
    vals
  );
  if (!result.affectedRows) return res.status(404).json({ error: '대상을 찾을 수 없습니다.' });
  res.json({ ok: true });
});

// ── 노트 일괄 수정: 동일 이름의 모든 방문 ─────────────────────
// PUT /api/campaigns/customers-by-name/note  body: { name, customer_note }
router.put('/customers-by-name/note', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name이 필요합니다.' });
  const v   = req.body.customer_note;
  const val = (v == null || v === '') ? null : String(v).slice(0, 500);
  const [result]: any = await pool.execute(
    `UPDATE customer_visits SET customer_note = ?
       WHERE name = ? AND campaign_id IN (SELECT id FROM campaigns WHERE advertiser_id=? AND hospital_id=?)`,
    [val, name, adv.id,hospitalId(req)]
  );
  res.json({ ok: true, affected: result.affectedRows });
});

// ── 환자(병원) ID 일괄 수정: 동일 이름의 모든 방문 ────────────
// PUT /api/campaigns/customers-by-name/patient-id  body: { name, hospital_patient_id }
router.put('/customers-by-name/patient-id', requireAdvertiser, requireHospital, async (req: Request, res: Response) => {
  const adv = (req.session as any).advertiser;
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name이 필요합니다.' });
  const v   = req.body.hospital_patient_id;
  const val = (v == null || v === '') ? null : String(v).slice(0, 50);
  const [result]: any = await pool.execute(
    `UPDATE customer_visits SET hospital_patient_id = ?
       WHERE name = ? AND campaign_id IN (SELECT id FROM campaigns WHERE advertiser_id = ? AND hospital_id=?)`,
    [val, name, adv.id,hospitalId(req)]
  );
  res.json({ ok: true, affected: result.affectedRows });
});

// ── 광고주의 고객 데이터 (고객명 기준 집계) ─────────────────
// GET /api/campaigns/customers-by-name?campaign=&customer_name=&...&page=1&size=10
router.get('/customers-by-name', requireAdvertiser, requireHospital, customerList);

// 견적서 읽음 추적
router.get('/track/:token', async (req: Request, res: Response) => {
  await pool.execute(
    'UPDATE campaigns SET quotation_read_at = NOW() WHERE quotation_token = ? AND quotation_read_at IS NULL',
    [req.params.token]
  );
  // 1x1 투명 GIF
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  res.setHeader('Content-Type', 'image/gif');
  res.send(pixel);
});

export default router;
