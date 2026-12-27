// Changes stay in the dialog until Apply.
function configureSupervisorColumns({ labels, fields = [], defaults, storageKey, getColumns, apply, statuses, controls = {} }) {
  const byId = id => document.getElementById(id);
  const overlay = byId('columnOverlay');
  const list = byId('columnList');
  const filters = byId('dynamicFilters');
  const initial = new Set(fields.filter(f => Number(f.searchable)).map(f => f.field_key));
  initial.add('status');
  if (storageKey === 'agencyGridColumns') initial.add('company_name');
  const searchable = col => col.key !== 'actions' && (col.searchable ?? initial.has(col.key));

  function renderFilters(cols) {
    const values = new Map([...filters.querySelectorAll('[data-filter]')].map(el => [el.dataset.filter, el.value]));
    filters.replaceChildren();
    for (const { key, title, type, choices } of cols.filter(searchable).flatMap(c => controls[c.key] || [c])) {
      const options = choices || (key === 'status' ? statuses
        : key === 'biz_cert' ? { yes: '첨부', no: '미첨부' }
        : key.endsWith('_consent') ? { 1: '동의', 0: '미동의' } : null);
      const field = document.createElement('div');
      field.className = 'field filter-field';
      const label = document.createElement('label');
      label.textContent = title || labels[key];
      const input = document.createElement(options ? 'select' : 'input');
      if (options) {
        input.add(new Option('전체', ''));
        Object.entries(options).forEach(([value, text]) => input.add(new Option(text, value)));
      } else if (type) input.type = type;
      else if (key.endsWith('_at') || key.endsWith('_date')) input.type = 'date';
      else if (key.endsWith('_count')) { input.type = 'number'; input.min = '0'; }
      else input.placeholder = label.textContent + ' 검색';
      input.id = label.htmlFor = 'filter-' + key;
      input.dataset.filter = key;
      input.value = values.get(key) || '';
      field.append(label, input);
      filters.append(field);
    }
  }

  let draft, boundary;
  function refreshFreezeRange() {
    let inRange = Boolean(boundary);
    for (const row of list.children) {
      const checkbox = row.querySelector('[data-frozen]');
      checkbox.disabled = !row.querySelector('[data-visible]').checked;
      checkbox.checked = inRange && !checkbox.disabled;
      if (row === boundary) inRange = false;
    }
  }
  list.onchange = e => {
    const row = e.target.closest('.column-row');
    if (e.target.matches('[data-frozen]')) {
      boundary = e.target.checked ? row : row.previousElementSibling;
    }
    if (e.target.matches('[data-visible]') && row === boundary && !e.target.checked) {
      boundary = row.previousElementSibling;
    }
    refreshFreezeRange();
  };
  function render(cols) {
    draft = cols;
    list.innerHTML = cols.map(({ key, visible, align, frozen }, i) => `
      <div class="column-row" draggable="true" data-index="${i}">
        <span class="drag" title="드래그하여 순서 변경">☰</span><b>${labels[key]}</b>
        <label><input type="checkbox" data-visible ${visible !== false ? 'checked' : ''}> 보이기</label>
        <label><input type="checkbox" data-searchable ${searchable(cols[i]) ? 'checked' : ''}
          ${key === 'actions' ? 'disabled' : ''}> 조회조건</label>
        <span class="align-options">${['left','center','right'].map((a,j) =>
          `<label><input type="radio" name="align-${i}" value="${a}" ${align === a ? 'checked' : ''}> ${['좌','가운데','우'][j]}</label>`).join('')}</span>
        <label><input type="checkbox" data-frozen ${frozen ? 'checked' : ''}> 틀고정</label>
      </div>`).join('');
    boundary = [...list.children].reverse().find(row =>
      row.querySelector('[data-frozen]').checked && row.querySelector('[data-visible]').checked);
    refreshFreezeRange();
    list.scrollTop = 0;
  }
  let dragged;
  list.ondragstart = e => {
    dragged = e.target.closest('.column-row');
    if (dragged) {
      e.dataTransfer.setData('text/plain', dragged.dataset.index);
      dragged.classList.add('dragging');
    }
  };
  list.ondragend = () => { dragged?.classList.remove('dragging'); dragged = null; };
  list.ondragover = e => {
    e.preventDefault();
    const row = e.target.closest('.column-row');
    if (!dragged || !row || dragged === row) return;
    const box = row.getBoundingClientRect();
    list.insertBefore(dragged, e.clientY > box.top + box.height / 2 ? row.nextSibling : row);
    refreshFreezeRange();
  };
  byId('columnBtn').onclick = () => {
    render(getColumns());
    openModal('columnOverlay');
    list.focus();
  };
  overlay.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModal(overlay);
      byId('columnBtn').focus();
    }
  });
  byId('columnResetBtn').onclick = () => render(defaults());
  byId('columnSaveBtn').onclick = () => {
    const cols = [...list.children].map(row => {
      const visible = row.querySelector('[data-visible]').checked;
      return {
        key: draft[row.dataset.index].key, visible,
        searchable: row.querySelector('[data-searchable]').checked,
        frozen: visible && row.querySelector('[data-frozen]').checked,
        align: row.querySelector('input[type=radio]:checked')?.value || 'left'
      };
    });
    localStorage.setItem(storageKey, JSON.stringify(cols));
    renderFilters(cols);
    closeModal(overlay);
    apply(cols).catch(e => MxAlert.error(e.message));
  };
  renderFilters(getColumns());
  filters.parentElement.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && e.target.matches('input')) byId('searchBtn').click();
  });
  return renderFilters;
}

function supervisorGridQuery() {
  const params = new URLSearchParams({ size: '100' });
  document.querySelectorAll('#dynamicFilters [data-filter]').forEach(el => {
    if (el.value.trim()) params.set(el.dataset.filter, el.value.trim());
  });
  return params;
}
