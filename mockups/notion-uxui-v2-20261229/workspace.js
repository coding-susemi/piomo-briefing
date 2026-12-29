const projects = [
  {name:'VLChat 유료 출시', icon:'chat', owner:'헤파이스토스', time:'16:20', done:18, total:24,
    steps:['결제 연결','자막 배치','스토어 심사'], action:'자막 위치를 확정해 주세요', reason:'채팅창과 자막이 겹쳐요.',
    options:['하단 중앙에 고정','채팅 반대편에 배치'], preview:'VLChat  ·  라이브', caption:'오늘은 어디로 떠나 볼까요?',
    lesson:'자막 두 줄이 들어갈 여백을 먼저 확보합니다.', change:'자막을 하단 중앙으로 옮겼어요.', notes:['채팅창과 간격을 넓혀 주세요.','두 줄 자막도 확인해 주세요.']},
  {name:'배달레이더', icon:'radar', owner:'아틀라스', time:'15:48', done:7, total:12,
    steps:['위치 수집','야간 주행','경로 검증'], action:'야간 주행 기록이 필요해요', reason:'GPS 기록이 없어 야간 경로 검증이 멈췄어요.',
    options:['시험 경로로 먼저 확인','주행 기록 대기'], preview:'야간 경로', caption:'300m 앞에서 우회전하세요',
    lesson:'야간 경로는 실제 이동 기록과 대조합니다.', change:'안내를 경로 아래로 옮겼어요.', notes:['경로가 가리지 않는지 확인해 주세요.','다음 회전까지 거리를 유지해 주세요.']},
  {name:'AAA 3D 하네스 v2', icon:'cube', owner:'이리스', time:'15:12', done:14, total:16,
    steps:['형상 검사','조명 비교','렌더 승인'], action:'조명 비교본을 검토해 주세요', reason:'측면 광원과 그림자가 달라졌어요.',
    options:['현재 조명 유지','측면 밝기 조정'], preview:'스튜디오 02', caption:'측면 광원 · 45도',
    lesson:'빛을 비교할 때는 카메라를 고정합니다.', change:'조명 표기를 모델 아래로 옮겼어요.', notes:['측면의 반사를 줄여 주세요.','바닥 그림자를 확인해 주세요.']},
  {name:'PiOMO 자가개선 루프 v2', icon:'loop', owner:'도리', time:'14:36', done:9, total:20,
    steps:['기록 수집','중복 검사','카드 검증'], action:'중복된 교훈을 대조하고 있어요', reason:'같은 출처의 후보를 비교 중이에요.',
    options:['출처별로 보기','버전별로 보기'], preview:'교훈 후보', caption:'수집 · 대조 · 검증',
    lesson:'같은 원문에서 나온 후보는 한 번만 셉니다.', change:'검증 단계를 흐름도 아래로 옮겼어요.', notes:['출처 링크를 유지해 주세요.','검증 순서를 확인해 주세요.']}
].map((item,id)=>({...item,id,tab:0,choice:'',upload:null,showUpload:false,pending:0,alert:'',
  sample:{active:0,pins:item.notes.map((text,i)=>({text,x:i?28:74,y:i?61:46,closed:false}))}}));
