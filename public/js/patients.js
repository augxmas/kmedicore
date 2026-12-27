const PatientUI = (() => {
  const fields = [
    ['name','고객명'],['email','이메일','email'],['mobile','모바일','tel'],['phone','전화번호','tel'],
    ['gender','성별'],['nationality','국적'],['birth_ymd','생년월일'],['pronunciation_ko','한글 발음'],
    ['user_id','환자 ID'],['hospital_patient_id','병원 환자번호'],['sns','SNS'],['address','주소'],
    ['postal_code','우편번호'],['job','직업'],['company','회사'],['customer_note','메모'],
    ['campaign_id','캠페인'],['visited_at','방문일','datetime-local'],['doctor_id','의사'],
    ['manager_id','담당자'],['recruiter_id','유치기관'],['referrer_name','추천인'],['referrer_email','추천인 이메일','email'],
    ['visit_type','시술여부'],['treated_at','시술일시','datetime-local'],['treatment_amount','금액(원)','number'],
    ['treatment_discount_rate','할인율(%)','number'],['payment_amount','결제금액(원)','number'],['payment_method','결제수단']
  ];
  const mapping = {any_treated:'visit_type',doctor_name:'doctor_id',manager_name:'manager_id',
    campaign_name:'campaign_id',recruiter_name:'recruiter_id',treated_amount:'treatment_amount',
    payment_amount_sum:'treatment_amount',referrer:'referrer_name'};
  function button(text,click,style='btn btn-outline btn-sm') {
    const b=document.createElement('button');
    b.type='button'; b.className=style; b.textContent=text;
    b.onclick=()=>Promise.resolve(click()).catch(e=>alert(e.message));
    return b;
  }
  async function api(path,method='GET',body) {
    const res=await fetch('/api/patients/'+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await res.json();
    if (!res.ok || !data.ok) throw Error(data.error||'요청을 처리하지 못했습니다.');
    return data;
  }
  function refresh() {
    byNameGrid?.load();
    customerGrid?.load();
    svCustomersGrid?.load();
  }
  function conversion(row) {
    if (row.matched_id) return button('캠페인 환자',()=>open('visit',row.matched_id));
    if (row.direct_id) return button('전환 환자',()=>open('direct',row.direct_id));
    const visit=row.visit_id;
    if (visit) return button('캠페인 환자',()=>open('visit',visit));
    return button('환자 전환',async()=>{
      const name=row.name||prompt('환자로 등록할 이름을 입력하세요.');
      if (!name?.trim() || !confirm(name+' ('+row.email+') 님을 캠페인 없이 환자로 등록할까요?')) return;
      const saved=await api('convert','POST',{submission_id:row.submission_id,name});
      refresh();
      await open('direct',saved.id);
    },'btn btn-primary btn-sm');
  }
  function actionColumns(checkResponses=false) {
    const actions = [
      ['_manage','환자정보','입력·수정', open],
      ['_request','문진 요청','문진 요청', requestSurvey],
      ['_history','문진 응답','응답 보기', viewResponses],
    ];
    return actions.map(([key,label,text,action])=>({
      key,label,width:'116px',align:'center',
      render:(_,row)=>{
        if (row._subtotal) return '';
        const kind=row.kind||'visit';
        if (key==='_request' && kind==='direct') return '—';
        const control=button(text,()=>action(kind,row.visit_id??row.id),
          key==='_manage'?'btn btn-primary btn-sm':'btn btn-outline btn-sm');
        if (checkResponses && key==='_history' && Number(row.has_survey_response)!==1) {
          control.disabled=true;
          control.title='완료된 문진이 없습니다.';
        }
        return control;
      }
    }));
  }

  function surveyDialog(title) {
    const modal=document.createElement('dialog');
    modal.className='patient-dialog survey-action-dialog';
    modal.setAttribute('aria-label',title);
    modal.innerHTML=`<form method="dialog">
      <header><strong></strong><button class="btn btn-ghost" aria-label="닫기">✕</button></header>
      <main></main>
      <footer><span role="status"></span><button class="btn btn-outline">닫기</button></footer>
    </form>`;
    modal.querySelector('strong').textContent=title;
    modal.onclose=()=>modal.remove();
    document.body.append(modal);
    return modal;
  }

  async function viewResponses(kind,id) {
    const {links}=await api(kind+'/'+id);
    if (!links.length) return alert('연결된 문진 응답이 없습니다.');
    const show=link=>openSvCustomer(encodeURIComponent(link.email));
    if (links.length===1) return show(links[0]);
    const modal=surveyDialog('문진 응답');
    for (const link of links) modal.querySelector('main').append(button(link.email,()=>{
      modal.close();
      show(link);
    }));
    modal.showModal();
  }

  function confirmSurveyRequest(email,title) {
    const modal=surveyDialog('문진 요청 확인');
    modal.classList.add('survey-confirm');
    const main=modal.querySelector('main');
    main.innerHTML=`<strong>문진 요청 메일을 발송할까요?</strong>
      <dl><dt>수신자</dt><dd></dd><dt>문진명</dt><dd></dd></dl>`;
    const [recipient,survey]=main.querySelectorAll('dd');
    recipient.textContent=email;
    survey.textContent=title;
    const cancel=modal.querySelector('footer button');
    cancel.textContent='취소';
    cancel.autofocus=true;
    modal.addEventListener('keydown',event=>{
      if (event.key==='Escape') {
        event.preventDefault();
        event.stopPropagation();
        modal.close();
      }
    });
    modal.querySelector('footer').append(button('발송',()=>modal.close('send'),'btn btn-primary'));
    return new Promise(resolve=>{
      modal.addEventListener('close',()=>resolve(modal.returnValue==='send'),{once:true});
      modal.showModal();
    });
  }

  async function requestSurvey(kind,id) {
    const path=kind+'/'+id;
    const {data,surveys}=await api(path);
    const email=(data.email||'').trim();
    const modal=surveyDialog('문진 요청');
    const main=modal.querySelector('main'), info=modal.querySelector('[role=status]');
    const recipient=document.createElement('div');
    recipient.textContent=[data.name,email].filter(Boolean).join(' · ')||'수신자 정보 없음';
    main.append('수신자',recipient);
    const select=document.createElement('select');
    select.setAttribute('aria-label','요청할 문진');
    select.add(new Option('문진 선택',''));
    for (const s of surveys) select.add(new Option(s.title,s.id));
    select.disabled=!email || !surveys.length;
    main.append('요청할 문진',select);
    if (!email) info.textContent='환자정보에서 이메일을 먼저 저장하세요.';
    else if (!surveys.length) info.textContent='이메일 인증을 사용하는 활성 문진이 없습니다.';
    const send=button('요청 메일 발송',async()=>{
      const surveyId=select.value;
      if (!surveyId || send.disabled || !await confirmSurveyRequest(email,select.selectedOptions[0].text)) return;
      select.disabled=send.disabled=true;
      try {
        await api(path+'/request','POST',{survey_id:surveyId,email});
        info.textContent='문진 요청 메일을 발송했습니다.';
      } catch(e) { info.textContent=e.message;select.disabled=send.disabled=false; }
    },'btn btn-primary');
    select.onchange=()=>send.disabled=!select.value;
    send.disabled=true;
    modal.querySelector('footer').append(send);
    modal.showModal();
    select.focus();
  }

  function columns() {
    const defs=[
      ['name','고객명',170],['any_treated','시술여부',100],['treated_at','시술일시',175],
      ['doctor_name','의사(최근)',120],['manager_name','담당자(최근)',130],['visited_at','방문일',175],
      ['campaign_name','캠페인',200],['recruiter_name','유치기관',150],['treated_amount','금액(원)',135],
      ['treatment_discount_rate','할인율(%)',110],['payment_amount_sum','결제금액',135],
      ['payment_method','결제수단',120],['user_id','환자 ID',125],['hospital_patient_id','병원 환자번호',140],
      ['customer_note','메모',180],['nationality','국적',140],['birth_ymd','생년월일',130],
      ['referrer','추천인',180],['email','이메일',210],['mobile','모바일',160],['sns','SNS',140]
    ];
    return [...actionColumns(true),
      ...defs.map(([key,label,width])=>{
        const money=['payment_amount_sum','treated_amount'].includes(key);
        return {key,label,width:width+'px',align:money?'right':'left',sortType:money?'number':undefined,
          render:(v,r)=>{
            if (r._subtotal) {
              const text=document.createElement('strong');
              text.textContent=key==='name'?r.name:key==='treated_amount'?Number(v).toLocaleString('ko-KR'):'';
              return text;
            }
            if (key==='any_treated') v=Number(v)?'Y':'N';
            if (key==='referrer') v=[r.referrer_name,r.referrer_email].filter(Boolean).join(' · ');
            if (key==='name' && r.pronunciation_ko) v=[v,r.pronunciation_ko].filter(Boolean).join(' · ');
            if (key==='nationality' && v) v=SurveyChoices.display('nationality',v,'ko');
            if (key==='birth_ymd') v=v||r.birth_ym;
            if (key==='campaign_name' && r.campaign_id) v=v+' ('+r.campaign_id+')';
            if (key==='treatment_discount_rate') v=v??r.campaign_discount_rate;
            if (key.endsWith('_at') && v) v=String(v).replace('T',' ').slice(0,16);
            if (money && v!=null) v=Number(v).toLocaleString('ko-KR');
            const cell=button(v==null||v===''?'+ 입력':String(v),()=>open(r.kind,r.visit_id,mapping[key]||key),'patient-cell');
            cell.title=label+' · '+cell.textContent+' 수정';
            cell.setAttribute('aria-label',cell.title);
            return cell;
          }};
      })];
  }
  const visitFields=[...fields,['channel','채널'],['nickname','닉네임']];
  const treatment=['visit_type','treated_at','treatment_amount','treatment_discount_rate','payment_amount','payment_method'];
  function campaignColumns(columns,hospital) {
    if (!hospital) return columns;
    const grouped=new Set(['campaign_id',...treatment]);
    const singleFields=new Set(visitFields.map(([key])=>key).filter(key=>!grouped.has(key)));
    return columns.flatMap(col=>col.key==='referrer' ? [
      {key:'referrer_name',label:'추천인 이름',width:'130px'},
      {key:'referrer_email',label:'추천인 이메일',width:'210px'}
    ] : [col]).map(col=>{
      const key=mapping[col.key]||col.key;
      if (!singleFields.has(key)) return col;
      return {...col,render:(value,row)=>{
        if (row._subtotal) return '';
        let text=value;
        if (key==='nationality' && value) text=SurveyChoices.display(key,value,'ko')||value;
        if (key==='gender') text=({M:'남',F:'여',O:'기타'})[value]||value;
        if (key==='birth_ymd') text=formatBirthYmd(value||row.birth_ym);
        if (key==='mobile' && value) text=surveyContactNumber(value);
        if (key==='visited_at' && value) text=String(value).replace('T',' ').slice(0,16);
        if (key==='name' && value && row.pronunciation_ko) text=value+' ('+row.pronunciation_ko+')';
        const cell=button(text==null||text===''?'+ 입력':String(text),()=>open('visit',row.id,key,true),'patient-cell');
        cell.title=col.label+' · '+cell.textContent;
        cell.setAttribute('aria-label',cell.title);
        return cell;
      }};
    });
  }
  async function open(kind,id,focus='name',single=false) {
    const path=kind+'/'+id;
    const {data,options}=await api(path);
    const modal=document.createElement('dialog');
    modal.className='patient-dialog patient-edit-dialog';
    modal.setAttribute('aria-label','환자정보 입력·수정');
    modal.innerHTML=`<form>
      <header><strong>환자정보 입력·수정</strong><button type="button" class="btn btn-ghost" aria-label="닫기">✕</button></header>
      <main><div class="patient-fields"></div></main>
      <footer><span role="status"></span><button class="btn btn-outline" type="button">취소</button>
      <button class="btn btn-primary" type="submit">저장</button></footer></form>`;
    const form=modal.querySelector('form'), area=form.querySelector('.patient-fields'), info=form.querySelector('[role=status]');
    const controls={}, initial={};
    const visibleFields=single?visitFields.filter(([key])=>key===focus):fields;
    if (single) {
      modal.classList.add('patient-single');
      const title=visibleFields[0][1]+' 입력·수정';
      form.querySelector('header strong').textContent=title;
      modal.setAttribute('aria-label',title);
    }
    form.querySelectorAll('header button, footer button[type=button]').forEach(b=>b.onclick=()=>modal.close());
    modal.onclose=()=>modal.remove();
    const campaignRate=id=>options.campaign_id.find(c=>String(c.id)===String(id))?.discount_rate??'';
    const useCampaignRate=!single && kind!=='direct' && (data.treatment_discount_rate==null || data.treatment_discount_rate==='');
    if (useCampaignRate) data.treatment_discount_rate=campaignRate(data.campaign_id);
    const selectList=items=>items.map(([id,name])=>({id,name}));
    options.visit_type=selectList([['lead','미시술'],['treated','시술']]);
    options.gender=selectList([['M','남'],['F','여'],['O','기타']]);
    options.nationality=SurveyChoices.countries.map(id=>({id,name:SurveyChoices.display('nationality',id,'ko')})).sort((a,b)=>a.name.localeCompare(b.name,'ko'));
    for (const [key,title,type='text'] of visibleFields) {
      if (!single && ['name','campaign_id','visit_type'].includes(key)) {
        const h=document.createElement('h3');
        h.textContent=key==='name'?'기본 정보':key==='campaign_id'?'방문 및 담당 정보':'시술 및 결제';
        area.append(h);
      }
      const label=document.createElement('label');
      label.textContent=title;
      const el=controls[key]=document.createElement(options[key]?'select':key==='customer_note'?'textarea':'input');
      let value=String(data[key]??'');
      if (options[key]) {
        if (key!=='visit_type') el.add(new Option('선택 안 함',''));
        if (key==='visit_type' && value!=='treated') value='lead';
        if (key==='campaign_id' && kind==='direct') {
          el.options[0].text='문진 전환 (캠페인 없음)'; el.disabled=true;
        } else for (const item of options[key]) el.add(new Option(item.name+(key==='campaign_id'?' ('+item.id+')':''),item.id));
        if (value && !Array.from(el.options).some(o=>o.value===value)) el.add(new Option(value,value));
      } else if (el.tagName==='INPUT') {
        el.type=type;
        if (single && key==='birth_ymd') {
          el.type='date';
          value=value.replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3');
        }
        if (type==='datetime-local') value=value.replace(' ','T').slice(0,16);
        if (type==='number') {el.min=0;el.step='any';}
        if (key==='treatment_discount_rate') el.max=100;
        if (key==='payment_amount') {el.readOnly=true;el.title='금액과 할인율로 자동 계산됩니다.';}
      }
      el.name=key;el.value=value;initial[key]=el.value;
      el.required=['name','visited_at'].includes(key);
      label.append(el);area.append(label);
    }
    function calculate() {
      const active=controls.visit_type.value==='treated';
      for (const key of treatment.slice(1)) controls[key].disabled=!active;
      controls.payment_amount.value=active?Math.round(Number(controls.treatment_amount.value)*(100-Number(controls.treatment_discount_rate.value))/100):'';
    }
    if (useCampaignRate) {
      let manual=false;
      controls.campaign_id.onchange=()=>{
        if (manual) return;
        controls.treatment_discount_rate.value=campaignRate(controls.campaign_id.value);
        calculate();
      };
      controls.treatment_discount_rate.addEventListener('input',()=>{manual=true;});
    }
    if (!single) {
      controls.visit_type.onchange=controls.treatment_amount.oninput=controls.treatment_discount_rate.oninput=calculate;
      calculate();
      initial.payment_amount=controls.payment_amount.value;
    }
    form.onsubmit=async e=>{
      e.preventDefault();
      const changes={};
      for (const [key,el] of Object.entries(controls)) if (!el.disabled && initial[key]!==el.value) changes[key]=el.value;
      if (!Object.keys(changes).length) {modal.close();return;}
      if (single && changes.birth_ymd) changes.birth_ymd=changes.birth_ymd.replace(/-/g,'');
      if (!single && treatment.some(k=>k in changes)) for (const key of treatment) changes[key]=controls[key].value;
      const save=form.querySelector('[type=submit]');
      save.disabled=true;
      try {
        await api(path,'PUT',changes);
        modal.close();
        refresh();
        if (kind==='visit' && ('user_id' in changes || 'campaign_id' in changes)) {
          grid?.load();
          if (currentDashTab==='customers') customerDashboard();
        }
      }
      catch(e){info.textContent=e.message;save.disabled=false;}
    };
    document.body.append(modal);
    modal.showModal();
    const target=controls[focus];
    if (target?.disabled && target===controls.campaign_id) {
      info.textContent='문진 전환 환자는 캠페인에 귀속되지 않습니다.';
      controls.visited_at.focus();
    } else (target?.disabled?controls.visit_type:target)?.focus();
  }
  return {columns,campaignColumns,actionColumns,conversion,open,button};
})();
