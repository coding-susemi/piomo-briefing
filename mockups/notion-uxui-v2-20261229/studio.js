function studioHome() {
  const p=current();
  return `${heading('프로젝트 현황')}
    <div class="studio">
      <section><div class="between section-title"><h2>작업 대기열</h2><small>우선순위순 · ${projects.length}개</small></div>
        <div class="queue">${projects.map(row=>`<article class="entry ${p===row?'chosen':''}">
          <div class="between"><button class="title" data-open="${row.id}">${emblem(row)}<b>${row.name}</b></button>${tag(row)}</div>
          <p>${work(row)}</p>
          <div class="between progress-row">${meter(row)}
          <button data-inspect="${row.id}" aria-label="${row.name} 미리보기" aria-pressed="${p===row}">${p===row?'선택됨':'미리보기'}</button></div>
        </article>`).join('')}</div>
      </section>
      <section class="inspector">
        <div class="between section-title"><h2>검토 화면</h2><small>수정본 v2</small></div>
        <div class="panel stack">
          <div class="between"><b>${p.name}</b>${tag(p)}</div>
          <a href="#project-${p.id}-3" class="preview" data-source="${p.id}" aria-label="핀 피드백 열기">${art.image(p)}</a>
          <div class="between">${meta(p)}<button class="link" data-source="${p.id}">의견 ${p.sample.pins.length}개</button></div>
          <h2>${work(p)}</h2><p>${p.choice?'시안에 답변을 기록했어요.':p.reason}</p>
          <div class="actions"><button class="primary" data-open="${p.id}" data-at="1">결정 보기</button>
          <button class="control" data-open="${p.id}" data-at="2">전후 비교</button></div>
        </div>
        <a href="#project-${p.id}-4" class="related stack" data-open="${p.id}" data-at="4"><b>연결된 메멘토</b><span>${p.lesson}</span></a>
      </section>
    </div>`;
}
