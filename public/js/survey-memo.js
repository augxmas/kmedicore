// Shared by the form editor, saved previews and public surveys, including older language packs.
const SurveyMemo = (() => {
  const copy = {
    ko: ['메모', '가족력, 병력, 복용중인 약 등 의료진에 알면 도움이 될만한 사항을 적어주시기 바랍니다.'],
    th: ['หมายเหตุ', 'โปรดระบุข้อมูลที่เป็นประโยชน์ต่อทีมแพทย์ เช่น ประวัติการเจ็บป่วยในครอบครัว ประวัติการเจ็บป่วยของคุณ และยาที่กำลังใช้อยู่'],
    vi: ['Ghi chú', 'Vui lòng ghi những thông tin hữu ích cho nhân viên y tế như tiền sử bệnh gia đình, tiền sử bệnh của bạn và các loại thuốc đang dùng.'],
    ar: ['ملاحظات', 'يرجى ذكر أي معلومات قد تفيد الفريق الطبي، مثل التاريخ المرضي للعائلة وتاريخك المرضي والأدوية التي تتناولها حاليًا.'],
    en: ['Notes', 'Please share anything that may help your care team, such as your family medical history, your own medical history, or medications you currently take.'],
    zh: ['备注', '请填写有助于医护人员了解您情况的信息，例如家族病史、个人病史和目前正在服用的药物。'],
    ja: ['メモ', 'ご家族の病歴、ご自身の既往歴、現在服用中のお薬など、医療スタッフに伝えておきたいことをご記入ください。'],
  };

  function localize(container, lang) {
    const [label, placeholder] = copy[lang] || copy.ko;
    container.lang = lang;
    container.dir = lang === 'ar' ? 'rtl' : 'ltr';
    container.querySelector('span').textContent = label;
    container.querySelector('textarea').placeholder = placeholder;
  }

  function preview(lang) {
    const label = document.createElement('label');
    label.className = 'survey-memo';
    label.style.cssText = 'display:block;margin:16px 0;font-weight:600';
    label.innerHTML = '<span></span><textarea class="form-control" disabled rows="4" style="display:block;width:100%;margin-top:8px;background:#fafafa"></textarea>';
    localize(label, lang);
    return label.outerHTML;
  }

  return { localize, preview };
})();
