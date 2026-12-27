import pool, {TransactionDB} from '../config/database';

// Hospital-specific overrides are separate from national holidays and legacy agency overrides.
export async function ensureHospitalCalendar() {
  await pool.execute(`CREATE TABLE IF NOT EXISTS hospital_calendar_days (
    hospital_id BIGINT NOT NULL, advertiser_id BIGINT NOT NULL, holiday_date DATE NOT NULL,
    day_type VARCHAR(12) NOT NULL, name VARCHAR(120), created_by VARCHAR(255),
    PRIMARY KEY (hospital_id,advertiser_id,holiday_date)
  )`);
  const [done] = await pool.execute<any[]>('SELECT version_no FROM hospital_record_migrations WHERE version_no=2');
  if (done.length) return;
  await pool.execute(`INSERT INTO hospital_calendar_days (hospital_id,advertiser_id,holiday_date,day_type,name,created_by)
    SELECT r.hospital_id,h.advertiser_id,h.holiday_date,h.day_type,h.name,h.created_by FROM holidays h
    JOIN hospital_agency_requests r ON r.advertiser_id=h.advertiser_id AND r.status='approved'
    WHERE h.is_system=0 AND NOT EXISTS (SELECT 1 FROM hospital_agency_requests x
      WHERE x.advertiser_id=r.advertiser_id AND x.hospital_id<>r.hospital_id)
    AND h.id=(SELECT MAX(y.id) FROM holidays y WHERE y.advertiser_id=h.advertiser_id AND y.holiday_date=h.holiday_date)
    AND NOT EXISTS (SELECT 1 FROM hospital_calendar_days c WHERE c.hospital_id=r.hospital_id
      AND c.advertiser_id=h.advertiser_id AND c.holiday_date=h.holiday_date)`);
  await pool.execute('INSERT INTO hospital_record_migrations (version_no) VALUES (2)');
}

export type EffectiveDay = {
  date: string;            // 'YYYY-MM-DD'
  effective_type: 'closed' | 'working' | 'normal';
  name: string | null;
  is_national: boolean;    // 시스템 시드(전국 공휴일)
  is_override: boolean;    // 병원 관리자 오버라이드
};

// 'YYYY-MM-DD' 정규화 (DATE 컬럼이 Date 객체로 올 수 있음)
export function ymd(d: any): string {
  if (typeof d === 'string') return d.slice(0, 10);
  const dt = new Date(d);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// 기간 내 (시스템 시드 + 해당 병원 오버라이드)를 조회해 유효 상태 맵 생성
export async function getHolidayMap(
  advertiserId: number,
  from: string,
  to: string,
  hospital: number,
  db:TransactionDB=pool
): Promise<Record<string, EffectiveDay>> {
  const [rows] = await db.execute<any[]>(
    `SELECT advertiser_id, holiday_date, name, day_type, is_system
       FROM holidays
      WHERE holiday_date BETWEEN ? AND ?
        AND advertiser_id IS NULL
     UNION ALL
     SELECT advertiser_id, holiday_date, name, day_type, 0 AS is_system
       FROM hospital_calendar_days WHERE holiday_date BETWEEN ? AND ? AND advertiser_id=? AND hospital_id=?`,
    [from,to,from,to,advertiserId,hospital]
  );

  const sys: Record<string, any> = {};
  const ovr: Record<string, any> = {};
  for (const r of rows) {
    const key = ymd(r.holiday_date);
    if (r.advertiser_id == null) sys[key] = r;
    else ovr[key] = r;
  }

  const map: Record<string, EffectiveDay> = {};
  const keys = new Set([...Object.keys(sys), ...Object.keys(ovr)]);
  for (const key of keys) {
    const o = ovr[key];
    const s = sys[key];
    if (o) {
      // 오버라이드 우선: working=공휴일을 근무로 / closed=평일을 휴무로
      map[key] = {
        date: key,
        effective_type: o.day_type,
        name: o.name || (s ? s.name : null),
        is_national: !!s,
        is_override: true,
      };
    } else if (s) {
      map[key] = { date: key, effective_type: 'closed', name: s.name, is_national: true, is_override: false };
    }
  }
  return map;
}

// 특정 날짜가 (해당 병원 기준) 휴무인지
export async function isClosedDay(advertiserId: number, date: string, hospital: number): Promise<boolean> {
  const d = date.slice(0, 10);
  const map = await getHolidayMap(advertiserId, d, d, hospital);
  const eff = map[d];
  return !!eff && eff.effective_type === 'closed';
}