const $ = selector => document.querySelector(selector);
const studio = document.documentElement.dataset.concept === 'b';
const tabs = ['로드맵','진척·결정','결과물 비교','핀 피드백','메멘토'];
const agents = ['헤파이스토스','아틀라스','도리'];
const profiles = ['기본 작업','정밀 검토','빠른 확인'];
let view='home', selected=0, profile=0, agent=0;
const current=()=>projects[selected];
const projectStatus=p=>p.choice?'답변 완료':['내 답 필요','막힘','검토 대기','진행 중'][p.id];
const tag=p=>`<span class="state s${p.choice?3:p.id}">${projectStatus(p)}</span>`;
const emblem=p=>`<span class="emblem e${p.id}">${art.icon(p.icon)}</span>`;
const meta=p=>`<small>${p.owner} · ${p.time} 업데이트</small>`;
const work=p=>p.choice||p.action;
const mark=active=>active?'aria-current="page"':'';
function meter(p) {
  const ratio=Math.round(p.done/p.total*100);
  return `<span class="meter"><span class="between"><span>완료 ${p.done} / ${p.total}</span><b>${ratio}%</b></span>
    <progress aria-label="${p.name} 진행률" value="${p.done}" max="${p.total}"></progress></span>`;
}
function navigation() {
  const night=document.documentElement.dataset.mode==='dark';
  const nav=(v,label,icon)=>`<button data-view="${v}" ${mark(view===v)}>${art.icon(icon)}${label}</button>`;
  return `<aside><div class="brand"><i></i>PiOMO <small>${studio?'Studio':'Workspace'}</small></div>
    <nav aria-label="주 메뉴">
      ${nav('home','홈','home')}${nav('switcher','프로필·에이전트','switcher')}
      <button data-theme title="${night?'라이트':'다크'} 모드" aria-label="${night?'라이트':'다크'} 모드">${art.icon(night?'sun':'moon')}<span>${night?'라이트':'다크'}</span></button>
      <button data-menu aria-controls="global" aria-expanded="false">메뉴</button>
    </nav>
    <div id="global">
      <nav aria-label="전체 보기">${nav('map','전체 로드맵','map')}${nav('library','메멘토','book')}</nav>
      <div class="side-list"><strong>프로젝트</strong>${projects.map(p=>`<a href="#project-${p.id}" data-open="${p.id}" ${mark(view==='detail'&&selected===p.id)}>${emblem(p)}${p.name}</a>`).join('')}</div>
    </div>
    <footer><b>${agents[agent]}</b><small>${profiles[profile]} · 시안 전용</small></footer></aside>`;
}
function heading(title) {
  return `<div class="between mast"><h1 tabindex="-1">${title}</h1><small>2026년 12월 29일 화요일</small></div>`;
}
function homeCards() {
  return `<header class="cover"><div><h1 tabindex="-1">오늘의 작업실</h1><small>2026년 12월 29일 화요일</small></div>${art.landscape}</header>
    <div class="pair priorities">${projects.slice(0,2).map(p=>`<a href="#project-${p.id}-1" class="priority s${p.choice?3:p.id}" data-open="${p.id}" data-at="1">
       ${tag(p)}<span><b>${work(p)}</b><small>${p.name}</small></span></a>`).join('')}</div>
    <h2>내 프로젝트 <small>${projects.length}</small></h2><div class="pair">
      ${projects.map(p=>`<a href="#project-${p.id}" data-open="${p.id}" class="panel project">
        <span class="between"><span class="title">${emblem(p)}<b>${p.name}</b></span>${tag(p)}</span>
        <span>${p.choice||p.reason}</span>${meter(p)}
        <span class="between"><small>${p.steps[1]}</small>${meta(p)}</span></a>`).join('')}
    </div>`;
}
function overview() {
  return heading('전체 로드맵')+`<div class="stack">${projects.map(p=>`<a href="#project-${p.id}-0" class="panel stack" data-open="${p.id}" data-at="0">
    <span class="title">${emblem(p)}<b>${p.name}</b>${tag(p)}</span>
    <span>${p.steps.join('  /  ')}</span>${meter(p)}</a>`).join('')}</div>`;
}
function switcher() {
  const group=(title,items,key,n)=>`<section class="panel"><h2>${title}</h2><div class="stack">
    ${items.map((x,i)=>`<button class="between control" data-${key}="${i}" aria-pressed="${n===i}">${x}<span>${n===i?'선택됨':'선택'}</span></button>`).join('')}</div></section>`;
  return heading('프로필·에이전트')+`<p>이 시안에서만 바뀝니다. 실행 중인 작업에는 영향을 주지 않습니다.</p>
    <div class="pair">${group('프로필',profiles,'profile',profile)}${group('에이전트',agents,'agent',agent)}</div>
    <p role="status">${profiles[profile]} · ${agents[agent]}</p>`;
}
function knowledge(p) {
  return `<article class="panel stack"><small>${p.name} · 검토용 지식 카드</small><h2>${p.lesson}</h2>
    <p>${p.change}</p><div class="actions"><button class="control" data-source="${p.id}">원본 v2 · 핀 1</button>
    <button class="link" data-open="${p.id}" data-at="2">결과물 비교</button></div></article>`;
}
function roadmap(p) {
  return `<section class="panel"><h2>프로젝트 로드맵</h2>
    ${p.steps.map((s,i)=>`<button class="phase" data-tab="${[2,1,4][i]}"><span>0${i+1}</span><b>${s}</b>
      <span>${['완료 · 결과 보기','현재 · 결정 보기','예정 · 근거 보기'][i]}</span></button>`).join('')}
    ${meter(p)}</section>`;
}
function decisions(p) {
  return `<section class="panel stack">${tag(p)}<h2>${p.action}</h2><p>${p.reason}</p>${meter(p)}
    <div class="actions">${p.options.map((o,i)=>`<button class="${i===0?'primary':'control'}" data-choice="${i}" aria-pressed="${p.choice===o}">${o}</button>`).join('')}</div>
    <small role="status">${p.choice?'시안에 기록한 답: '+p.choice:'선택은 시안 안에만 기록됩니다.'}</small></section>`;
}
function comparison(p) {
  return `<section class="panel stack"><h2>${p.change}</h2><div class="pair">
    ${['이전 v1','수정 v2'].map((x,i)=>`<figure><figcaption>${x}</figcaption>${art.image(p,!i)}</figure>`).join('')}</div>
    <div class="actions"><button class="primary" data-original>수정본에 의견 남기기</button><small>검토용 · 실사용 미반영</small></div></section>`;
}
function detail() {
  const p=current();
  return `<header class="detail"><div class="title">${emblem(p)}<h1 tabindex="-1">${p.name}</h1></div>
    <div class="title">${tag(p)}<span>${p.steps[1]} · ${work(p)}</span>${meta(p)}</div></header>
    <div class="detail-body"><nav class="tabs" aria-label="프로젝트 보기">${tabs.map((x,i)=>`<button data-tab="${i}" ${mark(i===p.tab)}>${x}</button>`).join('')}</nav>
    <div class="content">${[roadmap,decisions,comparison,feedback,knowledge][p.tab](p)}</div></div>`;
}
function render(focus='',top=false) {
  const pages={home:studio?studioHome:homeCards,detail,switcher,map:overview,
    library:()=>heading('메멘토')+`<div class="pair">${projects.map(knowledge).join('')}</div>`};
  const scroll=$('main')?.scrollTop||0;
  $('#app').innerHTML=navigation()+`<main><div class="sheet">${pages[view]()}</div></main>`;
  if(view==='detail'&&current().tab===3) fillNotes();
  $('main').scrollTop=top?0:scroll;
  if(focus) $(focus)?.focus({preventScroll:true});
}
$('#app').addEventListener('click',e=>{
  const button=e.target.closest('button,a');
  if(!button)return;
  if(button.tagName==='A')e.preventDefault();
  const d=button.dataset;
  if('menu' in d){
    const expanded=$('#global').classList.toggle('expanded');
    button.setAttribute('aria-expanded',String(expanded));
    button.textContent=expanded?'닫기':'메뉴';
    return;
  }
  if('theme' in d){
    const root=document.documentElement;
    root.dataset.mode=root.dataset.mode==='dark'?'light':'dark';
    return render('[data-theme]');
  }
  if('view' in d){view=d.view;return render('h1',true)}
  if('inspect' in d){
    selected=Number(d.inspect);
    render(`[data-inspect="${selected}"]`);
    if(matchMedia('(max-width:960px)').matches) $('.inspector').scrollIntoView({block:'start'});
    return;
  }
  if('open' in d || 'source' in d){
    selected=Number(d.open??d.source);
    view='detail';
    if(d.at) current().tab=Number(d.at);
    if('source' in d){current().sample.active=0;current().showUpload=false;current().tab=3}
    return render('h1',true);
  }
  if('tab' in d){current().tab=Number(d.tab);return render(`.tabs [data-tab="${d.tab}"]`,true)}
  if('profile' in d){profile=Number(d.profile);return render(`[data-profile="${profile}"]`)}
  if('agent' in d){agent=Number(d.agent);return render(`[data-agent="${agent}"]`)}
  if('choice' in d){current().choice=current().options[d.choice];return render(`[data-choice="${d.choice}"]`)}
  handlePin(button,e);
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&$('#global.expanded')){
    $('[data-menu]').click();
    $('[data-menu]').focus();
  }
});
function openLocation() {
  const match=/^#project-([0-3])(?:-([0-4]))?$/.exec(location.hash);
  if(match){
    selected=Number(match[1]);view='detail';current().tab=Number(match[2]??0);
  }
  render('',true);
}
window.addEventListener('hashchange',openLocation);
