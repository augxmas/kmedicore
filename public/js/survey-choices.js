// Shared by the public form, dashboard previews and submission validator.
const SurveyChoices = (() => {
  const genders = ['M','F','O'];
  // ISO 3166-1 alpha-2. Only these values may be submitted, regardless of locale.
  const countries = `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ
BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR
CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ
MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF
PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI
SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR
TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/);
  const labels = {
    ko:['남','여','기타','국가명 또는 국가코드 검색','검색 결과가 없습니다.','목록에서 국가를 선택하세요.'],
    en:['Male','Female','Other','Search by country or code','No results','Select a country from the list.'],
    th:['ชาย','หญิง','อื่น ๆ','ค้นหาชื่อหรือรหัสประเทศ','ไม่พบผลลัพธ์','เลือกประเทศจากรายการ'],
    vi:['Nam','Nữ','Khác','Tìm tên hoặc mã quốc gia','Không có kết quả','Chọn quốc gia trong danh sách.'],
    ar:['ذكر','أنثى','أخرى','ابحث باسم الدولة أو رمزها','لا توجد نتائج','اختر دولة من القائمة.'],
    zh:['男','女','其他','搜索国家名称或代码','未找到结果','请从列表中选择国家。'],
    ja:['男性','女性','その他','国名または国コードで検索','検索結果がありません','一覧から国を選択してください。']
  };
  const aliases = {KR:['한국','대한민국','Republic of Korea','Korea'],US:['미국','미합중국','USA'],GB:['영국','UK'],VN:['Viet Nam']};
  const names = new Map();
  function countryName(code,lang) {
    if (!names.has(lang)) names.set(lang,new Intl.DisplayNames([lang,'en'],{type:'region'}));
    return names.get(lang).of(code);
  }
  function normalize(text) {
    return String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\s+/g,'');
  }
  function genderCode(value) {
    const code = String(value || '').trim().toUpperCase();
    if (genders.includes(code)) return code;
    if (code === '남성') return 'M';
    if (code === '여성') return 'F';
    return genders.find((g,i) => Object.values(labels).some(row => normalize(row[i]) === normalize(value))) || '';
  }
  function countryCode(value) {
    const code = String(value || '').trim().toUpperCase();
    if (!code || countries.includes(code)) return code;
    return countries.find(c => [...(aliases[c] || []),countryName(c,'ko'),countryName(c,'en')].some(name => normalize(name) === normalize(code))) || '';
  }
  function display(field,value,lang='ko') {
    if (field === 'gender') {
      const i = genders.indexOf(genderCode(value));
      return i < 0 ? value : labels[lang][i];
    }
    const code = countryCode(value);
    return code ? countryName(code,lang) + ' (' + code + ')' : value;
  }

  function mount(container,field,lang,initial='',preview=false) {
    const words = labels[lang] || labels.en;
    container.replaceChildren();
    container.className = 'sv-choice';
    if (field === 'gender') {
      const code = genderCode(initial);
      container.setAttribute('role','radiogroup');
      genders.forEach((g,i) => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = preview ? 'preview_gender' : 'pi_gender';
        input.value = g;
        input.checked = g === code;
        input.disabled = preview;
        label.append(input,words[i]);
        container.appendChild(label);
      });
      return;
    }
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'form-control';
    search.placeholder = words[3];
    search.setAttribute('aria-label',words[3]);
    search.autocomplete = 'off';
    container.appendChild(search);
    if (preview) { search.disabled = true; return; }

    const selected = document.createElement('input');
    selected.type = 'hidden';
    selected.name = 'pi_nationality';
    const list = document.createElement('div');
    list.id = 'sfCountryList';
    list.hidden = true;
    list.setAttribute('role','listbox');
    list.setAttribute('aria-label',words[3]);
    search.setAttribute('role','combobox');
    search.setAttribute('aria-autocomplete','list');
    search.setAttribute('aria-controls',list.id);
    search.setAttribute('aria-expanded','false');
    container.append(selected,list);
    const rows = countries.map(code => ({
      code, label:display(field,code,lang),
      terms:[code,countryName(code,lang),countryName(code,'ko'),countryName(code,'en'),...(aliases[code] || [])].map(normalize)
    })).sort((a,b) => a.label.localeCompare(b.label,lang));
    let matches = [], active = -1;
    function close() {
      list.hidden = true;
      search.setAttribute('aria-expanded','false');
      search.removeAttribute('aria-activedescendant');
      active = -1;
    }
    function choose(row) {
      selected.value = row.code;
      search.value = row.label;
      selected.dispatchEvent(new Event('change',{bubbles:true}));
      search.setCustomValidity('');
      close();
    }
    function highlight(index) {
      if (!matches.length) return;
      if (active >= 0) list.children[active].setAttribute('aria-selected','false');
      active = (index+matches.length) % matches.length;
      const option = list.children[active];
      option.setAttribute('aria-selected','true');
      search.setAttribute('aria-activedescendant',option.id);
      option.scrollIntoView({block:'nearest'});
    }
    function open() {
      const term = selected.value ? '' : normalize(search.value);
      matches = rows.filter(row => row.terms.some(text => text.includes(term)));
      if (term) matches.sort((a,b) => Number(b.terms.includes(term))-Number(a.terms.includes(term)));
      list.replaceChildren();
      active = -1;
      search.removeAttribute('aria-activedescendant');
      for (const row of matches) {
        const option = document.createElement('div');
        option.id = 'country-' + row.code;
        option.setAttribute('role','option');
        option.textContent = row.label;
        option.onmousedown = event => event.preventDefault();
        option.onclick = () => choose(row);
        list.appendChild(option);
      }
      if (!matches.length) list.textContent = words[4];
      list.hidden = false;
      list.scrollTop = 0;
      search.setAttribute('aria-expanded','true');
    }
    const code = countryCode(initial);
    if (code) choose(rows.find(row => row.code === code));
    search.oninput = () => {
      if (selected.value) {
        selected.value = '';
        selected.dispatchEvent(new Event('change',{bubbles:true}));
      }
      search.setCustomValidity(search.value.trim() ? words[5] : '');
      open();
    };
    search.onfocus = () => { if (selected.value) search.select(); open(); };
    search.onclick = () => { if (list.hidden) open(); };
    search.onblur = close;
    search.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === 'Escape') { close(); return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (list.hidden) open();
        highlight(event.key === 'ArrowDown' ? active+1 : active < 0 ? matches.length-1 : active-1);
      } else if (event.key === 'Enter' && !list.hidden) {
        event.preventDefault();
        if (matches.length) choose(matches[Math.max(0,active)]);
      }
    };
  }
  // Older surveys may store either phone field before nationality.
  function orderFields(fields) {
    const ordered = [...new Set(fields)];
    const country = ordered.indexOf('nationality');
    const phone = ordered.findIndex(key => key === 'phone' || key === 'mobile');
    if (phone >= 0 && country > phone) {
      ordered.splice(country, 1);
      ordered.splice(phone, 0, 'nationality');
    }
    return ordered;
  }
  // Accept a pasted international number only if it uses the selected calling code.
  function localPhone(value, prefix) {
    const text = value.trim();
    if (!prefix || !text) return text;
    const normalized = text.replace(/^00/, '+');
    const local = normalized.startsWith(prefix) ? normalized.slice(prefix.length).trim() : normalized;
    if (/[+＋]/.test(local) || /^00/.test(local)) return null;
    return local;
  }
  return {countries,genders,genderCode,countryCode,display,mount,orderFields,localPhone};
})();
if (typeof module !== 'undefined') module.exports = SurveyChoices;
