import {Player,get,put,putAll,parseTranscript,alignTranscript} from './engine.js';
import {checkedTiming,mergeImportedTranscript} from './listen-data.js';
import {PODCAST_API,PRIVATE_STUDY_HOST} from './runtime.js';

const $=id=>document.getElementById(id);
const clock=value=>Number.isFinite(value)?Math.floor(value/60)+':'+String(Math.floor(value%60)).padStart(2,'0'):'–:––';
const audio=$('audio');
const panel=$('readingArea');
const validCue=line=>line&&Number.isFinite(line.start)&&Number.isFinite(line.end)&&line.end>line.start&&line.start>=0;
const text=(id,value)=>{$(id).textContent=value;};
const report=value=>text('status',value);
const privateSite=location.hostname===PRIVATE_STUDY_HOST;
const openSheet=(title,html)=>{
  text('sheetTitle',title);
  $('sheetBody').innerHTML=html;
  if(!$('sheet').open)$('sheet').showModal();
};
function address(value){
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password?url:null}
  catch{return null}
}
function webAudio(value){return address(value)?.href||''}
function canImport(id){return typeof id==='string'&&id.length<=2040&&!['__proto__','constructor','prototype'].includes(id);}

let library={},prefs={},episode,lane=-1,view='focus',resumeReady=false;
let cloud,source,objectUrl,operation=0,lastWrite=0,seekChanged=false,fileRequest=0;
let pdfDraft=null,updateRegistration,updateInProgress=false;
let translationJob,alignmentJob;
const TEA_GUID='urn:bbc:podcast:p0pq6mng';
const TEA_AUDIO='https://downloads.bbc.co.uk/learningenglish/realeasyenglish/261127_REE_tea_download.mp3';

function persist(){
  return putAll([['library',library],['prefs',prefs]]).then(()=>cloud?.schedule()).catch(()=>report('浏览器暂时无法保存学习进度。'));
}
function checkpoint(position,force=false){
  if(!episode||!resumeReady||!Number.isFinite(position))return;
  const changed=Math.abs((episode.position||0)-position)>.12;
  if(changed){episode.position=position;episode.positionAt=Date.now();}
  if(force||changed&&Date.now()-lastWrite>2000){
    lastWrite=Date.now();
    void persist().then(()=>{if(force)void cloud?.flush()});
  }
}
const player=new Player(audio,{
  onState(state){
    const position=resumeReady?state.position:episode?.position||0;
    text('elapsed',clock(position));
    text('duration',clock(state.duration||episode?.duration));
    $('seek').max=state.duration||episode?.duration||1;
    if(!seekChanged)$('seek').value=String(position);
    $('play').firstElementChild.textContent=state.playing?'Ⅱ':'▶';
    $('play').setAttribute('aria-label',state.playing?'暂停':position>0?'继续播放':'播放');
    if(state.playing)checkpoint(state.position);
    transport();
  },
  onSentence(index){if(index>=0&&index!==lane){lane=index;paintSelection()}},
  onError(message){if(episode&&source)report(message)}
});
audio.addEventListener('loadedmetadata',()=>{resumeReady=true;});
audio.addEventListener('pause',()=>{if(resumeReady&&audio.readyState)checkpoint(audio.currentTime,true);});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)checkpoint(audio.currentTime,true);
  else if(audio.paused)void cloud?.flush(true);
});
addEventListener('pagehide',()=>{if(!audio.paused)checkpoint(audio.currentTime,true)});
$('dismiss').onclick=()=>$('sheet').close();

