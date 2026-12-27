/* 서버의 무활동 제한 시간에 맞춰 만료 1분 전에만 선택창을 표시한다. */
(function () {
  'use strict';

  const supervisor = location.pathname.startsWith('/supervisor/');
  const logoutApi = supervisor ? '/api/admin/logout' : '/api/auth/logout';
  let loginUrl = supervisor ? '/supervisor' : location.pathname.startsWith('/hospital') ? '/hospital' : '/admin';
  const warningMs = 60000;
  let timeoutMs = 600000;
  let lastActivity = 0;
  let timer, heartbeatTimer, dialog, channel;
  let started = false, leaving = false;
  let lastBroadcast = 0;

  function closeWarning() {
    if (!dialog) return;
    dialog.close();
    dialog.remove();
    dialog = null;
  }

  function leave() {
    leaving = true;
    clearTimeout(timer);
    clearTimeout(heartbeatTimer);
    channel?.close();
    location.replace(loginUrl);
  }

  async function endSession() {
    try {
      await fetch(logoutApi, { method: 'POST', keepalive: true, signal: AbortSignal.timeout(5000) });
    } catch {
      // 서버 응답이 없어도 만료된 화면을 계속 노출하지 않는다.
    }
    channel?.postMessage({ logout: true });
    leave();
  }

  async function logout() {
    if (leaving) return;
    leaving = true;
    clearTimeout(timer);
    clearTimeout(heartbeatTimer);
    dialog?.querySelectorAll('button').forEach(btn => btn.disabled = true);
    if (!navigator.locks || !channel) return endSession();
    // 여러 탭의 만료 시각이 같아도 한 탭에서만 로그아웃 요청을 보낸다.
    await navigator.locks.request('crm-logout', { ifAvailable: true }, lock => {
      if (lock) return endSession();
      // 처리 중인 탭이 닫혀 완료 알림을 받지 못한 경우 재시도한다.
      timer = setTimeout(endSession, 6000);
    });
  }

  async function heartbeat() {
    const response = await fetch('/api/auth/heartbeat', { method: 'POST', signal: AbortSignal.timeout(8000) });
    if (response.status === 401 || response.status === 403) {
      leave();
      return false;
    }
    if (!response.ok || !(await response.json()).ok) throw Error('Session refresh failed');
    return true;
  }

  function recordActivity(now, broadcast) {
    lastActivity = now;
    if (broadcast && now - lastBroadcast >= 1000) {
      lastBroadcast = now;
      channel?.postMessage({ activity: now });
    }
    check();
  }

  function onActivity() {
    if (leaving || dialog || !started) return;
    const now = Date.now();
    if (now >= lastActivity + timeoutMs - warningMs) return check();
    recordActivity(now, true);
    // 입력이 있을 때만 서버 세션을 갱신한다. 무활동 시 주기적으로 연장하지 않는다.
    if (!heartbeatTimer) {
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (!leaving && !dialog) heartbeat().catch(() => {});
      }, 5000);
    }
  }

  function showWarning() {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
    dialog = document.createElement('dialog');
    dialog.className = 'mx-session-dialog';
    dialog.setAttribute('aria-labelledby', 'mx-session-title');
    dialog.setAttribute('aria-describedby', 'mx-session-message');
    dialog.innerHTML = `
      <h2 id="mx-session-title">로그인 시간이 곧 만료됩니다</h2>
      <p id="mx-session-message">자동 로그아웃까지 남은 시간입니다.<br>로그인을 연장하시겠습니까?</p>
      <div id="mx-countdown" role="timer"></div>
      <p role="alert"></p>
      <div class="mx-session-btns">
        <button type="button" class="mx-session-btn-logout">로그아웃</button>
        <button type="button" class="mx-session-btn-extend" autofocus>로그인 연장</button>
      </div>`;
    dialog.oncancel = e => e.preventDefault();
    dialog.onkeydown = e => e.stopPropagation();
    dialog.querySelector('.mx-session-btn-logout').onclick = logout;
    const current = dialog;
    const extend = dialog.querySelector('.mx-session-btn-extend');
    extend.onclick = async () => {
      if (leaving || Date.now() >= lastActivity + timeoutMs) return check();
      extend.disabled = true;
      extend.textContent = '연장 중…';
      const error = current.querySelector('[role=alert]');
      error.textContent = '';
      try {
        if (!await heartbeat() || leaving || current !== dialog) return;
        closeWarning();
        recordActivity(Date.now(), true);
      } catch {
        error.textContent = '연장하지 못했습니다. 다시 시도해 주세요.';
        extend.disabled = false;
        extend.textContent = '로그인 연장';
      }
    };
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  function check() {
    if (!started || leaving) return;
    clearTimeout(timer);
    const remaining = lastActivity + timeoutMs - Date.now();
    if (remaining <= 0) return logout();
    if (remaining > warningMs) {
      closeWarning();
      timer = setTimeout(check, remaining - warningMs);
      return;
    }
    if (!dialog) showWarning();
    dialog.querySelector('#mx-countdown').textContent = Math.ceil(remaining / 1000) + '초';
    timer = setTimeout(check, remaining % 1000 || 1000);
  }

  async function start() {
    if (started) return;
    started = true;
    if ('BroadcastChannel' in window) {
      channel = new BroadcastChannel('crm-login');
      channel.onmessage = ({ data }) => {
        if (data.logout) return leave();
        if (leaving) return;
        if (data.activity > lastActivity) recordActivity(data.activity, false);
      };
    }
    recordActivity(Date.now(), true);
    function trackActivity(doc) {
      if (!doc) return;
      for (const event of ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart']) {
        doc.addEventListener(event, onActivity, { capture: true, passive: true });
      }
    }
    trackActivity(document);
    // 병원·대행사 등록 모달의 입력 이벤트는 부모 문서로 전달되지 않는다.
    const frame = document.getElementById('registerFrame');
    if (frame) {
      trackActivity(frame.contentDocument);
      frame.addEventListener('load', () => trackActivity(frame.contentDocument));
    }
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    try {
      const response = await fetch('/api/auth/config', { cache: 'no-store' });
      const { sessionTimeoutSec } = await response.json();
      if (Number.isFinite(sessionTimeoutSec) && sessionTimeoutSec >= 60) {
        timeoutMs = sessionTimeoutSec * 1000;
        check();
      }
    } catch { /* 서버 기본값 10분 유지 */ }
  }

  window.SessionManager = { start, logout, setLogoutUrl(url) { loginUrl = url; } };
  if (!document.currentScript.hasAttribute('data-manual')) start();
})();
