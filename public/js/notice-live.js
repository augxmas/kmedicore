function createNoticeLive(readSource) {
  const tabs = document.getElementById('ntLiveTabs');
  const frame = document.getElementById('ntLiveFrame');
  const status = document.getElementById('ntLiveStatus');
  const retry = document.getElementById('ntRetry');
  const names = { ko:'한국어', en:'영어', th:'태국어', vi:'베트남어', ar:'아랍어', zh:'중국어', ja:'일본어' };
  let active = 'ko', source, timer, popup, paused = false;
  const versions = new Map();

  function snapshot() {
    return source.languages.map(lang => {
      const value = versions.get(lang);
      return { lang, title:value?.title || '', content:value?.content || '', message:value?.message || '' };
    });
  }

  function render() {
    const list = snapshot();
    if (!source.languages.includes(active)) active = 'ko';
    if (tabs.dataset.languages !== source.languages.join(',')) {
      tabs.dataset.languages = source.languages.join(',');
      tabs.replaceChildren(...source.languages.map(lang => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.lang = lang;
        button.onclick = () => { active = lang; render(); };
        return button;
      }));
    }
    for (const button of tabs.children) {
      const lang = button.dataset.lang;
      const item = versions.get(lang);
      button.setAttribute('aria-pressed', String(active === lang));
      button.textContent = names[lang] + (item?.error ? ' !' : item?.message ? ' …' : '');
    }
    const failures = list.filter(v => versions.get(v.lang)?.error).length;
    const ready = list.filter(v => v.lang !== 'ko' && !v.message).length;
    const total = list.length - 1;
    retry.hidden = !failures;
    status.textContent = failures ? '번역 실패 ' + failures + '건'
      : !total ? '한국어 원문' : ready === total ? '번역 완료' : '번역 ' + ready + ' / ' + total;
    const item = versions.get(active);
    const doc = `<!doctype html><html lang="${active}" dir="${active === 'ar' ? 'rtl' : 'ltr'}"><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'">
      <style>body{margin:0;color:#1f2937;font:15px/1.8 Arial,sans-serif;overflow-wrap:anywhere}
      header{padding:20px;background:#2563eb;color:white;text-align:center}
      small{font-size:10px;letter-spacing:2px}h1{font-size:20px;margin:6px 0 0;line-height:1.4}
      main{padding:20px;white-space:normal}img,table{max-width:100%}img{height:auto}p.hint{color:#64748b;text-align:center;margin:48px 16px}</style></head>
      <body>${item.message ? '<p class="hint">' + escHtml(item.message) + '</p>' :
        '<header><small>MODS CLINIC · NOTICE</small><h1>' + escHtml(item.title || '제목') + '</h1></header><main>' + item.content + '</main>'}</body></html>`;
    if (frame.srcdoc !== doc) frame.srcdoc = doc;
    if (popup && !popup.closed) popup.postMessage({type:'notice-draft', versions:list}, location.origin);
  }

  async function translate(lang, item) {
    item.running = true;
    item.message = '번역 중입니다…';
    const { id, title, content } = source;
    try {
      const response = await fetch('/api/notices/translate', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id,title,content,lang}), signal:AbortSignal.timeout(90000)
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw Error(data.error);
      Object.assign(item, {title:data.title, content:data.content, message:''});
    } catch {
      item.error = true;
      item.message = '번역하지 못했습니다. 번역 재시도를 눌러 주세요.';
    }
    // A late response must never overwrite a newer draft or a different notice.
    if (versions.get(lang) === item && source.languages.includes(lang)) render();
  }

  function update(delay = 1200) {
    if (!source || paused) return;
    clearTimeout(timer);
    const next = readSource();
    if (next.title !== source.title || next.content !== source.content) versions.clear();
    source = next;
    const hasKorean = /[가-힣]/.test(source.title + source.content.replace(/<[^>]*>/g,' '));
    versions.set('ko', {title:source.title, content:source.content});
    for (const lang of source.languages) {
      if (!versions.has(lang)) versions.set(lang, {message:hasKorean ? '입력을 마치면 번역합니다.' : '한국어 제목이나 내용을 입력하세요.'});
    }
    render();
    if (!hasKorean || delay === null) return;
    timer = setTimeout(() => {
      for (const lang of source.languages) {
        const item = versions.get(lang);
        if (item.message && !item.running) translate(lang, item);
      }
      render();
    }, delay);
  }

  retry.onclick = () => {
    for (const [lang,item] of versions) if (item.error) versions.delete(lang);
    update(0);
  };
  for (const id of ['nt_title','ntSource','ntEditor']) {
    const input = document.getElementById(id);
    input.addEventListener('input', event => update(event.isComposing ? null : 1200));
    input.addEventListener('compositionend', () => update());
  }
  document.getElementById('ntLanguages').addEventListener('change', () => update(250));
  document.getElementById('ntSrcBtn').addEventListener('click', () => queueMicrotask(() => update()));
  window.addEventListener('message', event => {
    if (source && popup && event.origin === location.origin && event.source === popup && event.data === 'notice-ready') render();
  });
  return {
    start() {
      versions.clear();
      active = 'ko';
      paused = false;
      source = readSource();
      update(0);
    },
    attach(win) { popup = win; update(); },
    pause() { paused = true; clearTimeout(timer); },
    resume() { paused = false; if (source) update(0); },
    stop() {
      clearTimeout(timer);
      source = popup = null;
      versions.clear();
      frame.removeAttribute('srcdoc');
    }
  };
}