function transport(){
  const lines=episode?.lines||[];
  const line=lines[lane];
  $('play').disabled=!source;
  $('speed').disabled=!source;
  $('previous').disabled=!lines.length||lane<=0;
  $('next').disabled=!lines.length||lane>=lines.length-1;
  $('repeat').disabled=!source||!validCue(line);
  $('repeat').setAttribute('aria-pressed',String(player.options.mode==='sentence'));
  $('seek').disabled=!(Number.isFinite(audio.duration)&&audio.duration>0);
  text('speed',(prefs.rate||1)+'×');
}
function showTranslation(element,line){
  element.textContent=line.zh||'';
  element.hidden=prefs.bilingual===false||!line.zh;
}
function paintTranslationControls(){
  const lines=episode?.lines||[];
  const active=!!translationJob&&translationJob.target===episode;
  $('bilingual').hidden=!lines.length;
  $('bilingual').setAttribute('aria-pressed',String(prefs.bilingual!==false));
  $('translate').hidden=!lines.some(line=>!line.zh)&&!active;
  $('translate').disabled=active||!!alignmentJob;
  text('translate',active?'翻译中…':lines.some(line=>line.zh)?'继续翻译':'生成译文');
  $('align').hidden=!source||!lines.some(line=>!validCue(line));
  $('align').disabled=active||!!alignmentJob;
  text('align',alignmentJob?'对齐中…':'自动对齐');
}
function paintSelection(resetScroll=true){
  const lines=episode?.lines||[];
  const line=lines[lane];
  if(!line)return transport();
  const info=[(lane+1)+' / '+lines.length,validCue(line)?clock(line.start):'待对齐',line.speaker,
    validCue(line)&&line.confidence==='low'?'需核对':''].filter(Boolean);
  text('cue',info.join('  ·  '));
  const original=$('original');
  if(original&&original.textContent!==line.text)original.textContent=line.text;
  const translated=$('translated');
  if(translated)showTranslation(translated,line);
  if(view==='full'){
    panel.querySelector('[aria-current=true]')?.removeAttribute('aria-current');
    panel.querySelector('[data-cue="'+lane+'"]')?.setAttribute('aria-current','true');
  }else if(resetScroll)panel.scrollTop=0;
  $('cueTiming').hidden=false;
  transport();
}
function paintReader(){
  const lines=episode?.lines||[];
  panel.classList.toggle('is-focus',view==='focus'&&lines.length>0);
  document.body.dataset.reading=view;
  $('focusView').setAttribute('aria-pressed',String(view==='focus'));
  $('fullView').setAttribute('aria-pressed',String(view==='full'));
  $('cueTiming').hidden=!lines.length;
  paintTranslationControls();
  panel.replaceChildren();
  if(!lines.length){
    const p=document.createElement('p');
    p.className='empty';
    p.textContent=episode?'导入 PDF 后，文稿会显示在这里。':'粘贴播客链接，再导入这一期的 PDF 文稿。';
    panel.append(p);
    text('cue',episode?'等待 PDF 文稿':'导入节目后开始精听');
    transport();
    return;
  }
  if(view==='focus'){
    const p=document.createElement('p');
    p.id='original';
    p.className='original';
    p.lang='en';
    const translated=document.createElement('p');
    translated.id='translated';
    translated.className='translation';
    translated.lang='zh-CN';
    panel.append(p,translated);
  }else{
    const fragment=document.createDocumentFragment();
    for(const [i,line] of lines.entries()){
      const button=document.createElement('button');
      button.type='button';
      button.className='transcriptLine';
      button.dataset.cue=i;
      const meta=document.createElement('small');
      meta.textContent=[i+1,validCue(line)?clock(line.start):'待对齐',line.speaker].filter(Boolean).join('  ·  ');
      const original=document.createElement('span');
      original.lang='en';
      original.textContent=line.text;
      const translated=document.createElement('span');
      translated.lang='zh-CN';
      translated.className='translation';
      showTranslation(translated,line);
      button.append(meta,original,translated);
      fragment.append(button);
    }
    panel.append(fragment);
  }
  paintSelection();
}

$('bilingual').onclick=()=>{
  prefs.bilingual=prefs.bilingual===false;
  paintReader();
  void persist();
};
$('translate').onclick=()=>translateEpisode(episode);
$('align').onclick=()=>alignEpisode(episode);

