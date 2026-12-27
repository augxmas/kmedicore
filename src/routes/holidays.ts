import { Router, Request, Response } from 'express';
import { hospitalId, requireHospital } from '../middleware/hospital';
import pool, {getIsSqlite} from '../config/database';
import { requireScheduleViewer, requireRole } from '../middleware/auth';
import { getActor } from '../utils/actor';
import { getHolidayMap } from '../utils/holidays';

const router = Router();

function advId(req: Request): number {
  return (req.session as any).advertiser.id;
}

// 기간 내 유효 공휴일/휴무 맵
// GET /api/holidays?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get('/', requireScheduleViewer, requireHospital, async (req: Request, res: Response) => {
  const from = String(req.query.from || '').slice(0, 10);
  const to   = String(req.query.to   || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ error: 'from/to 날짜가 올바르지 않습니다.' });
  }
  try {
    const map = await getHolidayMap(advId(req),from,to,hospitalId(req));
    res.json({ ok: true, holidays: map });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: '조회에 실패했습니다.' });
  }
});

// 병원 담당자 오버라이드 추가/변경 (병원 담당자만)
// POST /api/holidays/override  { date, day_type:'working'|'closed', name?, force? }
router.post('/override', requireRole('manager'), requireHospital, async (req: Request, res: Response) => {
  const adv = advId(req);
  const date = String(req.body.date || '').slice(0, 10);
  const dayType = req.body.day_type === 'working' ? 'working' : req.body.day_type === 'closed' ? 'closed' : null;
  const name = req.body.name ? String(req.body.name).slice(0, 120) : null;
  const force = req.body.force === true || req.body.force === 1 || req.body.force === '1';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !dayType) {
    return res.status(400).json({ error: 'date 와 day_type(working|closed)을 확인하세요.' });
  }

  // 휴무로 전환 시 해당일 기존 예약이 있으면 확인 요구 (예약은 보존, 신규만 차단)
  if (dayType === 'closed' && !force) {
    const [cnt] = await pool.execute<any[]>(
      `SELECT COUNT(*) AS n FROM appointments
        WHERE advertiser_id = ? AND is_deleted = 0 AND DATE(start_at) = ?
          AND doctor_id IN (SELECT id FROM doctors WHERE hospital_id=? AND advertiser_id=?)`,
      [adv,date,hospitalId(req),adv]
    );
    if (cnt[0].n > 0) {
      return res.status(409).json({
        error: `해당 날짜에 이미 ${cnt[0].n}건의 일정이 있습니다. 휴무일로 지정하면 신규 예약만 차단되고 기존 일정은 유지됩니다.`,
        needsConfirm: true,
        existing: cnt[0].n,
      });
    }
  }

  try {
    const upsert = getIsSqlite()
      ? 'ON CONFLICT(hospital_id,advertiser_id,holiday_date) DO UPDATE SET day_type=excluded.day_type,name=excluded.name,created_by=excluded.created_by'
      : 'ON DUPLICATE KEY UPDATE day_type=VALUES(day_type),name=VALUES(name),created_by=VALUES(created_by)';
    await pool.execute(
      `INSERT INTO hospital_calendar_days (hospital_id,advertiser_id,holiday_date,name,day_type,created_by)
       VALUES (?,?,?,?,?,?) ${upsert}`,
      [hospitalId(req),adv,date,name,dayType,getActor(req)]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: '저장에 실패했습니다.' });
  }
});

// 병원 담당자 오버라이드 제거 (시드/평일 기본값으로 복귀)
// DELETE /api/holidays/override/:date
router.delete('/override/:date', requireRole('manager'), requireHospital, async (req: Request, res: Response) => {
  const adv = advId(req);
  const date = String(req.params.date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '날짜가 올바르지 않습니다.' });
  await pool.execute(
    `DELETE FROM hospital_calendar_days WHERE hospital_id=? AND advertiser_id=? AND holiday_date=?`,
    [hospitalId(req),adv,date]
  );
  res.json({ ok: true });
});

export default router;
