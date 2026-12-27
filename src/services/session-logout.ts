import { Request, Response } from 'express';
import pool from '../config/database';

export function logout(req: Request, res: Response) {
  const id = req.sessionID;
  req.session.destroy(err => {
    res.clearCookie('connect.sid', { path: '/' });
    if (err) {
      res.status(503).json({ error: '로그아웃 처리에 실패했습니다.' });
      return;
    }
    // 로그인 이력 갱신 지연이나 오류가 세션 종료를 막지 않도록 한다.
    pool.execute(
      'UPDATE login_histories SET logout_at = NOW() WHERE session_id = ? AND logout_at IS NULL',
      [id]
    ).catch(error => console.error('[Logout history]', error.message));
    res.json({ ok: true });
  });
}