function stopTranslation(){
  translationJob?.worker.terminate();
  translationJob=null;
  text('translationStatus','');
}
function translateEpisode(target){
  if(!target?.lines?.some(line=>!line.zh)||translationJob?.target===target||alignmentJob)return;
  stopTranslation();
  const lines=target.lines;
  const pending=lines.slice(Math.max(0,lane)).concat(lines.slice(0,Math.max(0,lane))).filter(line=>!line.zh);
  const current=()=>translationJob?.target===target&&episode===target&&target.lines===lines;
  let worker;
  try{worker=new Worker('./translate-worker.js',{type:'module'});}
  catch{text('translationStatus','此浏览器暂时无法启动设备内翻译。');return;}
  translationJob={target,worker};
  paintTranslationControls();
  text('translationStatus','正在准备设备内翻译。首次需要下载翻译资源。');
  let batch=[];
  let done=lines.length-pending.length;
  let downloaded=-1;
  const fail=()=>{
    if(!current())return;
    stopTranslation();
    paintTranslationControls();
    text('translationStatus','翻译暂未完成。请联网后点「'+(done?'继续翻译':'生成译文')+'」重试。');
  };
  const next=()=>{
    batch=pending.splice(0,3);
    if(batch.length)return worker.postMessage(batch.map(line=>line.text));
    stopTranslation();
    paintTranslationControls();
    text('translationStatus',done===lines.length?'中英译文已保存。':'已翻译 '+done+' / '+lines.length+' 句，可继续翻译其余句子。');
  };
  worker.onerror=fail;
  worker.onmessage=async({data})=>{
    if(!current())return;
    if(data.type==='download'){
      if(data.megabytes!==downloaded){
        downloaded=data.megabytes;
        text('translationStatus','正在下载翻译模型 · '+downloaded+' MB');
      }
      return;
    }
    if(data.type!=='result'||data.lines.length!==batch.length)return fail();
    for(const [index,line] of batch.entries()){
      const zh=data.lines[index]?.trim();
      if(!zh||!/[\p{Script=Han}]/u.test(zh)||line.zh)continue;
      Object.assign(line,{zh,zhSource:'machine'});
      done++;
      if(view==='full'){
        const translated=panel.querySelector('[data-cue="'+lines.indexOf(line)+'"] .translation');
        if(translated)showTranslation(translated,line);
      }
    }
    paintSelection(false);
    text('translationStatus','已翻译 '+done+' / '+lines.length+' 句');
    await persist();
    if(current())next();
  };
  next();
}

function stopAlignment(){
  alignmentJob?.abort.abort();
  alignmentJob?.worker?.terminate();
  alignmentJob=null;
  text('alignmentStatus','');
}
async function alignEpisode(target){
  if(!target?.lines?.length||!source||translationJob||alignmentJob)return;
  const lines=target.lines;
  const job={target,abort:new AbortController(),worker:null};
  alignmentJob=job;
  const current=()=>alignmentJob===job&&episode===target&&target.lines===lines;
  const finish=message=>{
    if(!current())return;
    stopAlignment();
    paintTranslationControls();
    text('alignmentStatus',message);
  };
  paintTranslationControls();
  text('alignmentStatus','正在读取音频以匹配时间轴…');
  try{
    const {podcastSamples}=await import('./podcast-audio.js');
    const samples=await podcastSamples(source,audio.duration||target.duration,job.abort.signal);
    if(!current())return;
    job.worker=new Worker('./translate-worker.js',{type:'module'});
    job.worker.onerror=()=>finish('Whisper 暂时无法启动，请稍后重试。');
    job.worker.onmessage=async({data})=>{
      if(!current())return;
      if(data.type==='download'){
        text('alignmentStatus','正在下载 Whisper 模型 · '+data.megabytes+' MB');
      }else if(data.type==='transcribing'){
        text('alignmentStatus','Whisper 正在匹配音频，可继续收听。');
      }else if(data.type==='aligned'){
        try{
          const matches=alignTranscript(lines,[{words:data.words}]);
          let aligned=0;
          for(const [index,match] of matches.entries()){
            if(validCue(lines[index])||!validCue(match))continue;
            Object.assign(lines[index],{start:match.start,end:match.end,confidence:match.confidence});
            aligned++;
          }
          player.lines=lines;
          await persist();
          if(!current())return;
          const remaining=lines.filter(line=>!validCue(line)).length;
          paintReader();
          finish(aligned?'已对齐 '+aligned+' 句。'+(remaining?'还有 '+remaining+' 句可手动校准。':''):'本次没有匹配到可用时间轴，可手动校准。');
        }catch{finish('无法匹配这份文稿，请确认它与当前音频属于同一期。');}
      }else{
        finish('自动对齐暂未完成，请联网后重试。');
      }
    };
    text('alignmentStatus','正在准备设备内 Whisper。');
    job.worker.postMessage({samples},[samples.buffer]);
  }catch(error){
    if(current())finish(error.message);
  }
}

