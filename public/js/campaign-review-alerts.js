(() => {
  const logout = document.getElementById('logoutBtn');
  if (!logout) return;
  const style = document.createElement('style');
  style.textContent = `
    .review-tools{display:flex;align-items:center;gap:12px}
    #reviewBell{display:flex;align-items:center;gap:6px;background:transparent;color:white;
      border:1px solid #52525b;padding:6px 10px;border-radius:8px;cursor:pointer;white-space:nowrap}
    #reviewBell b{background:#52525b;min-width:20px;border-radius:12px;padding:2px 5px}
    #reviewBell[data-pending] b{background:#dc2626}
    #reviewList{position:fixed;top:56px;right:4%;z-index:1200;width:min(360px,92vw);max-height:65vh;
      overflow:auto;background:white;color:#18181b;border:1px solid #ddd;border-radius:12px;
      padding:14px;box-shadow:0 10px 32px #0002;font-size:14px}
    #reviewList a{display:block;padding:12px 4px;color:#1e40af;border-top:1px solid #eee;
      overflow-wrap:anywhere;text-decoration:none}
    #reviewList a:hover,#reviewList a:focus{background:#eff6ff}
    #reviewList small{display:block;color:#52525b;margin-top:4px}
    @media(max-width:850px){#reviewBell span,.header-info #hdrName,.header-info #hdrLastLogin{display:none}
      header:has(#reviewBell)>a{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      header:has(#reviewBell)>strong,.review-tools{flex-shrink:0}}
  `;
  document.head.append(style);
  const tools = document.createElement('div');
  tools.className = 'review-tools';
  logout.before(tools);
  const bell = document.createElement('button');
  bell.type = 'button';
  bell.id = 'reviewBell';
  bell.setAttribute('aria-label','알림');
  bell.setAttribute('aria-controls','reviewList');
  bell.setAttribute('aria-expanded','false');
  bell.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 10a7 7 0 0 1 14 0v5l2 3H3l2-3zM10 21h4"/></svg><span>알림</span><b aria-live="polite">…</b>';
  tools.append(bell,logout);
  const list = document.createElement('aside');
  list.id = 'reviewList';
  list.hidden = true;
  list.setAttribute('aria-label','캠페인 수정 요청');
  document.body.append(list);
  function toggle(open) {
    list.hidden = !open;
    bell.setAttribute('aria-expanded', String(open));
  }
  let sequence = 0, signature;
  async function refresh() {
    if (document.hidden) return;
    const request = ++sequence;
    try {
      const res = await fetch('/api/admin/campaign-edit-requests', {cache:'no-store'});
      if (!res.ok) throw Error();
      const { data } = await res.json();
      if (request !== sequence || signature === JSON.stringify(data)) return;
      signature = JSON.stringify(data);
      bell.querySelector('b').textContent = data.length;
      bell.toggleAttribute('data-pending',data.length > 0);
      bell.setAttribute('aria-label','알림, 캠페인 수정 요청 ' + data.length + '건');
      list.replaceChildren(data.length ? '캠페인 수정 승인 대기 ' + data.length + '건' : '대기 중인 수정 요청이 없습니다.');
      for (const row of data) {
        const link = document.createElement('a');
        link.href = '/supervisor/dashboard?review=' + encodeURIComponent(row.id);
        link.textContent = row.campaign_name;
        const meta = document.createElement('small');
        meta.textContent = row.company_name + ' · ' + row.id;
        link.append(meta);
        link.onclick = event => {
          if (!window.openCampaignDetail || event.ctrlKey || event.metaKey || event.shiftKey) return;
          event.preventDefault();
          toggle(false);
          window.openCampaignDetail(row);
        };
        list.append(link);
      }
    } catch {
      if (request !== sequence) return;
      signature = undefined;
      bell.querySelector('b').textContent = '!';
      bell.setAttribute('aria-label','알림, 캠페인 수정 요청 조회 실패');
      list.textContent = '수정 요청을 불러오지 못했습니다. 잠시 후 다시 시도하세요.';
    }
  }
  bell.onclick = () => {
    toggle(list.hidden);
    if (!list.hidden) refresh();
  };
  document.addEventListener('click', event => {
    if (!bell.contains(event.target) && !list.contains(event.target)) toggle(false);
  });
  document.addEventListener('keydown', event => {
    if (!list.hidden && event.key === 'Escape') { toggle(false); bell.focus(); }
  });
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('campaign-reviewed', refresh);
  window.addEventListener('pageshow', refresh);
  setInterval(refresh, 15000);
})();
