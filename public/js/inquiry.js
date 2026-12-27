(() => {
  const form=document.getElementById('inquiry-form');
  const status=document.getElementById('inquiry-error');
  const submit=form.querySelector('[type=submit]');
  const contacts=['name','phone','mobile','email'];
  const numbers=['phone','mobile'];
  function formatNumber(value) {
    const digits=value.replace(/\D/g,'');
    if (digits.length===8) return digits.slice(0,4)+'-'+digits.slice(4);
    if (digits.length<9 || digits.length>11) return digits;
    const prefix=digits.length===9 || (digits.length===10 && digits.startsWith('02')) ? 2 : 3;
    return [digits.slice(0,prefix),digits.slice(prefix,-4),digits.slice(-4)].join('-');
  }
  for (const key of numbers) {
    const field=form.elements.namedItem(key);
    const digitsOnly=()=>{
      const caret=field.value.slice(0,field.selectionStart).replace(/\D/g,'').length;
      const digits=field.value.replace(/\D/g,'');
      if (digits!==field.value) {
        field.value=digits;
        field.setSelectionRange(caret,caret);
      }
    };
    field.addEventListener('focus',digitsOnly);
    field.addEventListener('input',digitsOnly);
    field.addEventListener('blur',()=>{field.value=formatNumber(field.value);});
  }
  document.getElementById('partnership-link').addEventListener('click',()=>{
    form.elements.namedItem('type').value='제휴문의';
  });
  function warn(message,field) {
    status.textContent=message;
    if (field) form.elements.namedItem(field).focus();
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if (submit.disabled) return;
    status.textContent='';
    const data=new FormData(form);
    for (const key of ['title','content']) {
      if (!data.get(key).trim()) return warn('제목과 내용을 입력해 주세요.',key);
    }
    if (!contacts.some(key=>data.get(key).trim()))
      return warn('이름, 전화번호, 휴대폰 번호, 이메일 중 하나 이상 입력해 주세요.','name');
    for (const key of numbers) {
      const digits=data.get(key).replace(/\D/g,'');
      if (digits && !/^\d{8,11}$/.test(digits))
        return warn('전화번호와 휴대폰 번호는 숫자 8~11자리로 입력해 주세요.',key);
      data.set(key,formatNumber(digits));
    }
    const file=data.get('attachment');
    if (!file?.name) data.delete('attachment');
    else if (file.size>10*1024*1024 || !/\.(pdf|jpe?g|png)$/i.test(file.name))
      return warn('10MB 이하의 PDF, JPG, PNG 파일 1개를 선택해 주세요.','attachment');
    submit.disabled=true;
    submit.textContent='전송 중…';
    try {
      const response=await fetch(form.action,{method:'POST',body:data});
      const result=await response.json();
      if (!response.ok || !result.ok) return warn(result.error||'문의 전송에 실패했습니다.');
      form.reset();
      document.getElementById('inquiry-success').showModal();
    } catch {
      warn('전송 결과를 확인할 수 없습니다. 홈페이지 하단 이메일로 문의해 주세요.');
    } finally {
      submit.disabled=false;
      submit.textContent='문의 보내기';
    }
  });
})();
