function showRegistrationLink(kind, path, saved = false) {
  const label = kind === 'agency' ? '대행사' : '병원';
  const url = new URL(path || (kind === 'hospital' ? '/hospital/register' : '/agency-register'), location.origin);
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'registrationLinkTitle');
  dialog.style.cssText = 'margin:auto;width:min(480px,92vw);padding:24px;border:1px solid #ddd;border-radius:14px;box-shadow:0 12px 48px #0003';
  dialog.innerHTML = `
    <h2 id="registrationLinkTitle" style="font-size:19px">${label} 등록 링크</h2>
    <p style="margin:10px 0 14px;font-size:14px">${saved ? '등록폼을 저장했습니다. ' : ''}${label}에 아래 링크를 보내 주세요. 로그인 없이 최신 등록폼으로 신청할 수 있습니다.</p>
    <input readonly aria-label="${label} 등록 주소" style="width:100%;padding:10px;border:1px solid #d4d4d8;border-radius:7px">
    <p role="status" style="min-height:28px;font-size:13px;padding-top:5px"></p>
    <form method="dialog" style="display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px">
      <button class="btn">닫기</button>
      <a class="btn" target="_blank" rel="noopener">등록폼 열기</a>
      <button class="btn black" type="button">링크 복사</button>
    </form>`;
  const input = dialog.querySelector('input');
  const status = dialog.querySelector('[role="status"]');
  input.value = dialog.querySelector('a').href = url.href;
  input.onclick = () => input.select();
  dialog.querySelector('button[type="button"]').onclick = async () => {
    try {
      await navigator.clipboard.writeText(url.href);
      status.textContent = '링크를 복사했습니다.';
    } catch {
      input.focus();
      input.select();
      status.textContent = '선택된 주소를 직접 복사해 주세요.';
    }
  };
  dialog.onclose = () => dialog.remove();
  document.body.appendChild(dialog);
  dialog.showModal();
}