let opening=0;
async function selectEpisode(item){
  const attempt=++opening;
  // Disable the old audio callback before swapping episodes.
  resumeReady=false;
  player.pause();
  if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null;}
  if(translationJob?.target!==item)stopTranslation();
  if(alignmentJob?.target!==item)stopAlignment();
  episode=item||null;
  source='';
  if(!episode){transport();paintReader();return;}
  const stored=episode.local?await get('audio:'+episode.id):null;
  if(attempt!==opening)return;
  source=stored?(objectUrl=URL.createObjectURL(stored)):webAudio(episode.audio);
  const position=episode.position||0;
  const lines=episode.lines||[];
  lane=lines.findIndex(line=>validCue(line)&&line.start<=position&&position<line.end);
  if(lane<0){for(let i=lines.length-1;i>=0;i--)if(validCue(lines[i])&&lines[i].start<=position){lane=i;break;}}
  lane=Math.max(0,lane);
  text('title',episode.title||'播客精听');
  text('channel',episode.show||'英语播客');
  text('pdfLabel',episode.pdfName||'导入 PDF 文稿');
  if(source){
    const repeats=episode.loop?.mode==='sentence'&&validCue(lines[lane]);
    player.load(source,lines,{position,rate:prefs.rate||1,preload:'none'});
    player.configure({mode:repeats?'sentence':'episode',pauseAtEnd:false,a:null,b:null,skip:[]});
  }else{
    audio.removeAttribute('src');
    audio.load();
    report('这期节目需要重新导入有效的音频链接。');
  }
  paintReader();
}

function selectCue(index,play=false){
  const line=episode?.lines?.[index];
  if(!line)return;
  lane=index;
  paintSelection();
  if(!validCue(line)){player.pause();report('本句待对齐，可用「校准本句」标注起止时间。');return;}
  report('');
  const targetIndex=lane;
  player.sentence(targetIndex,play);
  lane=targetIndex;
  paintSelection();
  if(resumeReady)checkpoint(line.start,!play);
}
$('play').onclick=()=>{
  if(audio.paused){report('');void player.play()}else player.pause();
};
$('previous').onclick=()=>selectCue(lane-1,!audio.paused);
$('next').onclick=()=>selectCue(lane+1,!audio.paused);
panel.onclick=e=>{const target=e.target.closest('[data-cue]');if(target)selectCue(+target.dataset.cue,true);};
$('seek').oninput=e=>{seekChanged=true;text('elapsed',clock(+e.target.value));};
$('seek').onchange=e=>{const position=+e.target.value;seekChanged=false;player.seek(position);checkpoint(position,true);};
$('repeat').onclick=()=>{
  if(!episode||!validCue(episode.lines[lane]))return;
  const loop=player.options.mode!=='sentence';
  episode.loop={...episode.loop,mode:loop?'sentence':'episode'};
  player.configure({mode:episode.loop.mode});
  if(loop)player.sentence(lane,true);
  else void persist();
  transport();
};
$('speed').onclick=()=>{
  openSheet('播放速度','<div class="sheetRow">'+[.75,1,1.25,1.5,2].map(rate=>'<button class="option" data-rate="'+rate+'" aria-pressed="'+(rate===(prefs.rate||1))+'">'+rate+'×</button>').join('')+'</div>');
  for(const button of document.querySelectorAll('[data-rate]'))button.onclick=()=>{
    prefs.rate=+button.dataset.rate;
    player.configure({rate:prefs.rate});
    void persist();
    $('sheet').close();
  };
};
for(const kind of ['focus','full'])$(kind+'View').onclick=()=>{
  view=kind;
  prefs.readingView=kind;
  paintReader();
  void persist();
};

