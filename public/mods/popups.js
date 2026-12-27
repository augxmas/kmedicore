(() => {
  const origin = 'https://kmedicore.kr';
  const feed = origin + '/api/campaigns/popups/mods';
  const byId = id => document.getElementById(id);
  const dialog = byId('campaignLaunchPopup');
  const link = byId('campaignLaunchLink');
  const play = byId('campaignPlay');
  const key = 'mods_campaigns_hidden_date';
  const localDay = () => new Date().toDateString();
  let slides = [], current, timer, expiry, generation = 0;
  let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function track(item, event) {
    if (item[event]) return;
    item[event] = true;
    fetch(feed + '/' + item.id, {
      method: 'POST', keepalive: true,
      body: new URLSearchParams({ event, token: item.token }),
    }).then(response => { if (!response.ok) item[event] = false; })
      .catch(() => { item[event] = false; });
  }

  function resume() {
    clearTimeout(timer);
    if (!dialog.open || document.hidden) return;
    if (Date.now() >= expiry) return dialog.close();
    track(current, 'view');
    play.textContent = paused ? '▶' : 'Ⅱ';
    if (!paused && slides.length > 1) timer = setTimeout(() => move(1), 6000);
  }

  async function show(index) {
    clearTimeout(timer);
    const request = ++generation;
    const item = slides[index];
    const image = new Image();
    image.id = 'campaignLaunchImage';
    image.alt = item.title;
    image.src = new URL(item.image, origin).href;
    try {
      await image.decode();
    } catch {
      if (request !== generation) return;
      slides.splice(index, 1);
      if (slides.length) return show(index % slides.length);
      return dialog.close();
    }
    if (request !== generation || Date.now() >= expiry) return;
    current = item;
    link.replaceChildren(image);
    link.href = origin + '/campaign-form/' + item.id + '?' +
      new URLSearchParams({ lang:item.lang, popup:item.token });
    byId('campaignNav').hidden = slides.length < 2;
    byId('campaignPosition').textContent = (index + 1) + ' / ' + slides.length;
    if (!dialog.open) dialog.showModal();
    resume();
  }

  function move(delta) {
    if (dialog.open && slides.length > 1) {
      show((slides.indexOf(current) + delta + slides.length) % slides.length);
    }
  }
  byId('campaignPrev').onclick = () => move(-1);
  byId('campaignNext').onclick = () => move(1);
  play.onclick = () => { paused = !paused; resume(); };
  byId('campaignLaunchClose').onclick = () => dialog.close();
  byId('campaignHideToday').onclick = () => {
    try { localStorage.setItem(key, localDay()); } catch {}
    dialog.close();
  };
  dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
  dialog.onclose = () => { ++generation; clearTimeout(timer); };
  dialog.onkeydown = e => {
    if (e.key === 'ArrowLeft') move(-1);
    if (e.key === 'ArrowRight') move(1);
  };
  link.onclick = e => {
    if (Date.now() >= expiry) { e.preventDefault(); dialog.close(); return; }
    track(current, 'click');
  };
  link.onauxclick = e => { if (e.button === 1) track(current, 'click'); };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', resume);

  async function loadCampaigns() {
    try { if (localStorage.getItem(key) === localDay()) return; } catch {}
    const lang = (navigator.languages?.length ? navigator.languages : [navigator.language || 'en']).join(',');
    const response = await fetch(feed + '?' + new URLSearchParams({ lang }), { cache:'no-store' });
    if (!response.ok) return;
    const { day, data } = await response.json();
    expiry = Date.parse(day + 'T00:00:00+09:00') + 86400000;
    if (!Number.isFinite(expiry) || expiry <= Date.now()) return;
    slides = data;
    if (slides.length) await show(0);
  }

  const notices = origin + '/api/notices';
  const notice = document.createElement('dialog');
  notice.id = 'homeNotice';
  notice.setAttribute('aria-labelledby','homeNoticeTitle');
  notice.innerHTML = `
    <style>
      #homeNotice{position:fixed;inset:0;margin:auto;width:min(530px,90%);max-width:90%;
        padding:0;border:0;border-radius:16px;background:white;color:#20211f;overflow:auto;
        box-shadow:0 16px 64px #0003;max-height:94dvh}
      #homeNotice::backdrop{background:rgba(18,20,18,.38)}
      #homeNotice[data-position="top-left"]{margin:3dvh auto auto min(3%,28px)}
      #homeNotice[data-position="top-right"]{margin:3dvh min(3%,28px) auto auto}
      #homeNotice header{position:relative;padding:20px 50px;background:#596554;color:white;text-align:center}
      #homeNotice small{font:600 11px Arial,sans-serif;letter-spacing:2px}
      #homeNoticeTitle{margin:7px 0 0;font-weight:600;font-size:21px;line-height:1.4;
        max-height:16dvh;overflow:auto;overflow-wrap:anywhere}
      #homeNotice button{border:0;cursor:pointer}
      #homeNotice header button{position:absolute;right:10px;top:10px;color:white;font-size:24px;
        background:#ffffff20;border-radius:50%;width:36px;height:36px}
      #homeNotice iframe{display:block;border:0;width:100%;height:min(43dvh,350px)}
      #homeNotice form{display:flex;align-items:center;justify-content:space-between;gap:8px;
        padding:12px 20px;background:#f7f5f0;font-size:13px}
      #homeNotice form button{border-radius:30px;background:#29302a;color:white;padding:8px 20px;font:inherit;white-space:nowrap}
      #homeNotice #noticeHideToday{padding:8px 0;background:transparent;color:#29302a;text-decoration:underline;white-space:normal}
      #homeNotice form span{white-space:nowrap}
      @media(max-height:480px){#homeNotice header{padding-block:6px}#homeNotice iframe{height:37dvh}#homeNotice form{padding-block:5px}}
    </style>
    <header><small>MODS CLINIC · NOTICE</small><h2 id="homeNoticeTitle"></h2>
      <button type="button" autofocus>×</button></header>
    <iframe sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe>
    <form method="dialog"><button type="button" id="noticeHideToday"></button><span></span><button type="submit"></button></form>`;
  document.body.append(notice);
  notice.querySelector('header button').onclick = () => notice.close();
  notice.onclick = event => { if (event.target === notice) notice.close(); };
  const frame = notice.querySelector('iframe');
  const closeLabels = {ko:'닫기',en:'Close',th:'ปิด',vi:'Đóng',ar:'إغلاق',zh:'关闭',ja:'閉じる'};

  const hideToday = byId('noticeHideToday');
  const hideLabels = {
    ko:'오늘 하루 그만 보기', en:'Don’t show again today', th:'ไม่แสดงอีกในวันนี้',
    vi:'Không hiển thị lại hôm nay', ar:'عدم الإظهار مجددًا اليوم', zh:'今天不再显示', ja:'今日は表示しない'
  };
  const hiddenKey = id => 'mods_notice_hidden_date_' + id;

  async function showNotices(signal) {
    const response = await fetch(notices + '/popups/mods', {cache:'no-store',signal:AbortSignal.timeout(5000)});
    if (!response.ok) return;
    const {day,data} = await response.json();
    const end = Date.parse(day + 'T00:00:00+09:00') + 86400000;
    const lang = (navigator.languages?.length ? navigator.languages : [navigator.language || 'en']).join(',');
    const visible = data.filter(item => {
      try { return localStorage.getItem(hiddenKey(item.id)) !== day; }
      catch { return true; }
    });
    for (const [index,item] of visible.entries()) {
      if (signal.aborted || Date.now() >= end) return;
      const result = await fetch(notices + '/public/' + encodeURIComponent(item.id) + '?' +
        new URLSearchParams({lang}), {cache:'no-store',signal:AbortSignal.timeout(8000)});
      if (!result.ok) continue;
      const {notice:entry} = await result.json();
      if (!entry || signal.aborted || Date.now() >= end) return;
      const language = entry.selected_language;
      const close = closeLabels[language] || closeLabels.en;
      notice.dataset.position = item.position;
      notice.lang = language;
      const title = byId('homeNoticeTitle');
      title.textContent = entry.title;
      title.dir = language === 'ar' ? 'rtl' : 'ltr';
      notice.querySelector('header button').setAttribute('aria-label',close);
      notice.querySelector('button[type=submit]').textContent = close;
      hideToday.textContent = hideLabels[language] || hideLabels.en;
      hideToday.onclick = () => {
        try { localStorage.setItem(hiddenKey(item.id), day); } catch {}
        notice.close();
      };
      notice.querySelector('form span').textContent = visible.length > 1 ? (index + 1) + ' / ' + visible.length : '';
      frame.title = entry.title;
      frame.srcdoc = `<!doctype html><html dir="${title.dir}"><head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; form-action 'none'">
        <base href="${origin}/" target="_blank">
        <style>body{margin:22px;font:15px/1.8 Arial,sans-serif;color:#262b29;overflow-wrap:anywhere}img,table{max-width:100%}img{height:auto}</style>
        </head><body>${entry.content || ''}</body></html>`;
      notice.showModal();
      await new Promise(resolve => notice.addEventListener('close',resolve,{once:true}));
      frame.removeAttribute('srcdoc');
    }
  }

  // A notice takes precedence over the campaign carousel. Recheck at Korean midnight.
  let nextDay = 0, midnight, controller;
  async function load() {
    clearTimeout(midnight);
    controller?.abort();
    if (notice.open) notice.close();
    if (dialog.open) dialog.close();
    const now = Date.now();
    nextDay = Math.floor((now + 9*3600000) / 86400000 + 1) * 86400000 - 9*3600000;
    midnight = setTimeout(load, nextDay - now + 250);
    controller = new AbortController();
    const {signal} = controller;
    try { await showNotices(signal); } catch (error) { if (!signal.aborted) console.warn(error); }
    if (!signal.aborted) loadCampaigns().catch(console.warn);
  }
  function checkDay() { if (nextDay && Date.now() >= nextDay) load(); }
  window.addEventListener('pageshow', checkDay);
  document.addEventListener('visibilitychange', checkDay);
  setTimeout(load, 450);
})();
