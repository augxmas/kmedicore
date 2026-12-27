// Socket messages invalidate the snapshot. Always read the new values with the
// current HTTP session, including after reconnects and scheduled batch updates.
function watchCampaignStatuses({ socket, advertiserId, onChange, role }) {
  const bell = document.getElementById('campaignBell');
  const panel = document.getElementById('campaignAlerts');
  const badge = bell.querySelector('b');
  const campaignList = document.getElementById('campaignAlertList');
  const consult = document.getElementById('consultAlert');
  let pending = 0, appointmentCount=0, alertVersion=0;
  async function refreshAppointments() {
    if (role!=='doctor') return;
    const version=++alertVersion;
    try {
      const response=await fetch('/api/schedule/doctor-alerts',{cache:'no-store'});
      if (!response.ok) return;
      const {data}=await response.json();
      if (version!==alertVersion) return;
      const list=document.getElementById('doctorAlerts');
      list.replaceChildren();
      for (const a of data) {
        const b=document.createElement('button');
        b.type='button';
        b.textContent=(a.status==='operating'?'수술':'진료')+' 예약 · '+a.start_at+'~'+a.end_at+' ›';
        b.onclick=async()=>{
          toggle(false);
          window.openAppointmentDay(a.start_at.slice(0,10));
          try {
            const res=await fetch('/api/schedule/doctor-alerts/'+a.id+'/read',{method:'POST'});
            if (!res.ok) throw Error();
            refreshAppointments();
          } catch { MxAlert.toast('읽음 처리에 실패했습니다.','error'); }
        };
        list.append(b);
      }
      appointmentCount=data.length;
      renderCount();
    } catch { /* reconnect and polling retry */ }
  }
  socket?.on('schedule:changed',()=>{ refreshAppointments(); window.refreshSchedule?.(); });
  if (role==='doctor') {
    socket?.on('connect',refreshAppointments);
    document.addEventListener('visibilitychange',()=>{if (!document.hidden) refreshAppointments();});
    setInterval(()=>{if (!document.hidden) refreshAppointments();},30000);
    refreshAppointments();
  }
  function renderCount() {
    badge.textContent = String(unread + pending + appointmentCount);
    badge.hidden = unread + pending + appointmentCount === 0;
    bell.setAttribute('aria-label', '알림, 예약 '+appointmentCount+'건, 상담 요청 '+pending+'건, 읽지 않은 캠페인 알림 '+unread+'건');
  }
  let unread = 0, previous, busy = false, queued = false, stopped = false;
  const labels = { pending:'수정 승인 대기', approve:'수정 승인', reject:'수정 반려' };
  function toggle(open) {
    panel.hidden = !open;
    bell.setAttribute('aria-expanded', String(open));
    if (open) {
      unread = 0;
      renderCount();
    }
  }
  bell.onclick = () => toggle(panel.hidden);
  document.addEventListener('click', event => {
    if (!bell.contains(event.target) && !panel.contains(event.target)) toggle(false);
  });
  document.addEventListener('keydown', event => {
    if (!panel.hidden && event.key === 'Escape') { toggle(false); bell.focus(); }
  });
  function notify(row, change) {
    const item = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = row.campaign_name;
    const meta = document.createElement('small');
    meta.textContent = row.id + ' · ' + new Date().toLocaleTimeString('ko-KR');
    item.append(name, change, meta);
    campaignList.querySelector('p')?.remove();
    campaignList.prepend(item);
    if (campaignList.childElementCount > 30) campaignList.lastElementChild.remove();
    if (panel.hidden) {
      unread++;
      renderCount();
    }
  }
  function update(data) {
    const next = new Map(data.map(row => [row.id, row]));
    const old = previous;
    previous = next;
    if (!old) return;
    const changed = new Set();
    let message;
    for (const [id, row] of next) {
      const before = old.get(id);
      const changes = [];
      if (!before) changes.push('신규 등록 · ' + row.status);
      else {
        if (before.status !== row.status) changes.push(before.status + ' → ' + row.status);
        if (before.edit_version !== row.edit_version && row.review) changes.push(labels[row.review]);
      }
      if (!changes.length) continue;
      changed.add(id);
      const change = changes.join(' · ');
      notify(row, change);
      message = row.campaign_name + ' · ' + change;
    }
    if (changed.size) {
      if (changed.size > 1) message = '캠페인 ' + changed.size + '건의 상태가 변경되었습니다.';
      MxAlert.toast(escHtml(message), 'info', 6000);
    }
    if (changed.size || old.size !== next.size) onChange(changed, data);
  }
  async function refresh() {
    if (stopped) return;
    if (busy) { queued = true; return; }
    busy = true;
    try {
      const response = await fetch('/api/campaigns/statuses', {cache:'no-cache', signal:AbortSignal.timeout(10000)});
      if (response.status === 401) { stopped = true; return; }
      if (!response.ok) throw Error();
      const result = await response.json();
      if (String(result.advertiserId) !== String(advertiserId)) { stopped = true; return; }
      bell.title = '예약, 상담 요청 및 캠페인 상태 알림';
      update(result.data);
    } catch {
      bell.title = '캠페인 상태 연결을 다시 시도하고 있습니다.';
    } finally {
      busy = false;
      if (queued) { queued = false; refresh(); }
    }
  }
  socket?.on('connect', refresh);
  socket?.on('campaign:changed', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.addEventListener('pageshow', e => { if (e.persisted) refresh(); });
  // Batch jobs run outside this server. Also recover when the socket is unavailable.
  let lastCheck = Date.now();
  setInterval(() => {
    if (!document.hidden && (!socket?.connected || Date.now() - lastCheck >= 15000)) {
      lastCheck = Date.now();
      refresh();
    }
  }, 3000);
  refresh();
  consult.addEventListener('click',()=>toggle(false));
  return count=>{
    pending=count;
    consult.textContent='상담 요청 '+count+'건';
    consult.hidden=!count;
    renderCount();
  };
}
