
const CHUNK=5*1024*1024, MAX=250*1024*1024, BUCKET='webtoon-pdfs';
const columns='id,owner_id,work_id,number,title,file_name,file_size,upload_key,chunk_count,updated_at';
const formatSize=n=>(Number(n)/1048576).toFixed(1)+' MB';
const prefix=r=>[r.owner_id,r.work_id,r.upload_key].join('/');
const pathFor=(r,i)=>prefix(r)+'/'+String(i).padStart(3,'0')+'.part';
const paths=r=>Array.from({length:r.chunk_count},(_,i)=>pathFor(r,i));
export function initWebtoon({db,$,v,q}){
 let rows=[],work='',busy=false,loadSeq=0,readerSeq=0,objectUrl='',pdfDoc=null,observer=null;
 const status=t=>$('comicStatus').textContent=t;
 const progress=(n,t)=>{$('comicProgress').hidden=false;$('comicProgress').value=n;status(t)};
 const selected=()=>rows.find(r=>r.id===v('comicEpisodes'));
 const bucket=()=>db.storage.from(BUCKET);
 const hasWork=()=>!!v('works')&&work===v('works')&&!$('app').hidden;
 function buttons(){
  for(const id of ['comicEpisodes','comicNew','comicNumber','comicTitle','comicFile','comicSave'])$(id).disabled=busy||!hasWork();
  for(const id of ['comicRead','comicDelete'])$(id).disabled=busy||!hasWork()||!selected();
 }
 function closeReader(){
  readerSeq++;
  if(observer){observer.disconnect();observer=null}
  if(pdfDoc){pdfDoc.destroy().catch(()=>{});pdfDoc=null}
  $('comicPages').replaceChildren();
  $('comicViewer').hidden=true;
  for(const id of ['comicOpenPdf','comicDownload'])$(id).removeAttribute('href');
  if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=''}
 }
 function selectRow(r){
  closeReader();$('comicFile').value='';$('comicProgress').hidden=true;
  $('comicEpisodes').value=r?.id||'';
  $('comicNumber').value=r?.number||Math.max(0,...rows.map(x=>x.number))+1;
  $('comicTitle').value=r?.title||'';
  status(r?r.number+'화 · '+r.file_name+' · '+formatSize(r.file_size):'회차와 제목을 입력하고 완성된 PDF를 선택하세요.');
  buttons();
 }
 function clear(){
  loadSeq++;work='';rows=[];closeReader();
  $('comicEpisodes').replaceChildren(new Option('선택',''));
  $('comicNumber').value='';$('comicTitle').value='';$('comicFile').value='';
  $('comicProgress').hidden=true;status('작품을 선택하세요.');buttons();
 }
 async function load(keepId=''){
  const target=v('works'),seq=++loadSeq;
  work='';rows=[];closeReader();$('comicEpisodes').replaceChildren(new Option('선택',''));
  $('comicNumber').value='';$('comicTitle').value='';$('comicFile').value='';$('comicProgress').hidden=true;buttons();
  if(!target){status('작품을 선택하세요.');return}
  status('작화본 목록 불러오는 중…');
  try{
   let next=[];
   for(let from=0;;from+=500){
    const page=await q(db.from('webtoon_episodes').select(columns).eq('work_id',target).order('number').range(from,from+499));
    if(seq!==loadSeq||v('works')!==target||$('app').hidden)return;
    next.push(...page);if(page.length<500)break;
   }
   rows=next;work=target;
   $('comicEpisodes').replaceChildren(new Option('선택',''),...rows.map(r=>new Option(r.number+'화 · '+r.title,r.id)));
   selectRow(rows.find(r=>r.id===keepId)||rows.at(-1));
   if(!rows.length)status('등록된 작화본이 없습니다. 제1화 PDF부터 등록하세요.');
  }catch(e){if(seq===loadSeq)status('작화본 목록을 불러오지 못했습니다: '+e.message)}
 }
 function lock(on){
  busy=on;$('works').disabled=on;$('logout').disabled=on;buttons();
 }
 async function task(fn){
  if(busy||!hasWork())return;
  lock(true);
  try{await fn()}catch(e){status('오류: '+e.message)}finally{lock(false)}
 }
 async function removeFiles(r){
  const {error}=await bucket().remove(paths(r));
  if(error)throw error;
 }
 async function cleanupUncommitted(r){
  try{
   const saved=await q(db.from('webtoon_episodes').select('upload_key').eq('work_id',r.work_id).eq('number',r.number).maybeSingle());
   if(saved?.upload_key===r.upload_key)return false;
   await removeFiles(r);return true;
  }catch{return false}
 }
 async function save(){
  const file=$('comicFile').files[0],number=Number(v('comicNumber')),title=v('comicTitle').trim();
  if(!Number.isSafeInteger(number)||number<1||number>2147483647||!title)throw Error('회차와 제목을 입력하세요.');
  if(!file||!/\.pdf$/i.test(file.name))throw Error('PDF 파일을 선택하세요.');
  if(file.size<5||file.size>MAX)throw Error('PDF는 250MB 이하만 등록할 수 있습니다.');
  if(await file.slice(0,5).text()!=='%PDF-')throw Error('올바른 PDF 파일이 아닙니다.');
  const workId=work;
  const old=await q(db.from('webtoon_episodes').select(columns).eq('work_id',workId).eq('number',number).maybeSingle());
  if(old&&!confirm(number+'화의 기존 작화본을 새 PDF로 교체할까요?'))return;
  const {user}=await q(db.auth.getUser());
  if(!user)throw Error('로그인 상태를 확인하세요.');
  closeReader();
  const r={owner_id:user.id,work_id:workId,number,title,file_name:file.name,file_size:file.size,upload_key:crypto.randomUUID(),chunk_count:Math.ceil(file.size/CHUNK)};
  let committed=false;
  try{
   for(let i=0;i<r.chunk_count;i++){
    progress(Math.floor(i/r.chunk_count*95),number+'화 작화본 저장 중 ('+(i+1)+'/'+r.chunk_count+')');
    const part=file.slice(i*CHUNK,Math.min((i+1)*CHUNK,file.size),'application/octet-stream');
    await q(bucket().upload(pathFor(r,i),part,{contentType:'application/octet-stream',upsert:false,cacheControl:'0'}));
   }
   progress(96,'회차 정보 저장 중…');
   const data={...r,updated_at:new Date().toISOString()};
   const saved=await q((old?db.from('webtoon_episodes').update(data).eq('id',old.id).eq('upload_key',old.upload_key):db.from('webtoon_episodes').insert(data)).select('id').maybeSingle());
   if(!saved)throw Error('다른 곳에서 같은 회차를 변경했습니다. 새로고침 후 다시 시도하세요.');
   committed=true;
   let warning='';
   if(old){try{await removeFiles(old)}catch{warning=' 이전 파일 정리 실패: 관리자 확인 필요.'}}
   await load(saved.id);
   progress(100,number+'화 작화본 서버 저장 완료 · '+formatSize(file.size)+warning);
  }catch(e){
   if(!committed){const cleaned=await cleanupUncommitted(r);throw Error(e.message+(cleaned?'':' (저장 결과를 확인하려면 새로고침하세요.)'))}
   throw e;
  }
 }
 async function erase(){
  const r=selected();if(!r||!confirm(r.number+'화 웹툰 작화본만 삭제할까요? 소설 원고는 유지됩니다.'))return;
  closeReader();
  const deleted=await q(db.from('webtoon_episodes').delete().eq('id',r.id).eq('upload_key',r.upload_key).select('id').maybeSingle());
  if(!deleted)throw Error('작화본이 변경되었습니다. 새로고침 후 확인하세요.');
  let warning='';try{await removeFiles(r)}catch{warning=' 파일 정리 실패: 관리자 확인 필요.'}
  await load();status(r.number+'화 작화본 삭제 완료.'+warning);
 }
 async function openReader(){
  const r=selected();if(!r)return;
  closeReader();const seq=readerSeq;
  const parts=[];
  for(let i=0;i<r.chunk_count;i++){
   progress(Math.floor(i/r.chunk_count*95),r.number+'화 작화본 불러오는 중 ('+(i+1)+'/'+r.chunk_count+')');
   const b=await q(bucket().download(pathFor(r,i)));
   const expected=Math.min(CHUNK,Number(r.file_size)-i*CHUNK);
   if(b.size!==expected)throw Error('파일 일부가 누락되었거나 손상되었습니다.');
   parts.push(b);
  }
  if(seq!==readerSeq)return;
  const file=new Blob(parts,{type:'application/pdf'});
  if(file.size!==Number(r.file_size)||await file.slice(0,5).text()!=='%PDF-')throw Error('PDF 파일을 복원할 수 없습니다.');
  objectUrl=URL.createObjectURL(file);
  $('comicReaderTitle').textContent=r.number+'화 · '+r.title;
  $('comicOpenPdf').href=objectUrl;$('comicDownload').href=objectUrl;$('comicDownload').download=r.file_name;
  $('comicViewer').hidden=false;
  progress(100,r.number+'화 작화본 불러오기 완료');
  $('comicViewer').scrollIntoView({behavior:'smooth',block:'start'});
  const panel=$('comicPages');panel.textContent='웹툰 페이지 준비 중…';
  // PDF.js is optional: browser-native PDF opening and original download always remain available.
  void renderReader(objectUrl,seq).catch(e=>{
   if(seq!==readerSeq)return;
   panel.textContent='화면 내 미리보기를 열지 못했습니다. 위의 PDF 새 창 또는 PDF 다운로드를 이용하세요.';
  });
 }
 async function renderReader(url,seq){
  const pdfjs=await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs');
  if(seq!==readerSeq)return;
  pdfjs.GlobalWorkerOptions.workerSrc='https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
  const doc=await pdfjs.getDocument({url,isEvalSupported:false}).promise;
  if(seq!==readerSeq){await doc.destroy();return}
  pdfDoc=doc;
  const panel=$('comicPages'),first=await doc.getPage(1),vp=first.getViewport({scale:1});
  if(seq!==readerSeq)return;
  panel.replaceChildren();
  const render=async(holder,num)=>{
   if(seq!==readerSeq)return;
   const page=await doc.getPage(num);if(seq!==readerSeq)return;
   const base=page.getViewport({scale:1}),width=Math.min(1400,Math.max(640,panel.clientWidth*Math.min(devicePixelRatio||1,2)));
   const viewport=page.getViewport({scale:width/base.width}),canvas=document.createElement('canvas');
   canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
   canvas.style.cssText='display:block;width:100%;height:auto';canvas.setAttribute('aria-label',num+'페이지');
   await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
   if(seq===readerSeq){holder.style.aspectRatio='auto';holder.replaceChildren(canvas);page.cleanup()}
  };
  let queue=Promise.resolve();
  const enqueue=(h,n)=>{queue=queue.then(()=>render(h,n)).catch(()=>{if(seq===readerSeq)h.textContent=n+'페이지 보기 실패. PDF 새 창으로 확인하세요.'})};
  const holders=[];
  for(let i=1;i<=doc.numPages;i++){
   const holder=document.createElement('div');holder.dataset.page=i;holder.style.cssText='width:100%;aspect-ratio:'+vp.width+'/'+vp.height+';background:#fff;display:flex;align-items:center;justify-content:center;margin:0 auto';holder.textContent=i+' / '+doc.numPages;panel.append(holder);holders.push(holder);
  }
  $('comicReaderTitle').textContent+=' · '+doc.numPages+'페이지';
  if('IntersectionObserver' in window){
   observer=new IntersectionObserver(entries=>{for(const entry of entries.filter(x=>x.isIntersecting).sort((a,b)=>Number(a.target.dataset.page)-Number(b.target.dataset.page))){observer?.unobserve(entry.target);enqueue(entry.target,Number(entry.target.dataset.page))}},{rootMargin:'700px 0px'});
   holders.forEach(h=>observer.observe(h));
  }else holders.forEach((h,i)=>enqueue(h,i+1));
 }
 $('comicEpisodes').onchange=()=>selectRow(selected());
 $('comicNew').onclick=()=>selectRow(null);
 $('comicFile').onchange=()=>{const f=$('comicFile').files[0];if(f)status(f.name+' · '+formatSize(f.size)+' · 서버 저장을 누르세요.')};
 $('comicSave').onclick=()=>task(save);
 $('comicRead').onclick=()=>task(openReader);
 $('comicDelete').onclick=()=>task(erase);
 $('comicClose').onclick=closeReader;
 $('logout').addEventListener('click',clear);
 window.addEventListener('beforeunload',e=>{if(busy){e.preventDefault();e.returnValue=''}});
 buttons();return {load,clear};
}