function findExisting(item){
  return Object.values(library).find(ep=>ep.id===item.id || item.guid&&item.guid===ep.guid || item.audio&&item.audio===ep.audio);
}
async function useEpisode(item){
  operation++;
  const isTea=item.guid===TEA_GUID;
  if(isTea)item={...item,id:'bbc-tea',title:'Talking about tea',audio:TEA_AUDIO};
  if(!canImport(item.id)||!address(item.audio))throw Error('这期节目的播放地址无效。请换用公开 HTTPS 音频链接。');
  const found=findExisting(item);
  const entry=found||{id:item.id,title:item.title,show:item.show||'',audio:item.audio,guid:item.guid||'',duration:item.duration||null,lines:[],position:0};
  library[entry.id]=entry;
  prefs.last=entry.id;
  await selectEpisode(entry);
  await persist();
}
async function episodesFrom(url){
  if(/\.(mp3|m4a|aac|ogg|wav|opus)$/i.test(url.pathname)){
    let title=url.pathname.split('/').pop();
    try{title=decodeURIComponent(title)}catch{}
    return [{id:url.href,title:title||'播客音频',show:url.hostname,audio:url.href}];
  }
  if(url.hostname==='podcasts.apple.com'&&url.searchParams.get('i')==='1000804352799'&&/\/id1742967932\/?$/.test(url.pathname)){
    return [{id:'bbc-tea',title:'Talking about tea',show:'BBC Learning English',audio:TEA_AUDIO,guid:TEA_GUID}];
  }
  if(url.hostname!=='podcasts.apple.com'&&location.hostname!==PRIVATE_STUDY_HOST){
    try{
      const {readPublicFeed}=await import('./feed.js');
      return await readPublicFeed(url);
    }catch{
      // Sources that limit browsers may still be available through the fixed resolver.
    }
  }
  const response=await fetch(PODCAST_API,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:url.href}),
    signal:AbortSignal.timeout(20000),credentials:'same-origin'
  });
  const info=await response.json().catch(()=>({error:'播客解析服务暂不可用。'}));
  if(!response.ok)throw Error(info.error||'暂时无法解析这个链接。');
  if(!Array.isArray(info.episodes)||!info.episodes.length)throw Error('这个链接里没有找到可播放的单集。');
  return info.episodes;
}

$('importForm').onsubmit=async event=>{
  event.preventDefault();
  const target=address($('podcastUrl').value.trim());
  if(!target)return report('请粘贴完整的 HTTPS 播客链接。');
  const attempt=++operation;
  $('resolve').disabled=true;
  report('正在查找音频…');
  try{
    const options=await episodesFrom(target);
    if(operation!==attempt)return;
    if(options.length===1)await useEpisode(options[0]);
    else{
      openSheet('选择一期节目','<div id="choices"></div>');
      for(const item of options){
        const button=document.createElement('button');
        button.className='option';
        button.textContent=item.title||'未命名单集';
        button.onclick=async()=>{
          try{await useEpisode(item);$('sheet').close();report('音频已就绪，可以继续导入 PDF。')}
          catch(error){report(error.message)}
        };
        $('choices').append(button);
      }
    }
    report(options.length===1?episode?.lines?.length?'节目已打开。':'音频已就绪，可以继续导入 PDF。':'请选择要精听的单集。');
  }catch(error){if(operation===attempt)report(error.name==='TimeoutError'?'查找音频超时，请重试。':error.message);}
  finally{$('resolve').disabled=false;}
};

