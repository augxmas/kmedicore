import { systemSender, systemTransport } from './system-mail';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import pool from '../config/database';
dotenv.config();

const templatesPath = path.join(process.cwd(), 'email-templates.json');
let templates: Record<string, { subject: string; body: string }> = {};

function loadTemplates() {
  try {
    const raw = fs.readFileSync(templatesPath, 'utf-8');
    templates = JSON.parse(raw).templates;
  } catch {
    templates = {};
  }
}
loadTemplates();

function replacePlaceholders(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`);
}

// Apply after variable substitution, leaving markup, link targets and addresses intact.
function brandText(text: string): string {
  return text.replace(/https?:\/\/[^\s<>]+|[^\s<>@]{1,64}@[^\s<>@]+|(?:\(주\)\s*|㈜\s*)?모노라마(?:\s*광고(?: 관리 시스템)?)?|광고(?:주|료|비|가|를)?/g, word => {
    if (word.includes('@') || word.includes('://')) return word;
    switch (word) {
      case '광고주': return 'KmediCore 대행사';
      case '광고료':
      case '광고비': return 'KmediCore 이용료';
      case '광고가': return 'KmediCore 캠페인이';
      case '광고를': return 'KmediCore 캠페인을';
      default: return 'KmediCore';
    }
  });
}

function brandHtml(html: string): string {
  return html.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style>|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/gi,
    part => part.startsWith('<') ? part : brandText(part));
}

export async function sendEmail(params: {
  templateKey:    string;
  to:             string;
  vars:           Record<string, string>;
  subject?:       string;
  html?:          string;
  campaignId?:    string;
  advertiserId?:  number;
  attachments?:   { filename: string; path: string }[];
}): Promise<void> {
  const tpl = templates[params.templateKey];
  if (!tpl && (!params.subject || !params.html)) throw new Error(`이메일 템플릿을 찾을 수 없습니다: ${params.templateKey}`);

  const subject = brandText(replacePlaceholders(params.subject || tpl.subject, params.vars));
  const html = brandHtml(replacePlaceholders(params.html || tpl.body, params.vars));

  let status: 'sent' | 'failed' = 'sent';
  let errorMsg = '';

  try {
    console.log(`[Email] Attempting to send email to ${params.to} using template ${params.templateKey}...`);
    await systemTransport().sendMail({
      from: systemSender,
      to:          params.to,
      subject,
      html,
      attachments: params.attachments,
    });
    console.log(`[Email] Email sent successfully to ${params.to}`);
  } catch (e: any) {
    status   = 'failed';
    errorMsg = e.message;
    console.error('[Email Error]', e);
  }

  try {
    await pool.execute(
      `INSERT INTO email_logs (template_key, to_email, subject, campaign_id, advertiser_id, status, error_msg)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [params.templateKey, params.to, subject, params.campaignId || null, params.advertiserId || null, status, errorMsg || null]
    );
  } catch (dbErr) {
    console.error('[Email Log DB Error]', dbErr);
  }

  if (status === 'failed') throw new Error(errorMsg);
}

// 임의 본문 메일 발송 (템플릿 없이) + 발송 이력 기록
export async function sendRawEmail(params: {
  to: string;
  subject: string;
  html: string;
  advertiserId?: number;
  sentBy?: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}): Promise<void> {
  let status: 'sent' | 'failed' = 'sent';
  let errorMsg = '';
  const subject = brandText(params.subject);
  const html = brandHtml(params.html);
  try {
    console.log(`[Email] Attempting to send raw email to ${params.to}...`);
    await systemTransport().sendMail({
      from: systemSender,
      to:          params.to,
      subject,
      html,
      attachments: params.attachments,
    });
    console.log(`[Email] Raw email sent successfully to ${params.to}`);
  } catch (e: any) {
    status = 'failed';
    errorMsg = e.message;
    console.error('[Email Error]', e);
  }
  try {
    await pool.execute(
      `INSERT INTO email_logs (template_key, to_email, subject, advertiser_id, status, error_msg, body, sent_by)
       VALUES ('manual', ?, ?, ?, ?, ?, ?, ?)`,
      [params.to, subject, params.advertiserId || null, status, errorMsg || null, html, params.sentBy || null]
    );
  } catch (dbErr) {
    console.error('[Email Log DB Error]', dbErr);
  }
  if (status === 'failed') throw new Error(errorMsg);
}

export function getSystemVars(): Record<string, string> {
  return {
    company_name_mono: 'KmediCore',
    company_ceo:       process.env.COMPANY_CEO        || '김창호',
    company_biz_no:    process.env.COMPANY_BIZ_NO     || '277-86-00185',
    bank_name:         process.env.COMPANY_BANK_NAME  || '국민은행',
    bank_account:      process.env.COMPANY_BANK_ACCOUNT || '000-000-000000',
    tax_email:         process.env.TAX_MANAGER_EMAIL  || 'kimch@monorama.kr',
    supervisor_email:  process.env.SUPERVISOR_EMAIL   || 'kimch@monorama.kr',
    login_url:         `${process.env.BASE_URL || 'http://localhost:3000'}/`,
  };
}
