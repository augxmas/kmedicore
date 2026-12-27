// 이전 설정에서 개별 열만 고정한 경우에도 마지막 선택 열까지 고정한다.
function frozenColumnCount(columns) {
  return columns.findLastIndex(col => col.frozen) + 1;
}

// 헤더와 본문이 같은 위치를 사용하도록 실제 열 너비를 누적한다.
function freezeGridColumns(table, count) {
  table.freezeObserver?.disconnect();
  if (!count) return;
  const headers = Array.from(table.tHead.rows[0].cells).slice(0, count);
  for (const row of table.rows) {
    if (row.cells.length !== table.tHead.rows[0].cells.length) continue;
    for (let i = 0; i < count; i++) {
      const cell = row.cells[i];
      cell.classList.add('frozen-col');
      cell.classList.toggle('frozen-last', i === count - 1);
      cell.style.left = `var(--frozen-left-${i})`;
    }
  }
  function updateOffsets() {
    const widths = headers.map(th => th.getBoundingClientRect().width);
    let left = 0;
    widths.forEach((width, i) => {
      table.style.setProperty(`--frozen-left-${i}`, left + 'px');
      left += width;
    });
  }
  table.freezeObserver = new ResizeObserver(updateOffsets);
  headers.forEach(th => table.freezeObserver.observe(th));
  updateOffsets();
}