function splitPdf(text){
  return text.split(/\n+/).flatMap(row=>{
    const match=row.match(/^([\p{Lu}][\p{L} '-]{0,30}):\s+/u);
    return parseTranscript(match?row.slice(match[0].length):row).map(line=>match?{...line,speaker:match[1]}:line);
  });
}
$('pdfFile').onchange=async event=>{
  const file=event.target.files[0];
  event.target.value='';
  if(!file)return;
  if(!episode)return report('请先导入播客链接，再选择这一期的 PDF。');
  const target=episode,request=++fileRequest;
  report('正在读取 PDF…');
  try{
    const {readPdfTranscript}=await import('./pdf-transcript.js');
    const result=await readPdfTranscript(file,(page,total)=>{
      if(request===fileRequest&&episode===target)report('正在读取 PDF · '+page+' / '+total+' 页');
    });
    if(request!==fileRequest||episode!==target)return;
    const lines=splitPdf(result);
    if(!lines.length)throw Error('PDF 中没有找到可精听的文字。');
    pdfDraft={target,lines,name:file.name};
    openSheet('导入 PDF 文稿','<p class="note" id="pdfCount"></p><p id="pdfExample"></p><button class="primary" id="confirmPdf">使用这份文稿</button>');
    text('pdfCount',file.name+' · '+lines.length+' 句');
    text('pdfExample',lines[0].text);
    $('confirmPdf').onclick=async()=>{
      if(pdfDraft?.target!==episode)return;
      stopTranslation();
      stopAlignment();
      if(audio.readyState)checkpoint(audio.currentTime,true);
      target.lines=mergeImportedTranscript(target.lines||[],pdfDraft.lines);
      target.pdfName=pdfDraft.name;
      pdfDraft=null;
      await selectEpisode(target);
      await persist();
      $('sheet').close();
      const count=target.lines.filter(validCue).length;
      report('已导入 '+target.lines.length+' 句。'+(count<target.lines.length?'没有时间轴的句子可逐句校准。':''));
      translateEpisode(target);
    };
    report('');
  }catch(error){if(request===fileRequest&&episode===target)report(error.message);}
};

$('cueTiming').onclick=()=>{
  const line=episode?.lines?.[lane];
  if(!line)return;
  const target=episode,position=audio.currentTime||target.position||0;
  openSheet('校准本句','<p id="editSentence"></p><label>句首（秒）<input class="dialogInput" type="number" min="0" step=".05" id="cueFrom"></label>'+
    '<label>句尾（秒）<input class="dialogInput" type="number" min="0" step=".05" id="cueTo"></label>'+
    '<div class="sheetRow"><button id="markFrom" class="option">播放位置作句首</button><button id="markTo" class="option">播放位置作句尾</button></div>'+
    '<button id="saveCue" class="primary">保存时间轴</button><p id="cueError" role="status" class="note"></p>');
  text('editSentence',line.text);
  $('cueFrom').value=line.start??position.toFixed(2);
  $('cueTo').value=line.end??'';
  for(const [id,field] of [['markFrom','cueFrom'],['markTo','cueTo']])$(id).onclick=()=>{$(field).value=audio.currentTime.toFixed(2)};
  $('saveCue').onclick=async()=>{
    if(episode!==target||!target.lines.includes(line))return;
    try{
      Object.assign(line,checkedTiming($('cueFrom').value,$('cueTo').value,audio.duration||target.duration));
      player.lines=target.lines;
      await persist();
      $('sheet').close();
      paintReader();
      report('已保存本句时间轴。');
    }catch(error){text('cueError',error.message);}
  };
};

function installUpdate(){
  if(!updateRegistration?.waiting)return false;
  updateInProgress=true;
  updateRegistration.waiting.postMessage({type:'activate-update'});
  return true;
}
$('update').onclick=async()=>{
  if(!$('update').disabled&&'serviceWorker'in navigator){
    $('update').disabled=true;
    report('正在检查更新…');
    try{
      updateRegistration??=await navigator.serviceWorker.getRegistration();
      if(!updateRegistration){report('应用缓存尚未就绪，可稍后重试。');return;}
      if(installUpdate())return;
      const job=await updateRegistration.update();
      if(installUpdate())return;
      const worker=job.installing;
      if(worker){
        worker.addEventListener('statechange',()=>{
          if(worker.state==='installed')installUpdate();
          else if(worker.state==='redundant')report('更新下载未完成，请稍后重试。');
        });
        report('正在下载新版…');
      }else report('已是最新版本。');
    }catch{report('当前无法检查更新，请联网后重试。');}
    finally{$('update').disabled=false}
  }else if(!('serviceWorker'in navigator))location.reload();
};
if('serviceWorker'in navigator){
  navigator.serviceWorker.addEventListener('controllerchange',()=>{if(updateInProgress)location.reload()});
  navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).then(registration=>{
    updateRegistration=registration;
    if(registration.waiting)text('update','更新可用');
    registration.addEventListener('updatefound',()=>registration.installing?.addEventListener('statechange',()=>{
      if(registration.waiting&&!updateInProgress)text('update','更新可用');
    }));
  }).catch(()=>{});
}

const boot=Promise.all([get('library'),get('prefs')]).then(async ([localLibrary,localPrefs])=>{
  library=localLibrary||{};
  prefs=localPrefs||{};
  view=prefs.readingView==='full'?'full':'focus';
  const initial=library[prefs.last]||Object.values(library)[0];
  await selectEpisode(initial);
  const url=new URLSearchParams(location.search).get('url')||new URLSearchParams(location.search).get('text');
  if(url)$('podcastUrl').value=url;
  if(privateSite){
    // Local playback is interactive before the authenticated refresh starts.
    const originalOperation=operation;
    const allowPull=()=>audio.paused&&!translationJob&&!alignmentJob&&!$('sheet').open;
    const hydrate=()=>{
      view=prefs.readingView==='full'?'full':'focus';
      const item=library[prefs.last]||Object.values(library)[0];
      if(item&&item!==episode)void selectEpisode(item);
      else paintReader();
    };
    const {openCloud}=await import('./cloud.js');
    cloud=await openCloud({library,prefs,get,put,putAll,report(){},onHydrate:hydrate,allowPull});
    cloud?.start();
    if(operation===originalOperation)hydrate();
  }
}).catch(()=>report('浏览器存储暂不可用。请关闭隐私浏览后重试。'));
void boot;
