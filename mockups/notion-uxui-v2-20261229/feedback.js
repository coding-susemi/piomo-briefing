function bundle(p) {return p.showUpload?p.upload:p.sample}
function feedback(p) {
  const {pins,active}=bundle(p);
  const pin=pins[active];
  const image=p.showUpload?`<img alt="내가 첨부한 화면" src="${p.upload.url}">`:art.image(p);
  return `<section class="panel stack feedback">
    <div class="between"><h2>${p.showUpload?'내 첨부':'수정본 v2'}</h2><div class="actions">
      ${p.upload?`<button class="link" data-swap>${p.showUpload?'수정본 보기':'내 첨부 보기'}</button>`:''}
      <button class="control" data-attach>이미지 첨부</button>
      <input type="file" hidden accept="image/png,image/jpeg,image/webp" id="file"></div></div>
    <div class="annotator">
      <div class="stack"><div class="canvas">
        <button class="surface" data-place aria-label="이미지에 핀 추가. 키보드는 Enter로 빈 위치에 추가">${image}</button>
        ${pins.map((n,i)=>`<button data-pin="${i}" class="pin" aria-label="핀 ${i+1} 선택" aria-pressed="${i===active}"
          style="left:${n.x}%;top:${n.y}%">${i+1}</button>`).join('')}
      </div>
      <small role="status" id="hint">${p.alert||'화면을 눌러 핀을 3개까지 표시하세요. Ctrl+V로도 이미지를 붙일 수 있어요.'}</small>
      <small>PNG, JPG, WebP · 최대 8 MB · 외부 전송 없음</small></div>
      <div class="stack notes"><b>의견 ${pins.length} / 3</b>
        ${pins.map((n,i)=>`<button class="note" data-select="${i}" aria-pressed="${i===active}">
          <b>${i+1}</b><span class="comment"></span><small>${n.closed?'해결':'열림'}</small></button>`).join('')}
        ${pin?`<label for="memo">핀 ${active+1} 의견</label><textarea id="memo" maxlength="300" rows="2" placeholder="수정할 점을 적어 주세요"></textarea>
        <div class="actions"><button class="primary" data-close>${pin.closed?'다시 열기':'해결 표시'}</button>
        ${p.showUpload||active>=2?'<button class="link" data-remove>핀 삭제</button>':''}
        <button class="link" data-tab="4">메멘토 보기</button></div>`:'<p>첨부한 이미지에서 의견을 남길 위치를 선택하세요.</p>'}
      </div>
    </div></section>`;
}
function fillNotes() {
  const {pins,active}=bundle(current());
  document.querySelectorAll('.comment').forEach((el,i)=>{el.textContent=pins[i].text||'새 의견'});
  const memo=$('#memo');
  if(memo) memo.value=pins[active].text;
}
$('#app').addEventListener('input',e=>{
  if(e.target.id!=='memo') return;
  const data=bundle(current());
  data.pins[data.active].text=e.target.value;
  $(`[data-select="${data.active}"] .comment`).textContent=e.target.value||'새 의견';
});
function placePin(button,e) {
  const p=current(), data=bundle(p);
  if(data.pins.length>=3) return $('#hint').textContent='핀은 3개까지 가능합니다. 기존 의견을 선택해 수정하세요.';
  const rect=button.getBoundingClientRect();
  const near=(x,y)=>data.pins.some(n=>Math.abs(n.x-x)*rect.width<4800 && Math.abs(n.y-y)*rect.height<4800);
  let x=(e.clientX-rect.left)/rect.width*100, y=(e.clientY-rect.top)/rect.height*100;
  if(!e.detail) {
    const spot=[[50,50],[20,24],[80,76],[80,24],[20,76]].find(([a,b])=>!near(a,b));
    if(!spot)return $('#hint').textContent='다른 위치를 눌러 주세요.';
    [x,y]=spot;
  }
  if(near(x,y))return $('#hint').textContent='다른 핀과 조금 더 떨어진 곳을 눌러 주세요.';
  data.active=data.pins.push({x,y,text:'',closed:false})-1;
  render('#memo');
  $('#memo').scrollIntoView({block:'nearest'});
}
function handlePin(button,e) {
  const d=button.dataset,p=current(),data=bundle(p);
  p.alert='';
  if('original' in d){p.showUpload=false;p.tab=3;return render('.tabs [data-tab="3"]',true)}
  if('attach' in d)return $('#file').click();
  if('place' in d)return placePin(button,e);
  if('swap' in d)p.showUpload=!p.showUpload;
  if('pin' in d||'select' in d)data.active=Number(d.pin??d.select);
  if('close' in d)data.pins[data.active].closed=!data.pins[data.active].closed;
  if('remove' in d){data.pins.splice(data.active,1);data.active=0}
  render('close' in d?'[data-close]':'#memo');
}
async function attach(file) {
  if(!file)return;
  const p=current(), seq=++p.pending;
  const visible=()=>p===current()&&view==='detail'&&p.tab===3;
  const fail=()=>{
    p.alert='이미지를 읽지 못했어요. 8 MB 이하 PNG, JPG, WebP를 선택하세요.';
    if(visible())render('[data-attach]');
  };
  if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>8000000)return fail();
  const url=URL.createObjectURL(file), preview=new Image();
  preview.src=url;
  try {await preview.decode()}
  catch(error) {
    URL.revokeObjectURL(url);
    if(!(error instanceof DOMException))throw error;
    if(seq===p.pending)fail();
    return;
  }
  if(seq!==p.pending||!visible()){URL.revokeObjectURL(url);return}
  if(p.upload) URL.revokeObjectURL(p.upload.url);
  p.upload={url,pins:[],active:0};
  p.showUpload=true;
  p.alert='';
  render('[data-place]');
}
$('#app').addEventListener('change',e=>{if(e.target.id==='file')attach(e.target.files[0])});
document.addEventListener('paste',e=>{
  if(view==='detail'&&current().tab===3&&e.clipboardData.files.length){
    e.preventDefault();attach(e.clipboardData.files[0]);
  }
});
openLocation();
