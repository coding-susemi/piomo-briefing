/* File-safe classic script. All state is illustrative and confined to this tab. */
(() => {
  'use strict';
  const root = document.documentElement;
  const shell = document.querySelector('#shell');
  const dialog = document.querySelector('dialog');
  const projectNames = ['배달레이더', 'VLChat', 'PiOMO'];
  const routes = {
    inbox: ['수신함', 'inbox'], convo: ['대화', 'message-square'], archive: ['보관함', 'archive']
  };
  const tracks = [
    {
      name: '배달 예상 시간', project: 0, time: '14:20',
      directive: '도착 시간은 한 시각이 아니라 범위로 보여 주세요.',
      direction: '도착까지 남은 시간을 범위로 표시', work: '점심 시간대 예측 오차 확인', next: '주말 주문도 같은 기준으로 비교',
      report: '강남역 주변 240건 중 216건이 예측 범위 안에 도착했습니다.',
      source: '점심 주문 표본 240건', log: '표본에서 중복 주문 3건을 제외했습니다.'
    },
    {
      name: '대화 검색', project: 1, time: '13:05',
      directive: '검색한 문장을 앞뒤 대화와 함께 보여 주세요.',
      direction: '앞뒤 대화 두 줄씩 유지', work: '긴 메시지 줄바꿈 확인', next: '모바일 검색 결과 검토',
      report: '검색 결과를 눌렀을 때 원문으로 돌아가는 위치를 고정했습니다.',
      source: '검색 결과 이동 기록', log: '테스트 대화 28건을 다시 불러왔습니다.'
    },
    {
      name: '결정 기록 정리', project: 2, time: '11:30',
      directive: '답을 기다리는 요청을 완료된 기록과 분리해 주세요.',
      direction: '미결정 항목을 먼저 표시', work: '완료 기준 정리', next: '이전 결정 세 건 재검토',
      report: '기록을 완료·확인 필요로 나눴습니다. 미결정 항목은 수신함에 남습니다.',
      source: '결정 이력 분류표', log: '이전 분류를 새 분류에 맞춰 정리했습니다.'
    },
    {
      name: '알림 간격', project: 0, time: '09:10',
      directive: '같은 주문의 지연 알림은 한 번만 보내 주세요.',
      direction: '주문당 지연 알림 한 번', work: '중복 알림 조건 확인', next: '알림 설정 문구 검토',
      report: '지연 시간이 연속으로 바뀌어도 첫 번째 알림만 남았습니다.',
      source: '지연 알림 테스트 48건', log: '지연 시나리오 여섯 가지를 반복했습니다.'
    }
  ];
  const categories = ['완료 구현', '로드맵·계획', '리서치·NotebookLM', '디자인 시안', '보류·폐기'];
  // Dates are fixed to this review snapshot, not the machine's current day.
  const records = [
    ['r1', 0, 2, '2026-12-30', '도착 시간 예측 오차 분석', '점심 주문 240건 중 90%가 예상한 시간 범위 안에 도착했습니다.', '주문 표본 비교표'],
    ['r2', 1, 0, '2026-12-30', '검색한 문장으로 바로 이동', '대화가 길어도 선택한 문장과 앞뒤 두 줄을 한 번에 읽을 수 있습니다.', '검색 동작 확인서'],
    ['r3', 2, 3, '2026-12-29', '결정이 필요한 일 먼저 보기', '답이 필요한 요청을 위에 두고, 완료한 일은 아래로 분리했습니다.', '수신함 배치안 B'],
    ['r4', 3, 1, '2026-12-28', '중복 알림 줄이기', '지연 알림을 주문당 한 번으로 줄인 뒤 문의 건수를 비교합니다.', '알림 검토 계획'],
    ['r5', 1, 4, '2026-12-17', '검색어 자동 저장 보류', '공용 기기에서 검색어가 노출될 수 있어 개인 설정이 갖춰질 때까지 미룹니다.', '검색 정책 결정문'],
    ['r6', 2, 0, '2026-12-08', '메모에서 원문으로 돌아가기', '후속 메모에 연결한 결정과 당시의 보고서를 함께 엽니다.', '원문 연결 점검표'],
    ['r7', 0, 3, '2026-11-21', '지도 위 도착 안내', '주소와 도착 시간을 한 줄씩 나눠 읽을 수 있도록 구성했습니다.', '지도 상세 시안 A'],
    ['r8', 1, 2, '2026-11-12', '검색 결과 읽기 순서', '검색어가 들어간 문장을 먼저 읽는 방식과 시간순 읽기를 비교했습니다.', '인터뷰 노트 6건']
  ].map(([id, track, category, date, title, summary, source]) => ({
    id, track, category, date, title, summary, source, project: projectNames[tracks[track].project]
  }));
  const decisions = [
    {
      track: 0, title: '도착 시간 안내를 어느 지역부터 적용할까요?',
      reason: '강남역 주변에서만 예측 오차를 확인했습니다. 지역을 정해야 다음 검증을 시작합니다.',
      options: ['강남역부터 적용', '추가 표본 요청']
    },
    {
      track: 1, title: '검색 결과에 앞뒤 대화를 몇 줄씩 보여 줄까요?',
      reason: '두 줄은 맥락이 잘 보이고, 한 줄은 한 화면에서 더 많은 결과를 볼 수 있습니다.',
      options: ['두 줄씩 표시', '한 줄씩 표시']
    }
  ];
  const nextUp = [
    ['t1', 2, '이전 결정 세 건의 완료 기준 맞추기'],
    ['t2', 3, '지연 알림을 한 번만 보내는 조건 검토']
  ];
  const state = {
    menu: false, expanded: true, track: 0, category: '전체', query: '', project: '전체 프로젝트',
    period: '전체 기간', savedOnly: false, trackQuery: '', logs: false, trackMenu: null,
    queue: '전체', saved: new Set(['r1', 't2']), deferred: new Set(['t2']),
    seen: new Set(), decisions: {}, drafts: {}, notes: {}, events: {}
  };
  const escape = value => String(value).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
  const icon = name => `<svg aria-hidden="true" class="ic" focusable="false"><use href="#${name === 'brand-omo-cat' ? name : 'i-' + name}"></use></svg>`;
  const toggle = (set, key) => set.has(key) ? set.delete(key) : set.add(key);
  const normalized = s => s.normalize('NFKC').toLocaleLowerCase('ko').trim();
  const say = text => { document.querySelector('#status').textContent = text; };
  const button = (action, key, html, cls = '', attrs = '') =>
    `<button type="button" class="${cls}" data-action="${action}" data-key="${escape(key)}" ${attrs}>${html}</button>`;
  const filterRow = (label, action, labels, active) => `<div role="group" aria-label="${label}" class="filters">
    ${labels.map(text => button(action, text, text, '', `aria-pressed="${active === text}"`)).join('')}</div>`;
  const searchField = (id, prompt, value) => `<label class="search">${icon('search')}
    <input type="search" id="${id}" value="${escape(value)}" placeholder="${prompt}" aria-label="${prompt}"></label>`;
  const bookmark = (key, title) => {
    const label = `${title} 북마크`;
    return button('bookmark', key, icon('star'), 'bookmark',
      `aria-pressed="${state.saved.has(key)}" aria-label="${escape(label)}" title="${escape(label)}"`);
  };
  const heading = (name, text, extra = '') => `<div class="heading"><h2 class="flow">${icon(name)}${text}</h2>${extra}</div>`;
  const closeButton = button('close', '', '닫기', '', 'autofocus');
  function showDialog(title, contents) {
    dialog.innerHTML = `<div class="between"><h2 id="dialog-title">${escape(title)}</h2>${closeButton}</div>${contents}`;
    if (!dialog.open) dialog.showModal();
  }
  function navigation() {
    const theme = state.theme === 'light' ? '다크' : '라이트';
    const tab = ([key, [label, glyph]]) => button('view', key, `${icon(glyph)}${label}`, 'plain',
      state.view === key ? 'aria-current="page"' : '');
    return `<nav aria-label="작업 공간">
      <div class="brand">${icon('brand-omo-cat')}<strong>PiOMO</strong><small>상황판</small></div>
      <div class="flow">
        ${button('home', '', icon('house') + '홈', 'plain')}
        ${button('profiles', '', icon('users') + '<span>프로필<span class="long">·에이전트</span></span>', 'plain', 'aria-label="프로필·에이전트"')}
        ${button('theme', '', `<span>${theme}<span class="long"> 모드</span></span>`, '', `aria-label="${theme} 모드로 전환"`)}
        ${button('menu', '', state.menu ? '닫기' : '메뉴', 'menu', `aria-controls="global" aria-expanded="${state.menu}"`)}
      </div>
      <div id="global" class="${state.menu ? '' : 'menu-closed'}">
        <div class="destinations">${Object.entries(routes).map(tab).join('')}</div>
        <div class="projects">
          ${button('group', '', `프로젝트<span class="trailing">${icon(state.expanded ? 'chevron-down' : 'chevron-right')}</span>`,
            'plain', `aria-expanded="${state.expanded}" aria-controls="projects"`)}
          <div id="projects" ${state.expanded ? '' : 'hidden'}>
            ${projectNames.map((name, i) => button('project', i, icon('folder') + name, 'plain')).join('')}
          </div>
        </div>
      </div>
      <div class="rail-foot"><strong>오너 작업실</strong><p class="meta">오프라인 예시</p></div>
    </nav>`;
  }

  function route() {
    const [concept, page, theme] = location.hash.slice(1).split('/');
    state.concept = concept === 'b' ? 'b' : 'a';
    if (state.noSession !== (page === 'no-session')) state.trackMenu = null;
    state.noSession = page === 'no-session';
    state.view = state.noSession ? 'convo' : Object.hasOwn(routes, page) ? page : 'inbox';
    state.theme = ['light', 'dark'].includes(theme) ? theme : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    root.dataset.theme = state.theme;
    root.dataset.view = state.noSession ? 'no-session' : state.view;
    root.dataset.concept = state.concept;
    document.title = `${routes[state.view][0]} · PiOMO 시안 ${state.concept.toUpperCase()}`;
  }
  function render() {
    const title = routes[state.view][0];
    const switcher = ['a', 'b'].map(c => button('concept', c, `시안 ${c.toUpperCase()}`, '',
      `aria-pressed="${state.concept === c}" title="${c === 'a' ? '목록 중심' : '검토 중심'}"`)).join('');
    shell.innerHTML = `${navigation()}<main>
      <header class="topbar"><div class="flow"><h1 tabindex="-1">${title}</h1>
        <span class="meta">2026. 12. 30. 수요일</span></div>
        <div class="filters" role="group" aria-label="시안 선택">${switcher}</div>
      </header>
      ${screens[state.view]()}
    </main>`;
  }
  function go(page, concept = state.concept, theme = state.theme) {
    state.menu = false;
    location.hash = `${concept}/${page}/${theme}`;
    // The hash may already match when a second track in the current view is chosen.
    route();
    render();
    scrollTo(0, 0);
    shell.querySelector('h1').focus({ preventScroll: true });
  }
  function refresh(trigger) {
    const { action, key } = trigger.dataset;
    const railY = shell.querySelector('nav').scrollTop;
    const tracksY = shell.querySelector('.tracks')?.scrollTop;
    render();
    shell.querySelector('nav').scrollTop = railY;
    if (tracksY && shell.querySelector('.tracks')) shell.querySelector('.tracks').scrollTop = tracksY;
    const target = [...shell.querySelectorAll('[data-action]')].find(el =>
      el.dataset.action === action && el.dataset.key === key);
    (target || shell.querySelector('h1')).focus({ preventScroll: true });
  }

  function recordCard(r, inArchive) {
    const saved = state.saved.has(r.id);
    const open = button('resume', r.id, inArchive ? '이 지점에서 다시 이어하기' : '결과 보기',
      'plain accent', `aria-label="${r.title} · ${inArchive ? '이 지점에서 다시 이어하기' : '결과 보기'}"`);
    return `<article class="panel stack record" data-record="${r.id}">
      <div class="between">
        <span class="label ${['sea', '', 'warm', 'ice', 'rose'][r.category]}">${categories[r.category]}</span>
        ${bookmark(r.id, r.title)}
      </div>
      <div class="meta">${r.project} · <time datetime="${r.date}">${r.date.replaceAll('-', '. ')}</time></div>
      <h3>${r.title}</h3><p>${r.summary}</p>
      <div class="source meta flow">${icon('file-text')}${r.source}</div>
      <div class="between record-actions">${open}${!inArchive ? seenButton(r.id) : ''}
        ${saved && inArchive ? '<span class="sr">북마크한 기록</span>' : ''}
      </div>
    </article>`;
  }
  function seenButton(id) {
    return button('seen', id, state.seen.has(id) ? '확인 취소' : '확인 완료');
  }
  function eligible(id) {
    if (state.queue === '북마크') return state.saved.has(id);
    if (state.queue === '보류됨') return state.deferred.has(id);
    if (state.queue === '미확인') return !state.seen.has(id) && !state.deferred.has(id);
    return true;
  }
  const noMatches = (action, prompt) => `<div class="between empty"><p>${prompt}</p>${button(action, '', '조건 초기화')}</div>`;
  function inbox() {
    const todo = decisions.filter((_, i) => !state.decisions[i]).length;
    const prompts = decisions.map((d, i) => {
      const t = tracks[d.track], answer = state.decisions[i];
      return `<article class="panel stack decision" data-blocking="true">
        <div class="between"><span class="meta">${projectNames[t.project]} · ${t.time}</span>
          <span class="label ${answer ? 'sea' : i ? 'warm' : 'rose'}">${answer ? '답변 완료' : i ? '확인 필요' : '진행 막힘'}</span>
        </div>
        <h3>${d.title}</h3>
        <p>${answer ? `내 답변: ${answer}` : d.reason}</p>
        <div class="actions">${button('decide', i, answer ? '답변 수정' : i ? '선택지 보기' : '결정하기',
          i === decisions.findIndex((_, j) => !state.decisions[j]) ? 'primary' : '')}</div>
      </article>`;
    }).join('');
    const tasks = nextUp.filter(([id]) => eligible(id)).map(([id, index, title]) => {
      const track = tracks[index];
      return `<div class="between task">
        <div><h3>${title}</h3><p class="meta">${projectNames[track.project]} · ${track.name}
          ${state.deferred.has(id) ? ' · 보류됨' : ''}${state.seen.has(id) ? ' · 확인 완료' : ''}</p></div>
        <div class="actions">${button('track', index, '대화 보기', 'plain accent')}
          ${button('defer', id, state.deferred.has(id) ? '보류 해제' : '보류')}${bookmark(id, title)}${seenButton(id)}
        </div>
      </div>`;
    }).join('');
    const results = records.slice(0, 4).filter(r => eligible(r.id)).map(r => recordCard(r, false)).join('');
    return `<section class="section">
      ${heading('circle-question-mark', '지금 결정·확인 필요', `<span class="meta">답변 대기 ${todo}건 · 차단 결정은 보류할 수 없습니다.</span>`)}
      <div class="decisions">${prompts}</div>
    </section>
    <section class="section">
      ${heading('list-todo', '다음 할 일 / 이어받을 트랙 <span class="meta" lang="en">(Next Up)</span>',
        filterRow('다음 할 일 및 결과 필터', 'queue', ['전체', '미확인', '보류됨', '북마크'], state.queue))}
      ${tasks ? `<div class="panel tasks">${tasks}</div>` : noMatches('reset-queue', '조건에 맞는 다음 할 일이 없습니다.')}
    </section>
    <section class="section">
      ${heading('layout-grid', '방금 도착한 결과·미리보기', button('view', 'archive', '보관함 열기', 'plain accent'))}
      ${results ? `<div class="records">${results}</div>` : noMatches('reset-queue', '조건에 맞는 결과가 없습니다.')}
    </section>`;
  }
  function composer(id) {
    const notes = state.notes[id] || [], draft = state.drafts[id] || '';
    return `<div class="stack composer">
      <h3>후속 메모</h3>
      ${notes.map(note => `<p class="memo">${escape(note)}</p>`).join('')}
      <label><span class="sr">후속 메모 내용</span><textarea data-draft="${id}" rows="3" maxlength="500" placeholder="이어서 확인할 내용을 남기세요.">${escape(draft)}</textarea></label>
      <div class="between"><small>이 탭에만 저장</small>
        ${button('note', id, '메모 추가', draft.trim() ? 'primary' : '', draft.trim() ? '' : 'disabled')}
      </div>
    </div>`;
  }
  function trackRows() {
    return tracks.map((t, i) => {
      const project = projectNames[t.project];
      if (!normalized(`${project} ${t.name} ${t.directive}`).includes(normalized(state.trackQuery))) return '';
      return button('track', i, `<span class="between meta">${project}<span>${state.noSession ? '기록' : t.time}</span></span>
        <strong>${t.name}</strong><span class="directive meta">${t.directive}</span>`, 'track plain',
        `aria-current="${i === state.track}" title="${t.directive}"`);
    }).join('') || noMatches('reset-track', '일치하는 트랙이 없습니다.');
  }
  function direction(t) {
    return `<div class="direction stack">
      <div class="between"><h2>${t.name}</h2><span class="meta">${projectNames[t.project]}</span></div>
      <dl class="summary">${['결정된 방향', '진행 중 작업', '다음 예정'].map((s, i) =>
        `<div><dt>${s}</dt><dd>${state.noSession ? '확인된 내용 없음' : [t.direction, t.work, t.next][i]}</dd></div>`).join('')}</dl>
    </div>`;
  }
  function eventTime(t, delta) {
    const [h, m] = t.time.split(':').map(Number);
    const mins = h * 60 + m + delta;
    return [Math.floor(mins / 60), mins % 60].map(n => String(n).padStart(2, '0')).join(':');
  }
  function timeline(t) {
    const selected = state.events[state.track] ?? 2;
    const items = [
      ['오너 지시', t.directive, 'message-square', -36],
      ['결정된 방향', t.direction, 'target', -24],
      ['작업 보고', t.report, 'file-text', 0],
      ['내부 작업 로그', t.log, 'list-todo', 1]
    ];
    const [name, body, , delta] = items[selected];
    const followups = state.notes[`track-${state.track}`] || [];
    return `<section class="timeline">
      ${direction(t)}
      <div class="between history-bar"><h3>오늘의 대화</h3>
        ${button('logs', '', '내부 작업 로그 보기', 'switch', `aria-pressed="${state.logs}"`)}
      </div>
      <ol class="history">${items.map(([label, text, glyph, offset], i) =>
        i === 3 && !state.logs ? '' : `<li>${button('event', i, `
          <span class="between"><span class="flow accent">${icon(glyph)}<strong>${label}</strong></span>
            <time class="meta">${eventTime(t, offset)}</time></span>
          <span>${text}</span>`, 'entry plain', `aria-current="${selected === i}"`)}</li>`).join('')}
        ${followups.map(text => `<li class="memo"><strong class="accent">후속 메모</strong><p>${escape(text)}</p></li>`).join('')}
      </ol>
    </section>
    <aside class="stack detail" id="detail">
      <h2 tabindex="-1">선택한 기록</h2>
      <p class="meta">${projectNames[t.project]} · ${t.name}</p>
      <div class="stack panel"><div class="between"><h3>${name}</h3><time class="meta">${eventTime(t, delta)}</time></div><p>${body}</p>
        <p class="meta flow">${icon('file-text')}${t.source}</p>
        ${state.concept === 'b' ? `<div class="context"><h3>다음 확인 사항</h3><p>${t.next}</p></div>` : ''}
      </div>
      ${composer(`track-${state.track}`)}
      ${button('related', projectNames[t.project], '보관함에서 관련 기록 보기', 'plain accent')}
    </aside>`;
  }
  function inventory(t) {
    return `<section class="timeline">
      ${direction(t)}
      <div class="stack section">
        <h3>대신 프로젝트 기록에서 이어갈 수 있습니다.</h3>
        <p>마지막 지시를 확인하거나 후속 메모를 남겨 두세요.</p>
        <div class="panel stack"><h3>마지막 지시</h3><p>${t.directive}</p></div>
      </div>
    </section>
    <aside class="stack detail"><h2>프로젝트 기록</h2>
      <p class="meta">${projectNames[t.project]} · ${t.name}</p>
      ${button('related', projectNames[t.project], '보관함에서 관련 기록 보기')}
      ${composer(`track-${state.track}`)}
    </aside>`;
  }
  function convo() {
    const t = tracks[state.track];
    const showTracks = state.trackMenu ?? state.noSession;
    return `<div class="conversation">
      <aside class="tracks stack" aria-label="프로젝트별 대화">
        <div class="between"><h2>${state.noSession ? '프로젝트 목록' : '대화 트랙'}</h2>
          ${button('tracks', '', showTracks ? '목록 접기' : '트랙 선택', 'compact', `aria-expanded="${showTracks}" aria-controls="track-list"`)}
        </div>
        ${state.noSession ? '<p class="meta">열린 세션이 없습니다. 저장된 프로젝트와 마지막 지시를 보여 드립니다.</p>' : ''}
        <div id="track-list" class="stack ${showTracks ? '' : 'folded'}">
          ${searchField('track-query', '프로젝트·트랙 검색', state.trackQuery)}
          <div id="track-rows">${trackRows()}</div>
        </div>
        ${button('view', state.noSession ? 'convo' : 'no-session', state.noSession ? '활성 대화 예시' : '세션 없는 예시', 'plain accent')}
      </aside>
      ${state.noSession ? inventory(t) : timeline(t)}
    </div>`;
  }
  const periods = ['전체 기간', '최근 7일', '최근 30일', '30일 이전'];
  function select(id, label, items, value) {
    return `<select aria-label="${label}" id="${id}">${items.map(s =>
      `<option${value === s ? ' selected' : ''}>${s}</option>`).join('')}</select>`;
  }
  function archiveResults() {
    const results = records.filter(r => {
      const days = (Date.parse('2026-12-30') - Date.parse(r.date)) / 86400000;
      const within = [true, days < 7, days < 30, days >= 30][periods.indexOf(state.period)];
      return within && (state.project === '전체 프로젝트' || state.project === r.project)
        && (!state.savedOnly || state.saved.has(r.id))
        && (state.category === '전체' || state.category === categories[r.category])
        && normalized([r.project, r.title, r.summary, r.source, categories[r.category], tracks[r.track].direction].join(' '))
          .includes(normalized(state.query));
    });
    return `<div class="between"><p role="status">기록 ${results.length}건</p>
        ${button('reset-archive', '', '조건 초기화', 'plain accent')}</div>
      ${results.length ? `<div class="records">${results.map(r => recordCard(r, true)).join('')}</div>`
        : '<p class="empty">일치하는 기록이 없습니다. 검색어나 조건을 바꿔 보세요.</p>'}`;
  }
  function archive() {
    return `<section class="section stack">
      <div class="archive-search">
        ${searchField('archive-query', '보관함에서 프로젝트·결정·결과 검색…', state.query)}
        ${select('project', '프로젝트', ['전체 프로젝트', ...projectNames], state.project)}
        ${select('period', '날짜 범위', periods, state.period)}
      </div>
      <div class="between">
        ${filterRow('기록 분류', 'category', ['전체', ...categories], state.category)}
        ${button('saved', '', icon('star') + '북마크만 보기', '', `aria-pressed="${state.savedOnly}"`)}
      </div>
    </section>
    <section class="section stack" id="records" aria-label="검색 결과">${archiveResults()}</section>`;
  }
  function resetArchive() {
    Object.assign(state, { category: '전체', query: '', project: '전체 프로젝트', period: periods[0], savedOnly: false });
  }
  function resume(key) {
    const r = records.find(row => row.id === key);
    showDialog(r.title, `<p class="meta">${r.project} · ${r.date} · ${r.source}</p><p>${r.summary}</p>
      <div class="between"><h3>이 지점에서 다시 이어하기</h3>${bookmark(r.id, r.title)}</div>
      <p class="meta">원본에 후속 메모나 북마크를 남깁니다. 작업을 다시 실행하지 않습니다.</p>
      ${composer(key)}`);
  }
  const screens = { inbox, convo, archive };
  const actions = {
    menu() { state.menu = !state.menu; },
    group() { state.expanded = !state.expanded; },
    home() {
      showDialog('오늘의 작업실', `<p>이 비교 시안에서 살펴볼 수 있는 화면입니다. 선택과 메모는 이 탭에서만 유지됩니다.</p>
        <div class="flow">${Object.entries(routes).map(([key, [label]]) => button('view', key, label)).join('')}</div>`);
    },
    profiles() { showDialog('프로필·에이전트', '<p>오너 작업실 · 예시 프로필</p><p>기획, 디자인, 구현 담당자의 결과를 모아 보는 시안입니다. 실제 프로필은 바뀌지 않습니다.</p>'); },
    close() { dialog.close(); },
    view(key) { dialog.close(); go(key); },
    project(key) {
      state.trackQuery = '';
      state.track = Number(key);
      go(state.noSession ? 'no-session' : 'convo');
    },
    theme() { go(root.dataset.view, state.concept, state.theme === 'light' ? 'dark' : 'light'); },
    concept(key) { go(root.dataset.view, key); },
    bookmark(key) {
      toggle(state.saved, key);
      say(state.saved.has(key) ? '북마크에 추가했습니다.' : '북마크에서 뺐습니다.');
      if (dialog.open) {
        dialog.querySelector('.bookmark').setAttribute('aria-pressed', state.saved.has(key));
        dialog.dataset.changed = 'true';
      }
    },
    decide(key) {
      const d = decisions[key];
      showDialog(d.title, `<p>${d.reason}</p><p class="meta">예시 선택이며 실제 작업에 전달되지 않습니다.</p>
        <div class="actions">${d.options.map((opt, i) => button('answer', `${key}:${i}`, opt, i ? '' : 'primary')).join('')}</div>`);
    },
    answer(key) {
      const [id, option] = key.split(':');
      state.decisions[id] = decisions[id].options[option];
      dialog.dataset.changed = 'true';
      dialog.close();
      say('답변을 반영했습니다.');
    },
    queue(key) { state.queue = key; },
    'reset-queue'() { state.queue = '전체'; },
    defer(key) { if (nextUp.some(([id]) => key === id)) toggle(state.deferred, key); },
    seen(key) { toggle(state.seen, key); },
    track(key) {
      state.track = Number(key);
      state.trackMenu = false;
      if (state.view !== 'convo') go('convo');
      else if (matchMedia('(max-width: 799px)').matches) {
        render();
        shell.querySelector('.compact').focus();
      }
    },
    tracks() { state.trackMenu = !(state.trackMenu ?? state.noSession); },
    'reset-track'() { state.trackQuery = ''; },
    logs() {
      state.logs = !state.logs;
      if (!state.logs) for (const id of Object.keys(state.events)) if (state.events[id] === 3) delete state.events[id];
    },
    event(key) {
      state.events[state.track] = Number(key);
      if (matchMedia('(max-width: 1279px)').matches) {
        render();
        document.querySelector('#detail h2').focus();
      }
    },
    related(key) { resetArchive(); state.project = key; go('archive'); },
    category(key) { state.category = key; },
    saved() { state.savedOnly = !state.savedOnly; },
    'reset-archive': resetArchive,
    resume,
    note(key, trigger) {
      const note = state.drafts[key]?.trim();
      if (!note) return;
      (state.notes[key] ||= []).push(note);
      state.drafts[key] = '';
      if (!dialog.open && !state.noSession) {
        const item = document.createElement('li');
        item.className = 'memo';
        item.innerHTML = `<strong class="accent">후속 메모</strong><p>${escape(note)}</p>`;
        shell.querySelector('.history').append(item);
      }
      const host = trigger.closest('.composer').parentElement;
      trigger.closest('.composer').outerHTML = composer(key);
      host.querySelector('textarea').focus();
      say('후속 메모를 추가했습니다.');
    }
  };
  dialog.addEventListener('close', () => {
    if (dialog.dataset.changed && shell.contains(document.activeElement)) refresh(document.activeElement);
    else if (dialog.dataset.changed) render();
    delete dialog.dataset.changed;
    dialog.replaceChildren();
  });
  document.addEventListener('input', ({ target }) => {
    if (target.id === 'archive-query') {
      state.query = target.value;
      document.querySelector('#records').innerHTML = archiveResults();
    } else if (target.id === 'track-query') {
      state.trackQuery = target.value;
      document.querySelector('#track-rows').innerHTML = trackRows();
    } else if (target.matches('[data-draft]')) {
      state.drafts[target.dataset.draft] = target.value;
      const add = target.closest('.composer').querySelector('[data-action=note]');
      add.disabled = !target.value.trim();
      add.classList.toggle('primary', !add.disabled);
    }
  });
  document.addEventListener('change', ({ target }) => {
    if (!['period', 'project'].includes(target.id)) return;
    state[target.id] = target.value;
    document.querySelector('#records').innerHTML = archiveResults();
  });
  document.addEventListener('click', event => {
    const trigger = event.target.closest('button[data-action]');
    if (!trigger) return;
    const { action, key } = trigger.dataset;
    actions[action](key, trigger);
    if (trigger.isConnected && !dialog.open && shell.contains(trigger)) refresh(trigger);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || dialog.open || !state.menu) return;
    state.menu = false;
    render();
    shell.querySelector('.menu').focus();
  });
  window.addEventListener('hashchange', () => {
    if (location.hash === `#${state.concept}/${root.dataset.view}/${state.theme}`) return;
    dialog.close();
    state.menu = false;
    route();
    render();
    scrollTo(0, 0);
  });
  route();
  render();
})();
