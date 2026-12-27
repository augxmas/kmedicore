function createEmailVerification(container, endpoint, finishLogin) {
  container.insertAdjacentHTML('beforeend', `
    <form id="emailCodeForm" hidden>
      <p style="font-size:14px;line-height:1.7;margin-bottom:18px">
        <strong id="emailHint"></strong> 주소로 보낸 인증번호를 입력하세요.
        메일이 보이지 않으면 스팸함도 확인해 주세요.
      </p>
      <label for="emailCode" class="form-label">인증번호 6자리</label>
      <input class="form-control" id="emailCode" inputmode="numeric" autocomplete="one-time-code"
             required maxlength="6" pattern="[0-9]{6}" placeholder="000000"
             style="text-align:center;letter-spacing:8px;font-size:24px;height:54px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin:12px 0;font-size:13px">
        <span id="codeTime"></span>
        <button type="button" class="btn btn-ghost btn-sm" id="resendCode">재발송</button>
      </div>
      <p id="codeMessage" role="status" style="font-size:13px;margin-bottom:12px"></p>
      <button class="btn btn-primary btn-lg" id="verifyCode" style="width:100%;justify-content:center">인증 후 로그인</button>
      <button type="button" class="btn btn-ghost" id="backToLogin" style="width:100%;justify-content:center;margin-top:8px">로그인 화면으로 돌아가기</button>
    </form>
  `);
  const codeForm = document.getElementById('emailCodeForm');
  const codeInput = document.getElementById('emailCode');
  const codeMessage = document.getElementById('codeMessage');
  const resend = document.getElementById('resendCode');
  const verify = document.getElementById('verifyCode');
  let expires = 0, retry = 0, busy = false, timer;
  function tickCode() {
    const seconds = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
    const wait = Math.max(0, Math.ceil((retry - Date.now()) / 1000));
    document.getElementById('codeTime').textContent = seconds
      ? '남은 시간 ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0')
      : '인증 만료 · 다시 로그인하세요.';
    resend.textContent = wait ? '재발송 (' + wait + '초)' : '재발송';
    resend.disabled = busy || wait > 0 || !seconds;
    verify.disabled = busy || !seconds;
    if (!seconds) clearInterval(timer);
  }
  function showCodeForm(data) {
    document.getElementById('emailHint').textContent = data.emailHint;
    codeForm.hidden = false;
    codeInput.value = '';
    codeInput.focus();
    codeMessage.textContent = '가장 최근에 받은 인증번호만 사용할 수 있습니다.';
    expires = Date.now() + data.expiresIn * 1000;
    retry = Date.now() + data.resendIn * 1000;
    clearInterval(timer);
    tickCode();
    timer = setInterval(tickCode, 1000);
  }
  async function submitCode(action) {
    if (busy) return;
    busy = true;
    tickCode();
    try {
      const response = await fetch(endpoint + '/' + action, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify(action === 'verify' ? {code:codeInput.value} : {})
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 410) expires = 0;
        codeMessage.textContent = data.error || '인증에 실패했습니다.';
        codeInput.select();
      } else if (data.codeRequired) {
        showCodeForm(data);
        codeMessage.textContent = '새 인증번호를 발송했습니다. 이전 번호는 사용할 수 없습니다.';
      } else if (data.ok) {
        clearInterval(timer);
        codeInput.value = '';
        codeForm.hidden = true;
        await finishLogin(data);
      }
    } catch {
      codeMessage.textContent = '서버에 연결하지 못했습니다. 다시 시도하세요.';
    } finally {
      busy = false;
      tickCode();
    }
  }
  codeForm.onsubmit = e => { e.preventDefault(); submitCode('verify'); };
  resend.onclick = () => submitCode('resend');
  document.getElementById('backToLogin').onclick = () => location.reload();
  return showCodeForm;
}
