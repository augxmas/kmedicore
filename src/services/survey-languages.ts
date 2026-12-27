import type { Request } from 'express';
import { translateSurvey } from './llm.service';

export const DEFAULT_TERMS = '제 1조 (목적) 본 약관은 본인이 작성하는 사전 문진의 내용 및 제공한 정보가 진료/상담 목적에 한해 사용됨에 동의하는 것을 목적으로 합니다.\n\n제 2조 (수집 정보의 이용) 입력하신 정보는 의료 상담 및 진료 준비 목적으로만 사용되며, 본인의 동의 없이 제3자에게 제공되지 않습니다.';
export const DEFAULT_PRIVACY = '1. 수집 항목: 본 문진에서 선택한 항목에 한합니다.\n2. 보유 기간: 진료 종료 후 의료법에 따른 보존 기간\n3. 거부 권리: 동의를 거부할 수 있으며, 거부 시 문진 작성이 제한될 수 있습니다.';

const supported = ['ko','th','vi','ar','en','zh','ja'];
export function surveyLanguages(raw: unknown) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return supported.filter(lang => lang === 'ko' || list.includes(lang));
}

type Pack = Record<string,string>;
type Packs = Record<string,Pack>;
export function surveyPacks(raw: unknown): Packs {
  try { return JSON.parse(String(raw || '{}')) || {}; } catch { return {}; }
}

// Only translate form labels. Never send response data, option values or branching rules.
function phrases(form: any) {
  const items = [
    String(form.title || '').slice(0,300), ...String(form.categories || '').slice(0,500).split(','),
    '문진 답변','제출','답변을 입력하세요','제출이 완료되었습니다','소중한 답변 감사합니다.',
    '필수 질문입니다.','제출 실패','제출 중 오류가 발생했습니다.','복수 선택 가능',
  ];
  if (Number(form.collects_personal_info)) items.push(
    form.terms_text || DEFAULT_TERMS, form.privacy_text || DEFAULT_PRIVACY,
    '이용약관 및 개인정보 동의','이용약관','이용약관에 동의합니다 (필수)','개인정보 수집·이용',
    '개인정보 수집·이용에 동의합니다 (필수)','이메일 본인확인','이메일','코드 발송','인증코드 (6자리)',
    '확인','개인정보 입력','✓ 이전에 등록된 회원입니다. 누락된 항목만 추가로 입력해 주세요.',
    '이전','다음','이름','한글 발음','모바일','전화번호','생년월일','성별','국적','주소','우편번호','직업','직장',
    '이메일을 입력해주세요.','발송 중…','발송 실패','✓ 인증코드가 발송되었습니다. (10분 유효)',
    '인증코드를 입력해주세요.','확인 중…','확인 실패','✓ 본인확인이 완료되었습니다.',
    '두 항목 모두 동의가 필요합니다.','이메일 본인확인을 완료해주세요.'
  );
  for (const q of Array.isArray(form.questions) ? form.questions : []) {
    items.push(String(q?.text || '').split(',')[0]);
    if (q?.type !== 'objective') continue;
    const labels = String(q.options || '').split('\n').map(line => line.split(',')[0].trim()).filter(Boolean);
    items.push(...(labels.length ? labels : ['예','아니오']));
  }
  return Array.from(new Set<string>(items.map(item => String(item).trim()).filter(Boolean)));
}

const recent = new Map<string,Promise<string[] | null>>();
export async function surveyPack(req: Request, form: any, lang: string, saved: Pack = {}) {
  const keys = phrases(form);
  const missing = keys.filter(k => !Object.prototype.hasOwnProperty.call(saved,k));
  if (missing.length) {
    const { advertiser, user } = req.session as any;
    const key = JSON.stringify([req.sessionID, advertiser.id, (req.session as any).selectedHospital?.id, lang, missing]);
    let task = recent.get(key);
    if (!task) {
      task = translateSurvey(missing, lang, {
        advertiserId:advertiser.id, actorType:user?.role || 'advertiser', actorId:user?.id || advertiser.id,
      });
      if (recent.size >= 100) recent.delete(recent.keys().next().value);
      recent.set(key,task);
      const clear = () => { if (recent.get(key) === task) recent.delete(key); };
      setTimeout(clear, 15 * 60000).unref();
      task.then(result => { if (!result) clear(); }, clear);
    }
    const translations = await task;
    if (!translations) return null;
    saved = {...saved, ...Object.fromEntries(missing.map((k,i) => [k,translations[i]]))};
  }
  return Object.fromEntries(keys.map(k => [k,saved[k]]));
}

export async function packSurvey(req: Request, form: any, existing?: any) {
  const languages = surveyLanguages(form.supported_languages ?? existing?.supported_languages);
  const saved = surveyPacks(existing?.translations);
  const packs: Packs = {};
  const pending = languages.slice(1);
  async function worker() {
    while (pending.length) {
      const lang = pending.shift()!;
      const pack = await surveyPack(req, form, lang, saved[lang]);
      if (pack) packs[lang] = pack;
    }
  }
  await Promise.all([worker(),worker()]);
  if (form.status !== 'draft' && languages.slice(1).some(lang => !packs[lang])) return null;
  return [languages.join(','),JSON.stringify(packs)];
}
