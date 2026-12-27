const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r/g, '');
const [, ...sections] = read('../intro.md').split(/^## /m);
// Each entry corresponds to one tile in the 4 × 2 illustration sheet.
const guides = [
  ['overview','개요','지구를 돌며 병원으로 향하는 항공기','해외에서 시작한 상담을 귀국 후에도 이어갑니다.',
    ['해외 홍보','다국어 상담','예약·내원','사후 관리']],
  ['roles','역할과 책임','환자 정보를 함께 검토하는 대행사와 의료진','환자의 질문에 누가 답할까요?',
    ['대행사 · 문의 접수','병원 담당자 · 상담 배정','의사 · 의학적 답변']],
  ['structure','애플리케이션 구조','병원과 연결된 컴퓨터와 스마트폰','하나의 플랫폼에서 역할에 따라 다른 화면을 사용합니다.',
    ['환자용 홈페이지','대행사 업무 화면','병원별 CRM','운영자 화면']],
  ['features','기능','환자 정보와 예약 일정이 보이는 모니터','환자 기록을 중심으로 진료 전후의 업무를 연결합니다.',
    ['사전 문진 확인','의사 배정','예약 확정','방문 기록']],
  ['ai','특징','스마트폰 위에 마주 보는 두 언어의 말풍선','환자와 의료진이 각자의 언어로 대화합니다.',
    ['환자의 모국어','AI 번역','의료진의 한국어']],
  ['finance','환자 진료비 기록과 유치기관별 정산','진료비 영수증과 계산기','유치 수수료 예정액 계산 예시',
    ['정산 대상 진료비 300만 원','수수료율 10%','예정액 30만 원']],
  ['marketing','마케팅','광고 확성기와 성과 그래프','채널별 환자 전환율 비교 예시',[]],
  ['process','업무 흐름','비행기와 병원, 집을 잇는 이동 경로','대행사 지정부터 환자 귀국 후까지의 업무 순서입니다.',
    ['지정·수락','캠페인','상담·예약','내원·진료','귀국 후 상담']]
];
if (sections.length !== guides.length) throw Error('Check intro.md section names and navigation');
function illustration([id,,alt,caption,steps]) {
  const separator = {structure:'', ai:'↔', finance:['×','=']}[id] ?? '→';
  const diagram = id === 'marketing'
    ? [['Instagram',1000,150],['LINE',300,90]].map(([name,total,patients])=>{
        const rate = patients / total * 100;
        return `<div class="conversion"><b>${name}</b> 유입 ${total.toLocaleString('ko-KR')}건 중 환자 전환 ${patients}건
          <div><meter min="0" max="100" value="${rate}" aria-label="${name} 전환율"></meter> ${rate}%</div></div>`;
      }).join('')+'<span>가상 데이터를 별도로 집계한 예시입니다.</span>'
    : '<div class="diagram">'+steps.map((label,i)=>{
        const sign = Array.isArray(separator) ? separator[i-1] : separator;
        return (i && sign ? '<b>'+sign+'</b>' : '')+'<span>'+label+'</span>';
      }).join('')+'</div>';
  return `<figure class="guide-figure"><div class="guide-art" role="img" aria-label="${alt}"></div>
    <figcaption><strong>${caption}</strong>${diagram}</figcaption></figure>`;
}
function inline(s) {
  return s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/`([^`]+)`/g,'<code>$1</code>');
}
// Only the block types used in intro.md. Never insert raw Markdown as HTML.
function render(block) {
  const rows = block.trim().split('\n');
  const first = rows[0];
  if (first === '```text') return '<pre>'+inline(rows.slice(1,-1).join('\n'))+'</pre>';
  if (first === '```mermaid') {
    const labels = new Map([...block.matchAll(/(\w+)[\[{]"(.+?)"[\]}]/g)].map(m=>[m[1],m[2]]));
    const steps = rows.slice(2,-1).map(line => {
      const [,from,branch,to] = line.trim().match(/^(\w+).*?-->(?:\|(.+?)\|)? (\w+)/);
      return '<li>'+inline(labels.get(from))+' → '+(branch ? '<b>'+inline(branch)+'</b> ' : '')+inline(labels.get(to))+'</li>';
    });
    return '<ul class="flow">'+steps.join('')+'</ul>';
  }
  if (first.startsWith('|')) {
    const row = (s,t) => '<tr>'+s.split('|').slice(1,-1).map(v=>'<'+t+'>'+inline(v.trim())+'</'+t+'>').join('')+'</tr>';
    return '<div class="scroll"><table><thead>'+row(first,'th')+'</thead><tbody>'+rows.slice(2).map(s=>row(s,'td')).join('')+'</tbody></table></div>';
  }
  if (/^(- |\d+\. )/.test(first)) {
    const tag = first.startsWith('-') ? 'ul' : 'ol';
    return '<'+tag+'>'+rows.map(r=>'<li>'+inline(r.replace(/^(- |\d+\. )/,''))+'</li>').join('')+'</'+tag+'>';
  }
  return rows.map(r=>r.startsWith('#### ') ? '<h4>'+inline(r.slice(5))+'</h4>' :
    r.startsWith('### ') ? '<h3>'+inline(r.slice(4))+'</h3>' : '<p>'+inline(r)+'</p>').join('\n');
}
const content = sections.map((s,i)=>{
  const [title,...body] = s.trim().split('\n');
  const [id,expected] = guides[i];
  if (title !== expected) throw Error('Check guide illustration for '+title);
  const position = (i%4)*100/3+'% '+(i<4 ? '0%' : '100%');
  return '<details id="'+id+'" style="--tile:'+position+'"><summary><i class="guide-art" aria-hidden="true"></i><span>0'+(i+1)+'</span>'+inline(title)+'</summary><article>'+
    illustration(guides[i])+
    body.join('\n').trim().split(/\n\s*\n/)
      .filter(block => id !== 'structure' || !block.startsWith('```text\nKmedicare 병원 CRM 플랫폼\n'))
      .map(render).join('\n')+'</article></details>';
}).join('\n');
const html = read('template.html').replace('<!-- GUIDE -->',()=>content);
fs.mkdirSync(path.join(__dirname,'site'),{recursive:true});
for (const asset of ['global-care.jpg','patient-journey.jpg','guide-art.jpg']) {
  fs.copyFileSync(path.join(__dirname,'../public',asset),path.join(__dirname,'site',asset));
}
fs.writeFileSync(path.join(__dirname,'site/index.html'),html);
