import {Player,get,put,putAll,readStartup,saveWorkspace,parseTranscript,alignTranscript} from './engine.js';
import {checkedTiming,mergeImportedTranscript,reviewedLine,transcriptIssues} from './listen-data.js';
import {sameValue} from './merge-sync.js';
import {editSegments,prepareSegments,segmentTimeline} from './segments.js';
import * as runtime from './runtime.js';

const $=id=>document.getElementById(id);
const {PODCAST_API,PRIVATE_STUDY_HOST,RESUME_API=''}=runtime;
const clock=value=>Number.isFinite(value)?Math.floor(value/60)+':'+String(Math.floor(value%60)).padStart(2,'0'):'–:––';
const audio=$('audio');
const panel=$('readingArea');
const seek=$('seek');
const sheet=$('sheet');
const dock=$('playerBar');
const validCue=line=>line&&Number.isFinite(line.start)&&Number.isFinite(line.end)&&line.end>line.start&&line.start>=0;
const text=(id,value)=>{
  const element=$(id);
  if(element.textContent!==value)element.textContent=value;
};
const attribute=(element,name,value)=>{
  if(element.getAttribute(name)!==value)element.setAttribute(name,value);
};
const disable=(id,disabled)=>{
  const element=$(id);
  if(element.disabled!==disabled)element.disabled=disabled;
};
const report=value=>text('status',value);
const updateFeedback=value=>text('updateStatus',value);
const sourceFeedback=(id,value,error=false)=>{
  $(id).toggleAttribute('data-error',error);
  text(id,value);
};
const privateSite=location.hostname===PRIVATE_STUDY_HOST;
let sheetTrigger;
const openSheet=(title,html,trigger=document.activeElement)=>{
  if(!sheet.open)sheetTrigger=trigger;
  text('sheetTitle',title);
  $('sheetBody').innerHTML=html;
  if(!sheet.open)sheet.showModal();
  $('sheetBody').scrollTop=0;
  $('sheetTitle').focus({preventScroll:true});
};
function address(value){
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password?url:null}
  catch{return null}
}
function webAudio(value){return address(value)?.href||''}
function canImport(id){return typeof id==='string'&&id.length<=2040&&!['__proto__','constructor','prototype'].includes(id);}

let library={},prefs={},episode,lane=-1,view='segment',resumeReady=false;
let studySegments=[],segmentOwners=[],renderedSegment,finishedRange;
let preview=null,browsing=false,selectedRow=null;
let pendingSeekSave;
let cloud,source,objectUrl,operation=0,lastWrite=0,seekChanged=false,fileRequest=0;
let deviceSync,deviceCode='',deviceStatus='';
let storedDeviceCode='',restoringDevice=false;
let pdfDraft=null,updateRegistration,updateInProgress=false,importing=false,readingPdf=false,readingAudio=false;
let activeController=navigator.serviceWorker?.controller,updateInAnotherTab=false;
let translationJob,alignmentJob;
let libraryState='loading',savedWorkspace={library:{},prefs:{}},saveQueue=Promise.resolve();
let fitRequest,seekPreviewTime=-1,seekPreviewDuration=-1;
let mediaClock='',nowSubtitle='添加或恢复节目';
const TEA_GUID='urn:bbc:podcast:p0pq6mng';
const TEA_AUDIO='https://downloads.bbc.co.uk/learningenglish/realeasyenglish/261127_REE_tea_download.mp3';
const RESUME_EPISODE='bbc-tea';
const BBC_COVER='./bbc-easy-english.png';
const isImmersed=()=>prefs.immersive===true&&Boolean(episode);
const readerView=()=>isImmersed()&&view==='full'?(prefs.focusedView==='segment'?'segment':'focus'):view;
const textMode=()=>[episode?.displayMode,prefs.textMode].find(mode=>['listen','english','bilingual'].includes(mode))||
  (prefs.bilingual===true?'bilingual':'english');
const inSegmentView=()=>readerView()==='segment';
const currentSegment=()=>studySegments[segmentOwners[lane]];

function rebuildSegments(){
  studySegments=episode?segmentTimeline(episode.lines||[],episode.segmentPlan,resumeReady?audio.duration||episode.duration:episode.duration):[];
  segmentOwners=[];
  for(const [i,segment] of studySegments.entries())for(const index of segment.indices)segmentOwners[index]=i;
}
function prepareEpisode(item){
  if(!item?.lines?.length)return false;
  const prepared=prepareSegments(item);
  const changed=prepared.lines!==item.lines||prepared.segmentPlan!==item.segmentPlan;
  Object.assign(item,prepared);
  return changed;
}
function unitRange(){
  if(inSegmentView())return currentSegment()?.range;
  const cue=episode?.lines?.[lane];
  return validCue(cue)?{start:cue.start,end:cue.end}:null;
}
function sameRange(a,b){return Boolean(a&&b&&a.start===b.start&&a.end===b.end);}

function coverFor(item){
  const isBBC=!item||item.id==='bbc-tea'||item.guid===TEA_GUID||
    /^(?:real easy english|learning easy english)$/i.test(String(item.show||'').trim());
  return isBBC?BBC_COVER:address(item.cover)?.href||'';
}
function paintCover(img,art){
  const frame=img.parentElement;
  const same=img.getAttribute('src')===art;
  frame.hidden=!art||(same&&img.complete&&!img.naturalWidth);
  frame.toggleAttribute('data-bbc',art===BBC_COVER);
  img.onerror=()=>{frame.hidden=true;};
  if(!art){img.removeAttribute('src');return;}
  img.referrerPolicy='no-referrer';
  img.decoding='async';
  if(!same)img.src=art;
}
function paintEpisodeCovers(){
  const art=episode?coverFor(episode):'';
  paintCover($('episodeCover'),art);
  paintCover($('nowCover'),art);
  return art;
}

function persist(options,workspace={library,prefs}){
  if(libraryState!=='ready')return Promise.resolve(false);
  const afterSeek=Boolean(pendingSeekSave);
  clearTimeout(pendingSeekSave);
  pendingSeekSave=null;
  const snapshot=structuredClone(workspace);
  saveQueue=saveQueue.then(async()=>{
    if(privateSite&&!options&&!Object.keys(snapshot.prefs.removedEpisodes||{}).length)
      await putAll([['library',snapshot.library],['prefs',snapshot.prefs]]);
    else await saveWorkspace(savedWorkspace,snapshot,options);
    savedWorkspace=snapshot;
    if(afterSeek){
      void cloud?.flush();
      void deviceSync?.flush();
    }else{
      cloud?.schedule();
      deviceSync?.schedule();
    }
    return true;
  }).catch(()=>{
    report('浏览器暂时无法保存学习进度。');
    return false;
  });
  return saveQueue;
}
function checkpoint(position,force=false){
  if(preview)return;
  if(force&&(audio.seeking||!resumeReady)&&episode&&savedWorkspace.library[episode.id]?.positionAt!==episode.positionAt)return persist();
  if(resumeReady&&!audio.seeking)return savePosition(position,force);
}
function saveSeek(position){
  lastWrite=Date.now();
  savePosition(position,false,true);
  clearTimeout(pendingSeekSave);
  pendingSeekSave=setTimeout(()=>void persist(),160);
}
function savePosition(position,force=false,exact=false){
  if(!episode||!Number.isFinite(position))return;
  const line=episode.lines?.[lane];
  const previous=episode.resumeCue;
  const segmentId=currentSegment()?.id;
  const cueChanged=line&&(previous?.index!==lane||previous.lineId!==line.id||previous.text!==line.text||previous.speaker!==(line.speaker||'')||previous.segmentId!==segmentId);
  const changed=cueChanged||Math.abs((episode.position||0)-position)>(exact?0:.12);
  if(changed){
    episode.position=position;
    episode.positionAt=Math.max(Date.now(),(episode.positionAt||0)+1);
    if(line)episode.resumeCue={index:lane,text:line.text,speaker:line.speaker||'',lineId:line.id,...(segmentId?{segmentId}:{})};
    else delete episode.resumeCue;
  }
  const stored=savedWorkspace.library[episode.id];
  const dirty=stored?.positionAt!==episode.positionAt;
  if(dirty&&(force||Date.now()-lastWrite>10000)){
    lastWrite=Date.now();
    return persist().then(saved=>{
      if(force&&saved){
        void cloud?.flush();
        void deviceSync?.flush();
      }
      return saved;
    });
  }else if(force){
    void deviceSync?.flush();
    return saveQueue;
  }
}
function paintSeek(position,duration){
  const end=Number.isFinite(duration)&&duration>0?duration:1;
  const fill=(Math.min(100,Math.max(0,100*position/end))).toFixed(2)+'%';
  if(seek.style.getPropertyValue('--position')!==fill)seek.style.setProperty('--position',fill);
  if(seekPreviewTime!==Math.floor(position)||seekPreviewDuration!==Math.floor(end)){
    seekPreviewTime=Math.floor(position);
    seekPreviewDuration=Math.floor(end);
    attribute(seek,'aria-valuetext',clock(position)+(end>1?' / '+clock(end):''));
  }
  text('elapsed',clock(position));
}
function paintMediaSession(state,position,duration){
  const session=navigator.mediaSession;
  if(!session)return;
  const available=Boolean(source)&&Number.isFinite(duration)&&duration>0;
  const playback=source?(state.playing?'playing':'paused'):'none';
  const key=available?[playback,duration,Math.floor(position),state.rate].join(':'):playback;
  if(mediaClock===key)return;
  mediaClock=key;
  try{
    if(session.playbackState!==playback)session.playbackState=playback;
    session.setPositionState?.(available?{duration,position:Math.min(duration,Math.max(0,position)),playbackRate:state.rate}:undefined);
  }catch{}
}
const player=new Player(audio,{
  mediaActions:{
    play:()=>playCurrent(),
    previoustrack:()=>inSegmentView()?stepSegment(-1):stepTimedCue(-1),
    nexttrack:()=>inSegmentView()?stepSegment(1):stepTimedCue(1),
    seekto:event=>commitSeek(event.seekTime),
    seekforward:event=>commitSeek(currentPosition()+(event.seekOffset||10)),
    seekbackward:event=>commitSeek(currentPosition()-(event.seekOffset||10)),
  },
  onState(state){
    if(preview){
      if($('previewStatus'))text('previewStatus',state.playing?'正在试听…':state.rangeEnded?'试听结束，可调整后再听。':'试听已暂停');
      return;
    }
    const position=resumeReady?state.position:episode?.position||0;
    const duration=(resumeReady&&state.duration)||Number(episode?.duration);
    text('duration',clock(duration>0?duration:NaN));
    const max=String(duration>0?duration:1);
    if(seek.max!==max)seek.max=max;
    if(!seekChanged){
      if(Math.abs(seek.valueAsNumber-position)>=.025)seek.value=String(position);
      paintSeek(position,duration);
    }
    const clipEnded=Boolean(source&&state.rangeEnded);
    const ended=Boolean(source&&!clipEnded&&!state.playing&&isComplete(position,duration));
    const held=Boolean(source&&!clipEnded&&!ended&&state.held);
    const feedback=clipEnded?'片段已播完，播放可重听。':ended?'节目已播完，播放可从头重听。':held?'句末已暂停，播放可继续下一句。':'';
    const loopNotice=state.waiting?'循环间隔 · 点暂停可停止':state.range?.loop?episode?.loop?.mode==='ab'?'A–B 循环':'片段循环':player.options.mode==='sentence'&&!state.range?'单句循环':'';
    text('nowChannel',clipEnded?'片段已播完 · 可重听':ended?'已播完 · 可重听':held?'句末已暂停':loopNotice||nowSubtitle);
    text('playerNotice',feedback);
    $('play').toggleAttribute('data-playing',state.playing||state.waiting);
    $('play').toggleAttribute('data-buffering',state.playing&&audio.readyState<3);
    attribute($('play'),'aria-label',state.playing||state.waiting?'暂停':clipEnded?'重听片段':ended?'从头重听':held?'继续下一句':position>0?'继续播放':'播放');
    paintUnitProgress(position,duration);
    if(inSegmentView())paintCueInfo(position);
    if(clipEnded&&finishedRange!==state.range){
      finishedRange=state.range;
      void savePosition(Number.isFinite(player.rangeEnd())?player.rangeEnd():position,true,true);
    }else if(!clipEnded)finishedRange=null;
    paintMediaSession(state,position,duration);
    if(state.playing)checkpoint(state.position);
    transport();
  },
  onSentence(index){if(!preview&&index>=0&&index!==lane){lane=index;paintSelection();followCurrent();}},
  onError(){
    if(preview&&$('cueError'))text('cueError','试听加载失败，请检查音频后重试。');
    else if(episode&&source)report(episode.local?'这段本地音频无法播放。请重试，或检查文件格式。':'音频暂时无法播放，请检查网络或重新导入公开音频链接。');
  }
});
audio.addEventListener('loadedmetadata',()=>{
  resumeReady=true;
  if(episode&&Number.isFinite(audio.duration)&&audio.duration>0&&Math.abs((episode.duration||0)-audio.duration)>.1){
    episode.duration=audio.duration;
    rebuildSegments();
    paintSelection(false);
    void persist();
  }
});
audio.addEventListener('pause',()=>{if(resumeReady&&audio.readyState)checkpoint(audio.currentTime,true);});
audio.addEventListener('playing',()=>{
  if(preview||!episode||Date.now()-(episode.lastPlayedAt||0)<60000)return;
  episode.lastPlayedAt=Date.now();
  void persist();
});
audio.addEventListener('ended',()=>{if(!preview&&resumeReady&&audio.readyState&&!player.range?.loop&&player.options.mode!=='sentence')void savePosition(audio.currentTime,true,true);});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)checkpoint(audio.currentTime,true);
  else if(audio.paused)void cloud?.flush(true);
  if(!document.hidden)void deviceSync?.refresh();
});
addEventListener('pagehide',()=>{
  if(pendingSeekSave&&episode&&savedWorkspace.library[episode.id]?.positionAt!==episode.positionAt)void persist();
  else if(resumeReady)checkpoint(audio.currentTime,true);
  else void deviceSync?.flush();
});
addEventListener('online',()=>void deviceSync?.refresh());
addEventListener('pageshow',event=>{if(event.persisted)void deviceSync?.refresh();});
$('dismiss').onclick=()=>sheet.close();
sheet.addEventListener('close',()=>{
  finishPreview();
  if(sheet.open)return;
  pdfDraft=null;
  if(sheetTrigger){
    const opener=sheetTrigger.isConnected&&!sheetTrigger.hidden&&!sheetTrigger.disabled?sheetTrigger:panel;
    opener.focus({preventScroll:true});
  }
  sheetTrigger=null;
});

let transportKey;
function transport(){
  const lines=episode?.lines||[];
  const line=lines[lane];
  const bySegment=inSegmentView();
  const at=bySegment?segmentOwners[lane]:lane;
  const count=bySegment?studySegments.length:lines.length;
  const range=unitRange(),timed=Boolean(validCue(line));
  const repeating=Boolean(player.range?.loop||player.options.mode==='sentence');
  const arm=episode?.loop?.mode==='ab'&&player.range?.loop;
  const canSeek=Boolean(source&&(audio.duration>0&&Number.isFinite(audio.duration)||episode?.duration>0));
  const rate=prefs.rate||1;
  const key=[Boolean(source),bySegment,at,count,Boolean(range),timed,repeating,arm,player.options.pauseAtEnd,canSeek,rate,episode?.loop?.mode].join('|');
  if(key===transportKey)return;
  transportKey=key;
  const label=bySegment?'段':'句';
  disable('play',!source);
  disable('speed',!source);
  disable('previous',!count||at==null||at<=0);
  disable('next',!count||at==null||at>=count-1);
  disable('repeat',!source||!range&&!repeating);
  disable('playUnit',!source||!range);
  disable('loopSettings',!source);
  const repeatLabel=repeating?'关闭'+(arm?' A–B ':player.range?.loop?'本段':'本句')+'循环':'本'+label+'循环';
  for(const [id,value] of [['previous','上一'+label],['next','下一'+label],['repeat',repeatLabel]]){
    attribute($(id),'aria-label',value);
    attribute($(id),'title',value+(id==='repeat'?' (R)':id==='previous'?' (←)':' (→)'));
  }
  attribute($('repeat'),'aria-pressed',String(repeating));
  disable('sentencePause',!source||!timed||repeating);
  attribute($('sentencePause'),'aria-pressed',String(player.options.pauseAtEnd&&!repeating));
  disable('seek',!canSeek);
  text('speed',rate+'×');
  attribute($('speed'),'aria-label','播放速度，'+rate+' 倍');
}
function paintUnitProgress(position,duration){
  const range=unitRange(),meter=$('unitMeter');
  const end=range?.end??duration;
  const length=range&&Number.isFinite(end)?end-range.start:0;
  meter.hidden=!(length>0)||readerView()==='full';
  if(meter.hidden)return;
  const value=Math.max(0,Math.min(length,position-range.start));
  const progress=$('unitProgress');
  if(progress.max!==length)progress.max=length;
  if(Math.abs(progress.value-value)>=.02)progress.value=value;
  text('unitProgressTime',clock(value)+' / '+clock(length));
}
function showTranslation(element,line){
  const translation=line.zh||'';
  const hidden=!line.zh||(element.id==='translated'&&textMode()!=='bilingual');
  const changed=element.textContent!==translation||element.hidden!==hidden;
  if(element.textContent!==translation)element.textContent=translation;
  element.hidden=hidden;
  return changed;
}
function fitSentence(){
  fitRequest=undefined;
  const original=$('original'),translated=$('translated'),expand=$('expandSentence');
  if(!original||!translated||!panel.clientHeight){expand.hidden=true;return;}
  const frame=original.parentElement;
  frame.removeAttribute('data-preview');
  original.style.removeProperty('--fit-size');
  translated.style.removeProperty('--fit-size');
  const bounds=getComputedStyle(panel);
  const room=panel.clientHeight-parseFloat(bounds.paddingTop)-parseFloat(bounds.paddingBottom);
  const fits=()=>frame.getBoundingClientRect().height<=room+1;
  if(fits()){expand.hidden=true;return;}

  const entries=[[original,22],[translated,15]].filter(([element])=>!element.hidden)
    .map(([element,floor])=>[element,parseFloat(getComputedStyle(element).fontSize),floor]);
  const sizeAt=fraction=>{
    for(const [element,max,floor] of entries){
      element.style.setProperty('--fit-size',(floor+(max-floor)*fraction)+'px');
    }
  };
  sizeAt(0);
  if(fits()){
    let lower=0,upper=1;
    for(let step=0;step<6;step++){
      const candidate=(lower+upper)/2;
      sizeAt(candidate);
      if(fits())lower=candidate;
      else upper=candidate;
    }
    sizeAt(lower);
    expand.hidden=true;
    return;
  }

  // Keep a readable preview of both languages on short screens and long cues.
  frame.toggleAttribute('data-preview',true);
  const bilingual=!translated.hidden;
  const gap=bilingual?8:0;
  const translationHeight=bilingual?Math.max(parseFloat(getComputedStyle(translated).lineHeight),(room-gap)*.40):0;
  for(const [element,space] of [[original,room-gap-translationHeight],[translated,translationHeight]]){
    if(element.hidden)continue;
    const lineHeight=parseFloat(getComputedStyle(element).lineHeight);
    element.style.setProperty('--preview-lines',Math.max(1,Math.floor(space/lineHeight)));
  }
  text('expandSentence',bilingual?'展开双语':'展开原文');
  expand.hidden=false;
}
function scheduleSentenceFit(){
  if(fitRequest===undefined)fitRequest=requestAnimationFrame(fitSentence);
}
if('ResizeObserver'in globalThis)new ResizeObserver(scheduleSentenceFit).observe(panel);
else addEventListener('resize',scheduleSentenceFit);

const readerHeading=$('reader').querySelector('.readerHeading');
let layoutFrame;
function measureLayout(){
  layoutFrame=undefined;
  const clearance=Math.ceil(innerHeight-dock.getBoundingClientRect().top);
  const head=readerHeading.offsetHeight,foot=$('readerFoot').offsetHeight,meter=$('unitMeter').offsetHeight;
  const compact=matchMedia('(orientation: landscape) and (max-height: 510px)').matches;
  const height=(compact?Math.max(head,foot)+22:head+foot+39)+meter;
  for(const [name,value] of [['--player-clearance',clearance+'px'],['--measured-reader-clearance',height+'px']]){
    const style=document.body.style;
    if(style.getPropertyValue(name)!==value)style.setProperty(name,value);
  }
}
function scheduleLayout(){if(layoutFrame===undefined)layoutFrame=requestAnimationFrame(measureLayout);}
if('ResizeObserver'in globalThis){
  const observer=new ResizeObserver(scheduleLayout);
  for(const control of [dock,readerHeading,$('readerFoot'),$('unitMeter')])observer.observe(control);
}else scheduleLayout();
addEventListener('resize',scheduleLayout);
$('expandSentence').onclick=()=>{
  const line=episode?.lines?.[lane];
  if(!line)return;
  if(!audio.paused)player.pause();
  const bilingual=textMode()==='bilingual'&&Boolean(line.zh);
  openSheet(bilingual?'本句双语':'本句原文','<p class="expandedOriginal" id="expandedOriginal" lang="en"></p>'+
    (bilingual?'<p class="expandedTranslation" id="expandedTranslation" lang="zh-CN"></p>':''),$('expandSentence'));
  text('expandedOriginal',line.text);
  if(bilingual)text('expandedTranslation',line.zh);
};
function paintTranslationControls(){
  const lines=episode?.lines||[];
  const active=!!translationJob&&translationJob.target===episode;
  const mode=textMode();
  panel.toggleAttribute('data-original-only',mode!=='bilingual');
  for(const [id,value] of [['listenText','listen'],['englishText','english'],['bilingual','bilingual']]){
    attribute($(id),'aria-pressed',String(mode===value));
  }
  $('translate').hidden=mode==='listen'||!lines.some(line=>!line.zh)&&!active;
  $('translate').disabled=active||!!alignmentJob;
  text('translate',active?'翻译中…':lines.some(line=>line.zh)?'继续翻译':'生成译文');
  $('align').hidden=mode==='listen'||!source||!lines.some(line=>!validCue(line));
  $('align').disabled=active||!!alignmentJob;
  text('align',alignmentJob?'对齐中…':'自动对齐');
}
function drawSegment(segment,lines){
  const frame=document.createElement('div');
  const translations=document.createElement('div');
  frame.className='segmentFrame';
  translations.className='segmentTranslations';
  translations.lang='zh-CN';
  let lastSpeaker;
  for(const index of segment.indices){
    const line=lines[index];
    const row=document.createElement('button');
    row.type='button';
    row.tabIndex=-1;
    row.className='segmentLine';
    row.dataset.cue=index;
    if(line.speaker&&line.speaker!==lastSpeaker){
      const speaker=document.createElement('small');
      speaker.className='segmentSpeaker';
      speaker.textContent=line.speaker;
      row.append(speaker);
    }
    lastSpeaker=line.speaker;
    const english=document.createElement('span');
    english.lang='en';
    english.textContent=line.text;
    row.append(english);
    frame.append(row);
    const translation=document.createElement('p');
    translation.className='translation';
    translation.dataset.segmentTranslation=index;
    showTranslation(translation,line);
    translations.append(translation);
  }
  frame.append(translations);
  panel.replaceChildren(frame);
  panel.scrollTop=0;
}
function paintCueInfo(position){
  const lines=episode?.lines||[];
  const line=lines[lane];
  if(!line)return;
  const segment=inSegmentView()?currentSegment():null;
  const blind=textMode()==='listen';
  const review=!blind&&(line.confidence==='low'||segment?.check);
  const info=[segment?'第 '+(segmentOwners[lane]+1)+' / '+studySegments.length+' 段':(lane+1)+' / '+lines.length,
    segment?clock(position):validCue(line)?clock(line.start):'待对齐',blind?'':line.speaker,
    segment&&!segment.range?'待对齐':review?'需核对':!blind&&line.confidence==='high'?'自动对齐':''].filter(Boolean);
  $('cue').toggleAttribute('data-review',review);
  text('cue',info.join('  ·  '));
}
function paintSelection(resetScroll=true){
  const lines=episode?.lines||[];
  const line=lines[lane];
  if(!line)return transport();
  paintCueInfo(currentPosition());
  $('focusProgress').max=lines.length;
  $('focusProgress').value=lane+1;
  const original=$('original');
  const originalChanged=original&&original.textContent!==line.text;
  if(originalChanged){
    original.textContent=line.text;
    original.parentElement.toggleAttribute('data-long',line.text.length>116);
  }
  const translated=$('translated');
  const translationChanged=translated&&showTranslation(translated,line);
  if(originalChanged||translationChanged)scheduleSentenceFit();
  if(inSegmentView()&&textMode()!=='listen'&&currentSegment()!==renderedSegment){
    renderedSegment=currentSegment();
    if(renderedSegment)drawSegment(renderedSegment,lines);
  }
  if(readerView()==='full'||inSegmentView()){
    const prior=selectedRow;
    const selected=readerView()==='full'&&panel.classList.contains('is-full')?panel.children[lane]:panel.querySelector('[data-cue="'+lane+'"]');
    selectedRow=selected;
    if(prior!==selected){
      if(prior){prior.tabIndex=-1;prior.removeAttribute('aria-current');}
      if(selected){selected.tabIndex=0;selected.setAttribute('aria-current','true');}
    }
  }else if(resetScroll)panel.scrollTop=0;
  $('cueTiming').hidden=textMode()==='listen';
  paintUnitProgress(currentPosition(),episode.duration||audio.duration);
  transport();
}
function locateCurrent(){
  setBrowsing(false);
  const current=selectedRow;
  if(!current)return;
  panel.scrollTop=current.offsetTop-(panel.clientHeight-current.offsetHeight)/2;
}
function followCurrent(){
  if(browsing||audio.paused||readerView()!=='full'||textMode()==='listen')return;
  const row=selectedRow;
  if(!row)return;
  const top=row.offsetTop,bottom=top+row.offsetHeight;
  const current=panel.scrollTop,height=panel.clientHeight,inset=10;
  let next=current;
  if(row.offsetHeight+2*inset>=height||top<current+inset)next=top-inset;
  else if(bottom>current+height-inset)next=bottom-height+inset;
  if(Math.abs(next-current)>1)panel.scrollTo({top:Math.max(0,next),
    behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
}
function setBrowsing(value){
  browsing=value;
  text('locate',value?'回到播放处':'定位本句');
  $('locate').toggleAttribute('data-away',value);
}
function browseTranscript(){
  if(panel.classList.contains('is-full')&&!browsing){
    panel.scrollTo({top:panel.scrollTop,behavior:'instant'});
    setBrowsing(true);
  }
}
for(const type of ['wheel','touchmove'])panel.addEventListener(type,browseTranscript,{passive:true});
panel.addEventListener('pointerdown',event=>{
  if(event.target===panel&&event.offsetX>=panel.clientWidth)browseTranscript();
});
panel.addEventListener('keydown',event=>{
  if(['PageUp','PageDown','ArrowUp','ArrowDown','Home','End'].includes(event.key))browseTranscript();
});
function focusSource(){
  if(isImmersed())toggleImmersion();
  $('sources').open=true;
  (episode?$('pdfFile'):$('podcastUrl')).focus();
}
function emptyReader(){
  const art=document.createElement('div');
  art.className='emptyArt podcastArt';
  art.setAttribute('aria-hidden','true');
  const cover=document.createElement('img');
  cover.alt='';
  art.append(cover);
  paintCover(cover,coverFor(episode));
  const content=document.createElement('div');
  content.className='emptyContent';
  const headline=document.createElement('h3');
  const canResume=!episode&&Boolean(RESUME_API);
  headline.textContent=episode?'导入这期的文稿':restoringDevice?'正在恢复续听':canResume?'继续上次学习':'开始精听';
  const hint=document.createElement('p');
  hint.textContent=episode?'添加文稿后，可逐句查看原文和译文。':restoringDevice?
    '正在读取上次的节目和播放位置…':canResume?
    '这台设备还没有节目。可以连接私密续听链接，或导入新节目。':'导入播客链接或音频，再添加这期的文稿。';
  if(restoringDevice)hint.setAttribute('role','status');
  const actions=document.createElement('div');
  actions.className='sheetRow';
  if(canResume&&!restoringDevice){
    const restore=document.createElement('button');
    restore.type='button';
    restore.className='emptyAction';
    restore.textContent='恢复续听';
    restore.onclick=()=>openDeviceSheet(restore);
    actions.append(restore);
  }
  const action=document.createElement('button');
  action.type='button';
  action.className=canResume?'option importAction':'emptyAction importAction';
  action.textContent=episode?'选择文稿':'填写播客链接';
  action.onclick=()=>{
    focusSource();
    if(episode)$('pdfFile').click();
  };
  actions.append(action);
  content.append(headline,hint,actions);
  panel.append(art,content);
}
function paintReader(){
  const lines=episode?.lines||[];
  const display=readerView();
  const blind=textMode()==='listen'&&lines.length>0;
  renderedSegment=null;
  selectedRow=null;
  if(display!=='full'||blind)setBrowsing(false);
  const fullScroll=display==='full'&&panel.classList.contains('is-full')?panel.scrollTop:0;
  panel.classList.toggle('is-focus',!blind&&display==='focus'&&lines.length>0);
  panel.classList.toggle('is-segment',!blind&&display==='segment'&&lines.length>0);
  panel.classList.toggle('is-full',!blind&&display==='full'&&lines.length>0);
  panel.classList.toggle('is-listen',blind);
  panel.classList.toggle('is-empty',!lines.length);
  panel.tabIndex=lines.length?0:-1;
  $('workspace').dataset.stage=lines.length?'reading':episode?'audio':restoringDevice?'restoring':'start';
  document.body.dataset.reading=display;
  $('readingControls').hidden=!lines.length;
  $('viewModes').hidden=!lines.length||isImmersed();
  $('readerFoot').hidden=!lines.length;
  $('expandSentence').hidden=true;
  $('cue').hidden=!lines.length;
  $('locate').hidden=blind||!lines.length||display!=='full';
  for(const kind of ['segment','focus','full'])attribute($(kind+'View'),'aria-pressed',String(view===kind));
  $('playUnit').hidden=!lines.length||display==='full';
  $('loopSettings').hidden=!lines.length;
  text('playUnit',display==='segment'?'播放本段':'播放本句');
  $('editSegments').hidden=blind||!lines.length||display!=='segment';
  $('cueTiming').hidden=blind||!lines.length;
  paintImmersion();
  paintTranslationControls();
  panel.replaceChildren();
  if(!lines.length){
    emptyReader();
    $('unitMeter').hidden=true;
    transport();
    return;
  }
  if(blind){
    const content=document.createElement('div');
    content.className='blindCard';
    content.textContent='盲听';
    panel.append(content);
    text('cueAnnounceText','');
  }else if(display==='focus'){
    const frame=document.createElement('div');
    frame.className='sentenceFrame';
    const p=document.createElement('p');
    p.id='original';
    p.className='original';
    p.lang='en';
    const translated=document.createElement('p');
    translated.id='translated';
    translated.className='translation';
    translated.lang='zh-CN';
    frame.append(p,translated);
    panel.append(frame);
  }else if(display==='full'){
    const fragment=document.createDocumentFragment();
    for(const [i,line] of lines.entries()){
      const button=document.createElement('button');
      button.type='button';
      button.tabIndex=-1;
      button.className='transcriptLine';
      button.dataset.cue=i;
      const meta=document.createElement('small');
      meta.textContent=(i+1)+' · '+(validCue(line)?clock(line.start):'待对齐');
      if(validCue(line)&&['low','high'].includes(line.confidence)){
        const hint=document.createElement('span');
        hint.className='timingHint';
        hint.textContent=line.confidence==='low'?'需核对':'自动对齐';
        meta.append(hint);
      }
      if(line.speaker){
        const speaker=document.createElement('span');
        speaker.className='lineSpeaker';
        speaker.textContent=line.speaker;
        meta.append(speaker);
      }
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
    panel.scrollTop=fullScroll;
  }
  paintSelection();
  if(display==='full'&&!fullScroll)locateCurrent();
}
$('locate').onclick=()=>{
  locateCurrent();
  panel.querySelector('[aria-current=true]')?.focus({preventScroll:true});
};

for(const [id,mode] of [['listenText','listen'],['englishText','english'],['bilingual','bilingual']])$(id).onclick=()=>{
  if(textMode()===mode)return;
  const changesContent=textMode()==='listen'||mode==='listen';
  prefs.textMode=mode;
  prefs.bilingual=mode==='bilingual';
  if(episode)episode.displayMode=mode;
  if(changesContent)paintReader();
  else{
    paintTranslationControls();
    paintSelection(false);
    if(readerView()==='full'&&!browsing)locateCurrent();
  }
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
      if(readerView()==='full'){
        const translated=panel.querySelector('[data-cue="'+lines.indexOf(line)+'"] .translation');
        if(translated)showTranslation(translated,line);
      }
      if(inSegmentView()){
        const translated=panel.querySelector('[data-segment-translation="'+lines.indexOf(line)+'"]');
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
          if(aligned&&!target.segmentPlan?.editedAt&&!player.range){
            target.segmentPlan=prepareSegments({lines}).segmentPlan;
          }
          rebuildSegments();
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

function cueAt(lines,position){
  let exact=-1,previous=-1;
  for(const [index,line] of lines.entries()){
    if(!validCue(line)||line.start>position)continue;
    if(previous<0||line.start>lines[previous].start)previous=index;
    if(position<line.end&&(exact<0||line.start>lines[exact].start))exact=index;
  }
  return exact>=0?exact:Math.max(previous,0);
}

function resumeLane(lines,item){
  const cursor=item.resumeCue;
  const stable=cursor?.lineId?lines.findIndex(line=>line.id===cursor.lineId):-1;
  if(stable>=0)return stable;
  const line=Number.isInteger(cursor?.index)?lines[cursor.index]:null;
  if(line&&line.text===cursor.text&&(line.speaker||'')===cursor.speaker)return cursor.index;
  return cueAt(lines,item.position||0);
}

let opening=0;
async function selectEpisode(item,{saveOutgoing=true}={}){
  finishPreview();
  setBrowsing(false);
  const attempt=++opening;
  // Disable the old audio callback before swapping episodes.
  if(saveOutgoing)checkpoint(audio.currentTime,true);
  seekChanged=false;
  resumeReady=false;
  player.pause();
  if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null;}
  if(translationJob?.target!==item)stopTranslation();
  if(alignmentJob?.target!==item)stopAlignment();
  episode=item||null;
  const upgraded=prepareEpisode(episode);
  rebuildSegments();
  if(episode?.id===RESUME_EPISODE&&typeof prefs.teaFocus?.enabled==='boolean')prefs.immersive=prefs.teaFocus.enabled;
  source='';
  sourceFeedback('pdfStatus','');
  sourceFeedback('importStatus','');
  sourceFeedback('audioStatus','');
  const label=episode?.title||(episode?'播客精听':'导入节目');
  text('title',label);
  $('title').lang=episode&&!/[\p{Script=Han}]/u.test(label)?'en':'zh-CN';
  text('channel',episode?.show||'播客精听');
  text('nowTitle',episode?label:'节目库');
  nowSubtitle=episode?'节目库'+(episode.show?' · '+episode.show:''):'添加或恢复节目';
  text('nowChannel',nowSubtitle);
  attribute($('library'),'aria-label',episode?label+'，打开节目库':'打开节目库');
  mediaClock='';
  const art=paintEpisodeCovers();
  if(navigator.mediaSession&&globalThis.MediaMetadata){
    try{
      navigator.mediaSession.metadata=episode?new MediaMetadata({
        title:label,album:episode.show||'English Focus',
        artwork:[{src:new URL(art||'./icon-512.png',location.href).href}],
      }):null;
    }catch{}
  }
  const lines=episode?.lines||[];
  text('pdfLabel',episode?.pdfName||'选择文稿');
  text('pdfHint',lines.length?'已保存 '+lines.length+' 句 · 点击替换':episode?'PDF、TXT、SRT 或 VTT':'先导入节目音频');
  text('sourceDescription',lines.length?'已保存 '+lines.length+' 句':'');
  $('pdfFile').disabled=!episode;
  $('sources').open=!lines.length;
  if(!episode){audio.removeAttribute('src');audio.load();player.emit();paintReader();return;}
  const local=episode.local;
  lane=resumeLane(lines,episode);
  if(local){
    audio.removeAttribute('src');
    audio.load();
    player.clearRange(false);
    paintReader();
  }
  const stored=local?await get('audio:'+episode.id).catch(()=>null):null;
  if(attempt!==opening)return;
  source=stored?(objectUrl=URL.createObjectURL(stored)):webAudio(episode.audio);
  const position=episode.position||0;
  if(source){
    const repeats=episode.loop?.mode==='sentence'&&validCue(lines[lane]);
    player.load(source,lines,{position,rate:prefs.rate||1,preload:'none'});
    player.configure({mode:repeats?'sentence':'episode',pauseSeconds:loopGap(),pauseAtEnd:isImmersed()&&prefs.pauseAtSentenceEnd===true,restartOnEnd:false,a:null,b:null,skip:[]});
    const segment=currentSegment();
    if(segment?.range&&episode.loop?.mode==='segment'&&episode.loop.segmentId===segment.id){
      player.setRange(segment.range,{loop:true});
    }else if(episode.loop?.mode==='ab'){
      const {a,b}=episode.loop;
      if(Number.isFinite(a)&&b-a>=.25&&(!(episode.duration>0)||b<=episode.duration+.01))player.setRange({start:a,end:b},{loop:true});
    }
  }else{
    audio.removeAttribute('src');
    audio.load();
    player.emit();
    report(episode.local?'本机缺少这期的音频文件。重新选择原音频即可恢复播放。':'这期节目需要重新导入有效的音频链接。');
  }
  if(local){paintTranslationControls();paintSelection(false);}
  else{
    paintReader();
    if(readerView()==='full')locateCurrent();
  }
  if(upgraded)void persist();
}

function selectCue(index,play=false){
  const line=episode?.lines?.[index];
  if(!line)return;
  lane=index;
  paintSelection();
  text('cueAnnouncePosition','第 '+(index+1)+' 句。');
  text('cueAnnounceText',textMode()==='listen'?'':line.text);
  if(!source||!validCue(line)){
    if(player.range?.loop||player.options.mode==='sentence')stopLoop();
    void savePosition(currentPosition(),true,true);
    if(!source)return;
    player.clearRange();
    player.pause();
    report(isImmersed()?'':'本句待对齐，可用「校准本句」标注起止时间。');
    return;
  }
  report('');
  const targetIndex=lane;
  if(player.range?.loop&&(line.start<player.range.start||line.start>=player.rangeEnd()))stopLoop();
  saveSeek(line.start);
  player.sentence(targetIndex,play);
  lane=targetIndex;
  paintSelection();
}
function isComplete(position,duration){
  return (resumeReady&&audio.ended)||(duration>0&&position>=duration);
}
function playCurrent(){
  if(!source)return;
  const duration=(resumeReady&&Number.isFinite(audio.duration))?audio.duration:Number(episode?.duration);
  if(!player.range&&isComplete(currentPosition(),duration))commitSeek(0);
  report('');
  void player.play();
}
$('play').onclick=()=>{if(!player.waitTimer&&(audio.paused||audio.ended))playCurrent();else player.pause();};
$('previous').onclick=()=>inSegmentView()?stepSegment(-1):selectCue(lane-1,!audio.paused);
$('next').onclick=()=>inSegmentView()?stepSegment(1):selectCue(lane+1,!audio.paused);
panel.onclick=event=>{
  const target=event.target.closest('[data-cue]');
  if(!target)return;
  const index=Number(target.dataset.cue),line=episode.lines[index];
  if(!source)return;
  setBrowsing(false);
  if(episode.loop?.mode==='ab'&&player.range?.loop){selectCue(index,true);return;}
  const segment=inSegmentView()?studySegments[segmentOwners[index]]:null;
  if(segment?.range&&validCue(line)&&line.start>=segment.range.start&&(segment.range.end===null||line.start<segment.range.end)){
    startStudyRange(segment.range,index,{position:line.start,loop:Boolean(player.range?.loop&&sameRange(player.range,segment.range))});
  }else selectCue(index,true);
};
seek.oninput=()=>{seekChanged=true;paintSeek(Number(seek.value),Number(seek.max));};
function currentPosition(){return resumeReady?audio.currentTime:episode?.position||0;}
function commitSeek(requested){
  if(!source||!Number.isFinite(requested))return;
  const duration=Number.isFinite(audio.duration)?audio.duration:episode?.duration||Infinity;
  const position=Math.max(0,Math.min(duration,requested));
  seekChanged=false;
  const active=player.range;
  if(active?.loop&&(position<active.start||position>=player.rangeEnd()))stopLoop();
  if(player.options.mode==='sentence'&&player.find(position)<0)stopLoop();
  if(episode.lines?.length)lane=cueAt(episode.lines,position);
  saveSeek(position);
  player.seek(position);
  if(episode.lines?.length)paintSelection(false);
  if(readerView()==='full')locateCurrent();
}
function stepTimedCue(direction){
  const lines=episode?.lines||[];
  const position=currentPosition();
  const current=player.held?player.index:player.find(position);
  const index=direction>0?lines.findIndex((line,i)=>validCue(line)&&(current>=0?i>current:line.start>position)):
    lines.findLastIndex((line,i)=>validCue(line)&&(current>=0?i<current:line.start<position));
  if(source&&index>=0)selectCue(index,!audio.paused);
}
function startStudyRange(range,index,{position=range.start,loop=false,play=true}={}){
  if(!source)return;
  if(!loop&&episode.loop?.mode&&episode.loop.mode!=='episode'){
    episode.loop={...episode.loop,mode:'episode',segmentId:null};
  }
  player.configure({mode:'episode'});
  lane=index;
  saveSeek(position);
  if(!player.playRange(range,{position,loop,play}))report('暂时无法播放这个片段，请检查时间轴。');
  else{
    report('');
    paintSelection(false);
  }
}
function stepSegment(direction){
  const segment=studySegments[segmentOwners[lane]+direction];
  if(!segment)return;
  const loop=episode.loop?.mode==='segment'&&Boolean(player.range?.loop);
  if(episode.loop?.mode==='ab')stopLoop();
  if(segment.range){
    if(loop)episode.loop={...episode.loop,mode:'segment',segmentId:segment.id};
    startStudyRange(segment.range,segment.indices[0],{loop,play:!audio.paused});
  }else{
    if(loop)stopLoop();
    player.clearRange();
    player.configure({mode:'episode'});
    player.pause();
    lane=segment.indices[0];
    void savePosition(currentPosition(),true,true);
    paintSelection(false);
    report('这段的边界待对齐，仍可查看文稿或播放整期。');
  }
}
seek.onchange=()=>commitSeek(seek.valueAsNumber);
seek.onkeydown=event=>{
  const steps={ArrowLeft:-5,ArrowDown:-5,ArrowRight:5,ArrowUp:5,PageDown:-30,PageUp:30};
  const step=steps[event.key];
  if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||
     (step===undefined&&event.key!=='Home'&&event.key!=='End'))return;
  event.preventDefault();
  if(event.repeat)return;
  commitSeek(event.key==='Home'?0:event.key==='End'?Number(seek.max):currentPosition()+step);
};
seek.onpointercancel=()=>{seekChanged=false;player.emit();};
$('repeat').onclick=()=>{
  if(player.range?.loop||player.options.mode==='sentence'){stopLoop();return;}
  if(!episode||!unitRange())return;
  if(inSegmentView()){
    const segment=currentSegment();
    episode.loop={...episode.loop,mode:'segment',segmentId:segment.id};
    const position=currentPosition();
    const inside=position>=segment.range.start&&(segment.range.end===null||position<segment.range.end);
    startStudyRange(segment.range,inside?lane:segment.indices[0],{loop:true,play:!audio.paused,
      position:inside?position:segment.range.start});
    void persist();
    return;
  }
  player.clearRange();
  episode.loop={...episode.loop,mode:'sentence'};
  player.configure({mode:episode.loop.mode});
  const position=resumeReady?audio.currentTime:episode.position||0;
  if(position<episode.lines[lane].start||position>=episode.lines[lane].end)player.sentence(lane,false);
  void persist();
  transport();
};
function stopLoop(){
  if(!episode)return;
  episode.loop={...episode.loop,mode:'episode',segmentId:null};
  player.clearRange();
  player.configure({mode:'episode'});
  void persist();
}
function loopGap(){return [0,.5,1,2,3].includes(prefs.loopGap)?prefs.loopGap:0;}
function openLoopSettings(trigger){
  if(!source)return;
  const target=episode,position=currentPosition(),saved=target.loop;
  openSheet('A–B 区间循环','<p class="note">输入起止秒数，或取当前播放位置。至少留出 0.25 秒。</p>'+
    '<label>A 起点（秒）<input id="loopFrom" class="dialogInput" type="number" min="0" step=".05"></label>'+
    '<label>B 终点（秒）<input id="loopTo" class="dialogInput" type="number" min="0" step=".05"></label>'+
    '<div class="sheetRow"><button id="markLoopFrom" class="option">当前位置设为 A</button><button id="markLoopTo" class="option">当前位置设为 B</button></div>'+
    '<div class="sheetRow"><button id="startLoop" class="primary">启用区间循环</button><button id="stopLoop" class="option">关闭循环</button></div><p id="loopError" role="status" class="note"></p>'+
    '<label class="gapSetting">所有循环的间隔<select id="loopGap" class="dialogInput"><option value="0">连续播放</option><option value="0.5">0.5 秒</option><option value="1">1 秒</option><option value="2">2 秒</option><option value="3">3 秒</option></select></label>',trigger);
  $('loopGap').value=String(loopGap());
  $('loopGap').onchange=event=>{
    prefs.loopGap=Number(event.target.value);
    player.configure({pauseSeconds:loopGap()});
    void persist();
  };
  $('loopFrom').value=Number.isFinite(saved?.a)?saved.a:position.toFixed(2);
  $('loopTo').value=Number.isFinite(saved?.b)?saved.b:'';
  for(const [button,field] of [['markLoopFrom','loopFrom'],['markLoopTo','loopTo']])$(button).onclick=()=>{$(field).value=currentPosition().toFixed(2);};
  $('stopLoop').onclick=()=>{stopLoop();sheet.close();};
  $('startLoop').onclick=()=>{
    if(episode!==target)return;
    try{
      const duration=resumeReady?audio.duration:target.duration;
      const {start,end}=checkedTiming($('loopFrom').value,$('loopTo').value,duration);
      if(start===null||end-start<.25)throw Error('请选择至少 0.25 秒的有效区间。');
      target.loop={...saved,mode:'ab',a:start,b:end};
      startStudyRange({start,end},cueAt(target.lines||[],start),{loop:true,play:!audio.paused});
      void persist();
      sheet.close();
    }catch(error){text('loopError',error.message);}
  };
}
$('loopSettings').onclick=()=>openLoopSettings($('loopSettings'));
$('playUnit').onclick=()=>{
  const range=unitRange();
  if(!range)return;
  const wasLooping=Boolean(player.range?.loop||player.options.mode==='sentence');
  episode.loop={...episode.loop,mode:'episode',segmentId:null};
  startStudyRange(range,inSegmentView()?currentSegment().indices[0]:lane);
  if(wasLooping)void persist();
};
$('editSegments').onclick=()=>{
  const target=episode;
  if(!target?.segmentPlan?.groups.length)return;
  openSheet('调整语义段','<p class="note">分组来自原文线索，可按语境修订。上移和下移调整学习顺序，原文和音频顺序会保留。</p>'+
    '<label>学习段落<select id="segmentEditorPick" class="dialogInput"></select></label>'+
    '<div class="sheetRow"><button class="option" id="segmentEarlier" type="button">上移</button>'+
    '<button class="option" id="segmentLater" type="button">下移</button>'+
    '<button class="option" id="segmentJoin" type="button">合并原文下一段</button></div>'+
    '<ol id="segmentEditorLines" class="segmentEditorList"></ol><p id="segmentEditorStatus" class="note" role="status"></p>',$('editSegments'));
  const pick=$('segmentEditorPick'),list=$('segmentEditorLines');
  let selected=currentSegment()?.id||studySegments[0].id;
  async function apply(action){
    if(episode!==target)return;
    const previous=target.segmentPlan;
    const next=editSegments(target.lines,previous,{id:selected,...action});
    if(!next)return;
    target.segmentPlan=next;
    if(action.type!=='move'&&player.range&&target.loop?.mode!=='ab'){
      player.clearRange();
      if(target.loop?.mode==='segment')target.loop.mode='episode';
    }
    rebuildSegments();
    paintReader();
    render();
    const saved=await persist();
    if(!saved&&target.segmentPlan===next){
      target.segmentPlan=previous;
      if(target===episode){
        rebuildSegments();
        paintReader();
        selected=currentSegment()?.id||studySegments[0].id;
        if(pick.isConnected)render();
      }
    }
    if(pick.isConnected)text('segmentEditorStatus',saved?'已保存分组。':'分组暂未保存，请重试。');
  }
  function render(){
    const index=studySegments.findIndex(group=>group.id===selected);
    const group=studySegments[index];
    if(!group)return;
    pick.replaceChildren(...studySegments.map((group,i)=>{
      const option=document.createElement('option');
      option.value=group.id;
      option.textContent='第 '+(i+1)+' 段 · '+(group.check||!group.range?'需核对 · ':'')+target.lines[group.indices[0]].text.slice(0,66);
      return option;
    }));
    pick.value=selected;
    const following=studySegments.find(groupAfter=>groupAfter.indices[0]===group.indices.at(-1)+1);
    disable('segmentEarlier',index===0);
    disable('segmentLater',index===studySegments.length-1);
    disable('segmentJoin',!following);
    $('segmentJoin').onclick=()=>following&&apply({type:'merge',other:following.id});
    list.replaceChildren(...group.indices.map((cue,i)=>{
      const row=document.createElement('li'),body=document.createElement('span');
      body.lang='en';
      body.textContent=target.lines[cue].text;
      row.append(body);
      if(i){
        const split=document.createElement('button');
        split.type='button';
        split.className='option';
        split.textContent='从此拆分';
        split.onclick=()=>{void apply({type:'split',offset:i});pick.focus();};
        row.append(split);
      }
      return row;
    }));
  }
  $('segmentEarlier').onclick=()=>apply({type:'move',direction:-1});
  $('segmentLater').onclick=()=>apply({type:'move',direction:1});
  pick.onchange=()=>{selected=pick.value;render();};
  render();
};
$('speed').onclick=()=>{
  const selected=Number(prefs.rate)||1;
  const rates=[.75,.85,1,1.1,1.25,1.5];
  if(Number.isFinite(selected)&&selected>=.5&&selected<=2&&!rates.includes(selected))rates.push(selected);
  rates.sort((a,b)=>a-b);
  openSheet('播放速度','<div class="speedOptions">'+rates.map(rate=>'<button type="button" class="option" data-rate="'+rate+'" aria-pressed="'+(rate===selected)+'">'+rate+'×</button>').join('')+'</div>'+
    '<div class="sheetRow"><button class="option" id="jumpBack">后退 15 秒</button><button class="option" id="jumpAhead">前进 15 秒</button><button class="option" id="loopFromSpeed">A–B 循环</button></div>'+
    '<label id="volumeRow">音量<input type="range" min="0" max="1" step=".01" id="volume"></label>',$('speed'));
  const volume=$('volume');
  volume.value=String(audio.volume);
  volume.oninput=()=>{
    audio.volume=volume.valueAsNumber;
    if(Math.abs(audio.volume-volume.valueAsNumber)>.01){
      text('volumeRow','请用设备音量键调节音量。');
    }
  };
  $('jumpBack').onclick=()=>{commitSeek(currentPosition()-15);sheet.close();};
  $('jumpAhead').onclick=()=>{commitSeek(currentPosition()+15);sheet.close();};
  $('loopFromSpeed').onclick=()=>openLoopSettings($('speed'));
  for(const button of document.querySelectorAll('[data-rate]'))button.onclick=()=>{
    prefs.rate=+button.dataset.rate;
    player.configure({rate:prefs.rate});
    void persist();
    $('sheet').close();
  };
};
for(const kind of ['segment','focus','full'])$(kind+'View').onclick=()=>{
  if(view===kind)return;
  view=kind;
  prefs.readingView=kind;
  if(kind!=='full')prefs.focusedView=kind;
  paintReader();
  if(view==='full')locateCurrent();
  void persist();
};

function paintImmersion(){
  const hasTranscript=Boolean(episode?.lines?.length);
  const immersed=isImmersed();
  document.body.toggleAttribute('data-immersive',immersed);
  $('immersion').setAttribute('aria-pressed',String(immersed));
  attribute($('immersion'),'aria-label',immersed?'退出专注模式':'专注模式');
  text('immersionLabel',immersed?'退出专注':'专注模式');
  text('readingTitle',immersed?'专注精听':'精听');
  $('focusProgress').hidden=!immersed||!hasTranscript||inSegmentView();
  $('sentencePause').hidden=!immersed||!hasTranscript||inSegmentView();
  const pauseAtEnd=immersed&&!inSegmentView()&&prefs.pauseAtSentenceEnd===true;
  if(player.options.pauseAtEnd!==pauseAtEnd)player.configure({pauseAtEnd});
}
function toggleImmersion(){
  if(!episode){void openLibrary('选择节目后即可开始专注。',$('immersion'));return;}
  prefs.immersive=!prefs.immersive;
  const shared=episode.id===RESUME_EPISODE&&!episode.local;
  if(shared){prefs.teaFocus={enabled:prefs.immersive,at:Math.max(Date.now(),(prefs.teaFocus?.at||0)+1)};}
  report('');
  paintReader();
  window.scrollTo(0,0);
  if(readerView()==='full')locateCurrent();
  void persist().then(saved=>{if(saved&&shared)void deviceSync?.flush();});
}
$('immersion').onclick=toggleImmersion;
$('sentencePause').onclick=()=>{
  prefs.pauseAtSentenceEnd=!prefs.pauseAtSentenceEnd;
  paintImmersion();
  void persist();
};
document.addEventListener('keydown',event=>{
  if(event.defaultPrevented||event.repeat||event.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||$('sheet').open)return;
  if(event.key==='Escape'&&prefs.immersive){toggleImmersion();return;}
  if(event.code==='KeyF'&&!panel.contains(event.target))return;
  const row=event.target.closest?.('.transcriptLine,.segmentLine');
  if(!row&&event.target.closest?.('input,textarea,select,a,button,summary,[contenteditable]'))return;
  if(row&&!['ArrowLeft','ArrowRight','KeyR'].includes(event.code))return;
  if(source&&['KeyJ','KeyL'].includes(event.code)){
    event.preventDefault();commitSeek(currentPosition()+(event.code==='KeyJ'?-15:15));return;
  }
  const actions={Space:'play',ArrowLeft:'previous',ArrowRight:'next',KeyR:'repeat',KeyF:'immersion'};
  const control=$(actions[event.code]);
  if(!control||control.disabled||control.hidden)return;
  event.preventDefault();
  control.click();
  if(row){
    locateCurrent();
    panel.querySelector('[aria-current=true]')?.focus({preventScroll:true});
  }
});

function addEpisodeChoice(item,description,choose){
  const button=document.createElement('button');
  button.type='button';
  button.className='option episodeChoice';
  const artwork=document.createElement('span');
  artwork.className='choiceArt';
  artwork.setAttribute('aria-hidden','true');
  const imageFrame=document.createElement('span');
  imageFrame.className='podcastArt';
  const cover=document.createElement('img');
  cover.alt='';
  cover.loading='lazy';
  imageFrame.append(cover);
  artwork.append(imageFrame);
  paintCover(cover,coverFor(item));
  const content=document.createElement('span');
  content.className='choiceContent';
  const title=document.createElement('strong');
  title.className='choiceTitle';
  title.textContent=item.title||'未命名单集';
  content.append(title);
  if(description){
    const meta=document.createElement('span');
    meta.className='choiceMeta';
    meta.textContent=description;
    content.append(meta);
  }
  if(item.position>0&&item.duration>0){
    const progress=document.createElement('progress');
    progress.className='libraryProgress';
    progress.max=item.duration;
    progress.value=Math.min(item.position,item.duration);
    progress.setAttribute('aria-label','已听 '+Math.round(100*progress.value/progress.max)+'%');
    content.append(progress);
  }
  const arrow=document.createElement('span');
  arrow.className='symbol chevron';
  arrow.setAttribute('aria-hidden','true');
  button.append(artwork,content,arrow);
  button.onclick=choose;
  $('choices').append(button);
  return button;
}
$('library').onclick=()=>void openLibrary();

async function refreshLibrary(){
  if(privateSite||libraryState!=='ready')return;
  await saveQueue;
  const [saved,settings]=await Promise.all([get('library'),get('prefs')]);
  prefs.removedEpisodes=settings?.removedEpisodes||{};
  for(const id of Object.keys(prefs.removedEpisodes)){
    if(id!==episode?.id)delete library[id];
    delete savedWorkspace.library[id];
  }
  for(const [id,item] of Object.entries(saved||{})){
    if(id===episode?.id)continue;
    library[id]=item;
    savedWorkspace.library[id]=structuredClone(item);
  }
}
async function openLibrary(message='',trigger=$('library')){
  openSheet('节目库','<p class="note" id="libraryMessage" role="status"></p>'+
    '<div id="libraryFilters" class="libraryFilters" hidden><input id="librarySearch" class="dialogInput" type="search" placeholder="搜索节目" aria-label="搜索节目">'+
    '<select id="libraryFilter" class="dialogInput" aria-label="筛选节目"><option value="all">全部</option><option value="favorite">已收藏</option><option value="active">续听中</option></select>'+
    '<select id="librarySort" class="dialogInput" aria-label="节目排序"><option value="recent">最近播放</option><option value="title">按标题</option></select></div>'+
    '<div id="choices"></div><div class="sheetRow">'+
    '<button type="button" class="primary" id="addFromLibrary">添加节目</button>'+
    '<button type="button" class="option" id="restoreLibrary">恢复备份</button>'+
    (RESUME_API?'<button type="button" class="option" id="deviceLink">跨设备续听</button>':'')+
    '<button type="button" class="option" id="saveLibraryBackup" hidden>备份节目库</button></div>',trigger);
  const messageNode=$('libraryMessage');
  messageNode.textContent=message||'正在读取节目库…';
  $('restoreLibrary').onclick=openRecoverySheet;
  if(RESUME_API)$('deviceLink').onclick=()=>openDeviceSheet($('deviceLink'));
  $('addFromLibrary').onclick=()=>{
    sheetTrigger=null;
    $('sheet').close();
    if(isImmersed())toggleImmersion();
    $('sources').open=true;
    $('podcastUrl').focus();
  };
  await boot;
  try{await refreshLibrary();}catch{message='暂时无法读取本机节目。可以重开节目库或恢复备份。';}
  if($('libraryMessage')!==messageNode||!$('sheet').open)return;
  const search=$('librarySearch');
  const filter=$('libraryFilter'),sort=$('librarySort');
  $('saveLibraryBackup').onclick=exportLibrary;
  const paint=()=>{
    const items=Object.values(library);
    $('libraryFilters').hidden=!items.length;
    $('saveLibraryBackup').hidden=!items.length;
    const query=search.value.trim().toLocaleLowerCase();
    const results=items.filter(item=>
      [item.title,item.show].some(field=>String(field||'').toLocaleLowerCase().includes(query))&&
      (filter.value==='all'||(filter.value==='favorite'?item.favorite===true:item.position>0&&!episodeComplete(item))));
    results.sort((a,b)=>sort.value==='title'?String(a.title||'').localeCompare(String(b.title||'')):recentEpisode(b)-recentEpisode(a));
    messageNode.textContent=message||(libraryState==='error'?'浏览器暂时无法读取节目资料。':
      items.length?results.length?(query?'找到 ':'')+results.length+' 期节目':'没有匹配的节目。':
      '当前浏览器的节目库为空。可添加链接，或从原设备导出备份后恢复。');
    $('choices').replaceChildren();
    for(const item of results){
      const active=item.id===episode?.id;
      const description=[item.show||(item.local?'本地音频':null),active?'当前节目':null,
        item.position>0?(episodeComplete(item)?'已听完':'续听 '+clock(item.position)):null].filter(Boolean).join(' · ');
      const row=addEpisodeChoice(item,description,async()=>{
        $('sheet').close();
        if(active)return;
        operation++;
        prefs.last=item.id;
        prefs.lastAt=Date.now();
        report('');
        await selectEpisode(item);
        await persist();
      });
      if(active)row.setAttribute('aria-current','true');
      const group=document.createElement('div');
      group.className='libraryRow';
      row.before(group);
      const favorite=document.createElement('button');
      favorite.type='button';
      favorite.className='option favoriteEpisode';
      const updateFavorite=()=>{
        favorite.textContent=item.favorite?'★':'☆';
        favorite.setAttribute('aria-label','收藏 '+item.title);
        favorite.setAttribute('aria-pressed',String(Boolean(item.favorite)));
      };
      updateFavorite();
      favorite.onclick=async()=>{
        const was=item.favorite;
        item.favorite=!was;
        updateFavorite();
        favorite.disabled=true;
        if(!await persist()){
          item.favorite=was;
          updateFavorite();
          messageNode.textContent='暂时无法保存收藏，请重试。';
        }else if(filter.value==='favorite'&&!item.favorite){
          paint();
          filter.focus();
        }
        favorite.disabled=false;
      };
      const manage=document.createElement('button');
      manage.type='button';
      manage.className='option manageEpisode';
      manage.textContent='管理';
      manage.setAttribute('aria-label','管理 '+item.title);
      manage.onclick=()=>openEpisodeManager(item);
      group.append(row,favorite,manage);
    }
  };
  search.oninput=paint;
  filter.onchange=sort.onchange=paint;
  paint();
}
function recentEpisode(item){return item.lastPlayedAt||item.positionAt||item.addedAt||0;}
function episodeComplete(item){return item.duration>0&&item.position>=item.duration;}

function openEpisodeManager(item){
  openSheet('管理节目','<label>单集标题<input id="episodeTitleEdit" class="dialogInput" maxlength="160"></label>'+
    '<label>播客名称<input id="episodeShowEdit" class="dialogInput" maxlength="160"></label>'+
    '<p class="note" id="episodeManageStatus" role="status"></p><div class="sheetRow">'+
    '<button type="button" class="primary" id="saveEpisodeDetails">保存</button>'+
    '<button type="button" class="option" id="restartEpisode">从头开始</button>'+
    '<button type="button" class="option destructive" id="deleteEpisode">删除本机节目</button>'+
    '<button type="button" class="option" id="backToLibrary">返回节目库</button></div>');
  $('episodeTitleEdit').value=item.title;
  $('episodeShowEdit').value=item.show||'';
  const message=$('episodeManageStatus');
  const actions=['saveEpisodeDetails','restartEpisode','deleteEpisode','backToLibrary'].map($);
  const setBusy=busy=>actions.forEach(button=>{button.disabled=busy;});
  $('backToLibrary').onclick=()=>void openLibrary();
  $('saveEpisodeDetails').onclick=async()=>{
    const title=$('episodeTitleEdit').value.trim(),show=$('episodeShowEdit').value.trim();
    if(!title){message.textContent='请填写单集标题。';return;}
    const previous={title:item.title,show:item.show};
    setBusy(true);
    Object.assign(item,{title,show});
    if(!await persist()){
      Object.assign(item,previous);
      message.textContent='暂时无法保存标题，请重试。';
      setBusy(false);
      return;
    }
    if(item===episode){
      text('title',title);
      $('title').lang=/[\p{Script=Han}]/u.test(title)?'zh-CN':'en';
      text('nowTitle',title);
      text('channel',show||'播客精听');
      nowSubtitle=show?'节目库 · '+show:'节目库';
      attribute($('library'),'aria-label',title+'，打开节目库');
      const metadata=navigator.mediaSession?.metadata;
      if(metadata){metadata.title=title;metadata.album=show||'English Focus';}
      paintEpisodeCovers();
      player.emit();
    }
    if(message.isConnected)void openLibrary('节目资料已保存。');
  };
  $('restartEpisode').onclick=async()=>{
    setBusy(true);
    if(item===episode){
      player.pause();
      player.clearRange();
      player.configure({mode:'episode'});
      if(source)commitSeek(0);
      lane=item.lines?.length?0:-1;
    }
    const lastPosition=item.positionAt||0;
    item.position=0;
    item.positionAt=Math.max(Date.now(),lastPosition+1);
    delete item.loop;
    delete item.resumeCue;
    if(item===episode){player.emit();paintSelection();}
    const saved=await persist();
    if(!message.isConnected)return;
    if(saved)void openLibrary('已将这期节目的进度重置到开头。');
    else{message.textContent='暂时无法保存重置结果，请重试。';setBusy(false);}
  };
  const removeButton=$('deleteEpisode');
  removeButton.onclick=async()=>{
    if(!removeButton.hasAttribute('data-confirm')){
      removeButton.setAttribute('data-confirm','');
      removeButton.textContent='确认删除';
      message.textContent='确定删除本机的节目、文稿和续听进度？';
      return;
    }
    setBusy(true);
    const active=item===episode,previousLast=prefs.last;
    if(active)player.pause();
    delete library[item.id];
    const next=active?Object.values(library).sort((a,b)=>recentEpisode(b)-recentEpisode(a))[0]:episode;
    if(prefs.last===item.id)prefs.last=next?.id||'';
    const removed=prefs.removedEpisodes??={};
    removed[item.id]=true;
    if(!await persist({removeId:item.id})){
      delete removed[item.id];
      library[item.id]=item;
      prefs.last=previousLast;
      message.textContent='暂时无法删除节目，请重试。';
      setBusy(false);
      return;
    }
    if(active)await selectEpisode(next,{saveOutgoing:false});
    if(message.isConnected)void openLibrary('已删除本机节目。');
  };
}
async function exportLibrary(){
  const button=$('saveLibraryBackup'),message=$('libraryMessage');
  button.disabled=true;
  message.textContent='正在核对文稿和本地音频…';
  try{
    await checkpoint(audio.currentTime,true);
    await refreshLibrary();
    const {createBackup}=await import('./library-backup.js');
    const blob=await createBackup(structuredClone(Object.values(library)),prefs.last,id=>get('audio:'+id));
    if(!button.isConnected||!sheet.open)return;
    const link=document.createElement('a');
    link.href=URL.createObjectURL(blob);
    link.download='English-Focus-节目备份'+(blob.type==='application/json'?'.json':'.efb');
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    message.textContent=blob.type==='application/json'?'已生成文稿、进度和节目链接备份。':'已生成含本地音频、文稿和进度的备份。';
  }catch(error){message.textContent=error.message||'备份失败，请检查浏览器存储权限。';}
  finally{button.disabled=false;}
}
function openRecoverySheet(){
  openSheet('恢复节目库','<p class="note">选择含本地音频的 EFB 备份或旧版 JSON。链接节目通过原地址播放，旧版备份需重新选择本地音频。</p>'+
    '<label>备份文件<input id="backupFile" type="file" accept=".efb,.json,application/json,application/octet-stream"></label>'+
    '<label>备份内容<textarea class="dialogInput" id="backupText" rows="4" placeholder="可粘贴备份内容"></textarea></label>'+
    '<p class="note" id="backupStatus" role="status"></p><div class="sheetRow">'+
    '<button type="button" class="primary" id="confirmBackup">恢复节目</button>'+
    '<button type="button" class="option" id="backToLibrary">返回节目库</button></div>');
  const confirm=$('confirmBackup');
  $('backToLibrary').onclick=()=>void openLibrary();
  confirm.onclick=async()=>{
    const file=$('backupFile').files[0];
    const typed=$('backupText').value.trim();
    confirm.disabled=true;
    try{
      if(!file&&!typed)throw Error('请选择备份文件或粘贴备份内容。');
      text('backupStatus','正在校验备份内容…');
      const {readBackup,parseLibraryBackup,mergeLibraryBackup}=await import('./library-backup.js');
      const imported=file?await readBackup(file):parseLibraryBackup(typed);
      await boot;
      if(libraryState!=='ready')throw Error('浏览器存储暂不可用，原备份可稍后重新导入。');
      if(translationJob||alignmentJob||readingAudio||readingPdf||importing)throw Error('请等当前导入或文稿处理完成后再恢复。');
      if(!confirm.isConnected||!sheet.open)return;
      player.pause();
      await checkpoint(audio.currentTime,true);
      await refreshLibrary();
      const outcome=mergeLibraryBackup(library,imported);
      const restoreIds=[...outcome.destinations.values()];
      const restoreAudio=Array.from(imported.media||[],([id,blob])=>[outcome.destinations.get(id),blob]);
      const last=episode?.id||outcome.selectedId;
      if(!confirm.isConnected||!sheet.open)return;
      const saved=await persist({restoreIds,restoreAudio},{library:outcome.library,prefs:{...prefs,last}});
      if(!saved)throw Error('恢复失败，请检查本机可用空间和存储权限后重试。');
      Object.assign(library,outcome.library);
      prefs.last=last;
      for(const id of restoreIds)delete prefs.removedEpisodes?.[id];
      await selectEpisode(library[last],{saveOutgoing:false});
      if(confirm.isConnected&&sheet.open)void openLibrary('已恢复 '+outcome.added+' 期，补全 '+outcome.merged+' 期。');
    }catch(error){if($('backupStatus'))text('backupStatus',error.message);}
    finally{confirm.disabled=false;}
  };
}

function findExisting(item){
  return Object.values(library).find(ep=>ep.id===item.id || item.guid&&item.guid===ep.guid || item.audio&&item.audio===ep.audio);
}
async function useEpisode(item){
  if(libraryState!=='ready')throw Error('浏览器暂时无法保存节目，请稍后重试。');
  const isTea=item.guid===TEA_GUID;
  if(isTea)item={...item,id:'bbc-tea',title:'Talking about tea',audio:TEA_AUDIO};
  if(!canImport(item.id)||!address(item.audio))throw Error('这期节目的播放地址无效。请换用公开 HTTPS 音频链接。');
  const found=findExisting(item);
  const entry=found||{id:item.id,title:item.title,show:item.show||'',cover:address(item.cover)?.href||'',audio:item.audio,guid:item.guid||'',duration:item.duration||null,lines:[],position:0,addedAt:Date.now()};
  if(found&&!address(found.cover)&&address(item.cover))found.cover=address(item.cover).href;
  library[entry.id]=entry;
  prefs.last=entry.id;
  prefs.lastAt=Date.now();
  if(entry!==episode)await selectEpisode(entry);
  else{
    paintEpisodeCovers();
    if(!episode.lines?.length)paintReader();
  }
  if(!await persist({restoreIds:[entry.id]}))throw Error('节目可在本次打开期间播放，浏览器未能保存。请重新导入以重试保存。');
  if(prefs.removedEpisodes)delete prefs.removedEpisodes[entry.id];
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

$('podcastUrl').oninput=()=>{
  $('podcastUrl').removeAttribute('aria-invalid');
  if(!importing)sourceFeedback('importStatus','');
};
$('importForm').onsubmit=async event=>{
  event.preventDefault();
  if(importing)return;
  const field=$('podcastUrl');
  const target=address(field.value.trim());
  if(!target){
    field.setAttribute('aria-invalid','true');
    sourceFeedback('importStatus','请粘贴完整的 HTTPS 播客链接。',true);
    field.focus();
    return;
  }
  field.removeAttribute('aria-invalid');
  const attempt=++operation;
  importing=true;
  $('resolve').disabled=true;
  sourceFeedback('importStatus','正在查找音频…');
  try{
    await boot;
    const options=await episodesFrom(target);
    if(operation!==attempt)return;
    const ready=()=>{
      if(address(field.value.trim())?.href===target.href)field.value='';
      sourceFeedback('importStatus',episode?.lines?.length?'':'音频已就绪，可以添加文稿。');
    };
    if(options.length===1)await useEpisode(options[0]);
    else{
      openSheet('选择一期节目','<p class="note" id="choiceStatus" role="status"></p><div id="choices"></div>',$('resolve'));
      for(const item of options){
        addEpisodeChoice(item,item.show,async()=>{
          operation++;
          const list=$('choices');
          const errorMessage=$('choiceStatus');
          for(const button of list.children)button.disabled=true;
          try{
            await useEpisode(item);
            if(errorMessage.isConnected&&sheet.open)sheet.close();
            ready();
          }catch(error){
            if(errorMessage.isConnected&&sheet.open)errorMessage.textContent=error.message;
            else sourceFeedback('importStatus',error.message,true);
          }finally{for(const button of list.children)button.disabled=false;}
        });
      }
    }
    if(options.length===1)ready();
    else sourceFeedback('importStatus','');
  }catch(error){if(operation===attempt){
    sourceFeedback('importStatus',error.name==='TimeoutError'?'查找音频超时，请重试。':error.message,true);
  }}
  finally{importing=false;$('resolve').disabled=false;}
};

const audioFormats={
  mp3:'audio/mpeg',m4a:'audio/mp4',aac:'audio/aac',wav:'audio/wav',ogg:'audio/ogg',
  opus:'audio/ogg; codecs=opus',flac:'audio/flac',webm:'audio/webm',
};
function fileExtension(file){return file.name.split('.').at(-1)?.toLowerCase();}
async function digestFile(file){
  if(!crypto.subtle)throw Error('文件导入需要安全网页连接，请从原网址打开。');
  const {audioDigest}=await import('./library-backup.js');
  return audioDigest(file);
}
function matchesAudioHeader(bytes,format){
  const tag=(offset,value)=>Array.from(value).every((char,index)=>bytes[offset+index]===char.charCodeAt(0));
  const sync=bytes[0]===255&&(bytes[1]&224)===224;
  return {
    mp3:tag(0,'ID3')||sync,m4a:tag(4,'ftyp'),aac:tag(0,'ID3')||sync,
    wav:(tag(0,'RIFF')||tag(0,'RF64'))&&tag(8,'WAVE'),ogg:tag(0,'OggS'),opus:tag(0,'OggS'),
    flac:tag(0,'fLaC'),webm:bytes[0]===26&&bytes[1]===69&&bytes[2]===223&&bytes[3]===163,
  }[format];
}
$('audioFile').onchange=event=>{
  const file=event.target.files[0];
  event.target.value='';
  void importAudio(file);
};
async function importAudio(file){
  if(!file||readingAudio)return;
  const input=$('audioFile');
  readingAudio=input.disabled=true;
  sourceFeedback('audioStatus','正在检查音频文件…');
  try{
    await boot;
    if(libraryState!=='ready')throw Error('浏览器暂时无法保存音频，请稍后重试。');
    if(!file.size||file.size>100*1024*1024)throw Error('请选择 100 MB 以内的非空音频文件。');
    const format=fileExtension(file);
    if(!Object.hasOwn(audioFormats,format)||!audio.canPlayType(audioFormats[format]))
      throw Error('当前浏览器无法播放这种格式。请尝试 MP3 或 M4A。');
    if(!matchesAudioHeader(new Uint8Array(await file.slice(0,16).arrayBuffer()),format))
      throw Error('文件内容与音频格式不符，请选择原始音频。');
    const hash=await digestFile(file);
    await checkpoint(audio.currentTime,true);
    await refreshLibrary();
    const id=episode?.local&&episode.audioHash===hash?episode.id:'local:'+hash;
    const existing=library[id];
    if(!existing&&navigator.storage?.estimate){
      const space=await navigator.storage.estimate().catch(()=>null);
      if(space?.quota>0&&space.quota-space.usage<file.size)throw Error('本机空间不足。请释放至少 '+Math.ceil(file.size/1048576)+' MB 后重试。');
    }
    const entry=existing||{id,local:true,audioHash:hash,fileName:file.name,title:file.name.replace(/\.[^.]+$/,'')||'本地音频',lines:[],position:0,addedAt:Date.now()};
    const oldLast=prefs.last,oldAt=prefs.lastAt;
    library[id]=entry;
    prefs.last=id;
    prefs.lastAt=Date.now();
    if(!await persist({media:{id,blob:file},restoreIds:[id]})){
      if(!existing)delete library[id];
      prefs.last=oldLast;
      prefs.lastAt=oldAt;
      throw Error('无法保存音频。请检查浏览器剩余空间后重试。');
    }
    if(prefs.removedEpisodes)delete prefs.removedEpisodes[id];
    if(episode!==entry||!source)await selectEpisode(entry,{saveOutgoing:false});
    const feedback=existing?'已找到同一音频，保留原有文稿和进度。':'音频已保存在本机，可添加这期文稿。';
    if($('sources').open)sourceFeedback('audioStatus',feedback);
    else report(feedback);
    return entry;
  }catch(error){sourceFeedback('audioStatus',error.message,true);}
  finally{readingAudio=input.disabled=false;}
}

function splitPdf(text){
  return text.split(/\n+/).flatMap((row,paragraph)=>{
    const match=row.match(/^([\p{Lu}][\p{L} '-]{0,30}):\s+/u);
    return parseTranscript(match?row.slice(match[0].length):row).map(line=>({...line,paragraph,...(match?{speaker:match[1]}:{})}));
  });
}
$('pdfFile').onchange=event=>{
  const file=event.target.files[0];
  event.target.value='';
  void importTranscript(file);
};
const transcriptFormats=['pdf','txt','srt','vtt'];
function fileDrag(event){return event.dataTransfer?.types.includes('Files');}
document.addEventListener('dragover',event=>{
  if(!fileDrag(event))return;
  event.preventDefault();
  if(!sheet.open)document.body.setAttribute('data-drop','');
});
document.addEventListener('dragleave',event=>{
  if(!event.relatedTarget)document.body.removeAttribute('data-drop');
});
document.addEventListener('drop',async event=>{
  document.body.removeAttribute('data-drop');
  if(!fileDrag(event))return;
  event.preventDefault();
  if(sheet.open)return;
  if(importing||readingAudio||readingPdf){report('正在导入，请稍后再试。');return;}
  const files=Array.from(event.dataTransfer.files);
  const audioFiles=files.filter(file=>Object.hasOwn(audioFormats,fileExtension(file)));
  const scripts=files.filter(file=>transcriptFormats.includes(fileExtension(file)));
  if(!files.length||audioFiles.length>1||scripts.length>1||audioFiles.length+scripts.length!==files.length){
    report('一次可拖入一份音频和一份 PDF、TXT、SRT 或 VTT 文稿。');
    return;
  }
  if(isImmersed())toggleImmersion();
  $('sources').open=true;
  const target=audioFiles.length?await importAudio(audioFiles[0]):episode;
  if(audioFiles.length&&(!target||target!==episode))return;
  if(scripts.length){
    $('sources').open=true;
    await importTranscript(scripts[0]);
  }
});
async function importTranscript(file){
  if(!file||readingPdf)return;
  if(!episode)return sourceFeedback('pdfStatus','请先导入音频，再选择这一期的文稿。',true);
  const target=episode,request=++fileRequest;
  const format=fileExtension(file);
  const pdf=format==='pdf';
  readingPdf=true;
  $('pdfFile').disabled=true;
  sourceFeedback('pdfStatus','正在读取文稿…');
  try{
    if(!transcriptFormats.includes(format))throw Error('请选择 PDF、TXT、SRT 或 VTT 文稿。');
    let lines;
    if(pdf){
      const {readPdfTranscript}=await import('./pdf-transcript.js');
      const result=await readPdfTranscript(file,(page,total)=>{
        if(request===fileRequest&&episode===target)sourceFeedback('pdfStatus','正在读取 PDF · '+page+' / '+total+' 页');
      });
      lines=splitPdf(result);
    }else{
      if(!file.size||file.size>2*1024*1024)throw Error('请选择 2 MB 以内的非空文本或字幕。');
      const result=await file.text();
      if(/[\u0000\ufffd]/.test(result))throw Error('无法读取文稿编码。请另存为 UTF-8 后重试。');
      if(format!=='txt'&&!result.includes('-->'))throw Error('字幕缺少有效时间标记。请检查文件格式。');
      lines=format==='txt'?splitPdf(result):parseTranscript(result,{preserveOrder:true});
    }
    if(request!==fileRequest||episode!==target)return;
    if(!lines.length||lines.some(line=>line.text.length>16000)||lines.length>8000)throw Error('未找到可用内容，或文稿超出单期容量。请检查文件。');
    const fingerprint=crypto.subtle?await digestFile(file):'';
    if(request!==fileRequest||episode!==target)return;
    if(fingerprint&&fingerprint===target.transcriptFingerprint){
      sourceFeedback('pdfStatus','这份文稿已导入，原来的校对和分组已保留。');
      return;
    }
    pdfDraft={target,lines,name:file.name,fingerprint};
    openSheet(pdf?'导入 PDF 文稿':'导入文稿','<p class="note" id="pdfCount"></p><p id="pdfExample"></p><button type="button" class="primary" id="confirmPdf">使用这份文稿</button>',$('pdfFile'));
    const untimed=lines.filter(line=>!validCue(line)).length;
    const beyond=lines.some(line=>target.duration>0&&line.end>target.duration+.05);
    text('pdfCount','关联到「'+target.title+'」 · '+file.name+' · '+lines.length+' 句'+(untimed?' · '+untimed+' 句待对齐':' · 保留字幕时间标记')+
      (beyond?'。字幕超出音频时长，请核对节目。':'')+(target.lines.length?'。确认后替换当前文稿。':''));
    text('pdfExample',lines[0].text);
    const confirm=$('confirmPdf');
    confirm.onclick=async()=>{
      if(pdfDraft?.target!==episode)return;
      confirm.disabled=true;
      const previous={lines:target.lines,segmentPlan:target.segmentPlan,pdfName:target.pdfName,transcriptFingerprint:target.transcriptFingerprint};
      stopTranslation();
      stopAlignment();
      target.lines=mergeImportedTranscript(target.lines||[],pdfDraft.lines);
      prepareEpisode(target);
      rebuildSegments();
      target.pdfName=pdfDraft.name;
      target.transcriptFingerprint=pdfDraft.fingerprint;
      const saved=await persist();
      if(!saved){
        Object.assign(target,previous);
        if(episode===target)rebuildSegments();
        text('pdfCount','暂时无法保存文稿，请释放浏览器空间后重试。');
        confirm.disabled=false;
        return;
      }
      pdfDraft=null;
      if(episode!==target)return;
      if(target.loop?.mode!=='ab')player.clearRange();
      const position=resumeReady?audio.currentTime:target.position||0;
      player.lines=target.lines;
      player.index=player.find(position);
      lane=cueAt(target.lines,position);
      text('pdfLabel',target.pdfName);
      text('pdfHint','点击替换文稿');
      text('sourceDescription',target.lines.length+' 句');
      $('sources').open=false;
      paintReader();
      if(confirm.isConnected&&sheet.open)sheet.close();
      const count=target.lines.filter(validCue).length;
      report('已导入 '+target.lines.length+' 句。'+(count<target.lines.length?'翻译完成后可自动对齐时间轴。':''));
      translateEpisode(target);
    };
    sourceFeedback('pdfStatus','');
  }catch(error){if(request===fileRequest&&episode===target)sourceFeedback('pdfStatus',error.message,true);}
  finally{
    if(request===fileRequest){readingPdf=false;$('pdfFile').disabled=!episode;}
  }
}

function finishPreview(){
  if(!preview)return;
  const prior=preview;
  player.pause();
  player.clearRange(false);
  player.seek(prior.position);
  if(prior.range)player.setRange(prior.range,{loop:prior.range.loop,notify:false});
  player.rangeEnded=prior.ended;
  player.held=prior.held;
  player.index=prior.index;
  preview=null;
  player.emit();
}
$('cueTiming').onclick=()=>{
  const line=episode?.lines?.[lane];
  if(!line)return;
  const target=episode,position=currentPosition(),index=lane;
  player.pause();
  openSheet('校准本句','<p id="editSentence" lang="en"></p><div class="cueTimes"><label>句首（秒）<input class="dialogInput" type="number" min="0" step=".05" id="cueFrom"></label>'+
    '<label>句尾（秒）<input class="dialogInput" type="number" min="0" step=".05" id="cueTo"></label>'+
    '<button id="markFrom" class="option">当前位置作句首</button><button id="markTo" class="option">当前位置作句尾</button></div>'+
    '<div class="previewActions"><button class="option" id="previewFrom">听句首</button><button class="option" id="previewAll">试听整句</button><button class="option" id="previewTo">听句尾</button></div>'+
    '<p class="note" id="previewStatus" role="status"></p>'+
    '<details id="reviewDetails"><summary>校对文稿</summary><div class="reviewFields">'+
    '<p id="reviewHints" class="note"></p><label>英文原句<textarea id="reviewOriginal" class="dialogInput" rows="3" lang="en"></textarea></label>'+
    '<label>中文译文<textarea id="reviewTranslation" class="dialogInput" rows="2"></textarea></label>'+
    '<label>说话人<input id="reviewSpeaker" class="dialogInput" type="text"></label>'+
    '<p id="reviewHistory" class="note" hidden></p><button id="reviewPrevious" class="option" hidden>载入上一版</button></div></details>'+
    '<button id="saveCue" class="primary">保存校对</button><p id="cueError" role="status" class="note"></p>',$('cueTiming'));
  text('editSentence',line.text);
  text('reviewHints',transcriptIssues(target.lines,lane,target.duration).join(' · '));
  const showDetails=prior=>{
    $('reviewOriginal').value=prior.text||'';
    $('reviewTranslation').value=prior.zh||'';
    $('reviewSpeaker').value=prior.speaker||'';
  };
  showDetails(line);
  const earlier=line.revisions?.at(-1);
  if(earlier){
    $('reviewHistory').hidden=false;
    text('reviewHistory','已保留 '+line.revisions.length+' 次校对记录');
    $('reviewPrevious').hidden=false;
    $('reviewPrevious').onclick=()=>{
      showDetails(earlier.previous);
      $('cueFrom').value=earlier.previous.start??'';
      $('cueTo').value=earlier.previous.end??'';
    };
  }
  $('cueFrom').value=line.start??position.toFixed(2);
  $('cueTo').value=line.end??'';
  const updateHint=()=>{
    const start=$('cueFrom').valueAsNumber,end=$('cueTo').valueAsNumber;
    const previous=target.lines[index-1]?.end,next=target.lines[index+1]?.start;
    const overlap=Number.isFinite(previous)&&start<previous||Number.isFinite(next)&&end>next;
    text('previewStatus',!source?'音频缺失，仍可手动校对。':overlap?'与相邻句时间重叠，请试听后核对。':'句首和句尾试听会带上相邻语音。');
  };
  $('cueFrom').oninput=$('cueTo').oninput=updateHint;
  updateHint();
  for(const id of ['previewFrom','previewAll','previewTo']){
    disable(id,!source);
    $(id).onclick=()=>{
      try{
        const duration=audio.duration||target.duration;
        let start=$('cueFrom').valueAsNumber,end=$('cueTo').valueAsNumber;
        if(id==='previewFrom'){end=start+1.25;start=Math.max(0,start-.4);}
        if(id==='previewTo'){start=Math.max(0,end-1.25);end+=.4;}
        if(duration>0&&id!=='previewAll')end=Math.min(duration,end);
        const range=checkedTiming(start,end,duration);
        preview??={position,range:player.range,ended:player.rangeEnded,held:player.held,index:player.index};
        text('cueError','');
        if(!player.playRange(range))throw Error('请检查试听范围。');
      }catch(error){text('cueError',error.message);}
    };
  }
  for(const [id,field] of [['markFrom','cueFrom'],['markTo','cueTo']])$(id).onclick=()=>{$(field).value=currentPosition().toFixed(2)};
  const save=$('saveCue'),errorStatus=$('cueError');
  save.onclick=async()=>{
    if(episode!==target||!target.lines.includes(line))return;
    save.disabled=true;
    const prior={...line};
    try{
      finishPreview();
      const timingChanged=$('cueFrom').value!==String(line.start??position.toFixed(2))||$('cueTo').value!==String(line.end??'');
      const changes=timingChanged?checkedTiming($('cueFrom').value,$('cueTo').value,audio.duration||target.duration):{};
      const english=$('reviewOriginal').value.trim(),zh=$('reviewTranslation').value.trim(),speaker=$('reviewSpeaker').value.trim();
      if(!english)throw Error('请输入英文原句。');
      if(english!==line.text)changes.text=english;
      if(zh!==(line.zh||'')){changes.zh=zh;changes.zhSource='manual';}
      if(speaker!==(line.speaker||''))changes.speaker=speaker;
      Object.assign(line,reviewedLine(line,changes));
      if(!await persist()){
        for(const field of [...Object.keys(changes),'revisions']){
          if(Object.hasOwn(prior,field))line[field]=prior[field];
          else delete line[field];
        }
        throw Error('时间轴未能保存，请稍后重试。');
      }
      if(episode!==target)return;
      rebuildSegments();
      if(timingChanged&&target.loop?.mode!=='ab'){
        player.clearRange();
        if(target.loop?.mode==='segment'&&currentSegment()?.range)player.setRange(currentSegment().range,{loop:true});
      }
      player.lines=target.lines;
      if(save.isConnected&&sheet.open)sheet.close();
      paintReader();
      report('已保存本句校对。');
    }catch(error){errorStatus.textContent=error.message;}
    finally{save.disabled=false;}
  };
};

function workspaceBusy(){
  return importing||readingPdf||readingAudio||translationJob||alignmentJob||sheet.open;
}
async function installUpdate(){
  const waiting=updateRegistration?.waiting;
  if(!waiting&&!updateInAnotherTab)return false;
  if(updateInProgress)return true;
  if(workspaceBusy()){
    showUpdate();
    updateFeedback('当前任务完成后，再点「更新可用」。');
    return true;
  }
  updateInProgress=true;
  $('update').disabled=true;
  updateFeedback('正在保存进度并安装更新…');
  const saved=await (checkpoint(audio.currentTime,true)||persist());
  if(!saved||workspaceBusy()){
    updateInProgress=false;
    $('update').disabled=false;
    showUpdate();
    updateFeedback(saved?'当前任务完成后，再点「更新可用」。':'进度暂未保存，请稍后重试更新。');
    return true;
  }
  if(waiting&&updateRegistration.waiting===waiting){
    waiting.postMessage({type:'activate-update'});
  }else{
    location.reload();
  }
  return true;
}
$('update').onclick=async()=>{
  if(!$('update').disabled&&'serviceWorker'in navigator){
    $('update').disabled=true;
    updateFeedback('正在检查更新…');
    try{
      updateRegistration??=await navigator.serviceWorker.getRegistration()||await registerAppCache();
      if(!updateRegistration){updateFeedback('应用缓存尚未就绪，可稍后重试。');return;}
      if(await installUpdate())return;
      const job=await updateRegistration.update();
      if(await installUpdate())return;
      const worker=job.installing;
      if(worker){
        const stateChanged=()=>{
          if(worker.state==='installed')void installUpdate();
          else if(worker.state==='redundant')updateFeedback('更新下载未完成，请稍后重试。');
        };
        updateFeedback('正在下载新版…');
        worker.addEventListener('statechange',stateChanged);
        stateChanged();
      }else updateFeedback('已是最新版本。');
    }catch{updateFeedback('当前无法检查更新，请联网后重试。');}
    finally{if(!updateInProgress)$('update').disabled=false;}
  }else if(!('serviceWorker'in navigator))location.reload();
};
const canCache='serviceWorker'in navigator;
if(canCache){
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    if(updateInProgress){location.reload();return;}
    const controller=navigator.serviceWorker.controller;
    if(!activeController)activeController=controller;
    else if(controller&&controller!==activeController){
      updateInAnotherTab=true;
      showUpdate();
      updateFeedback('新版已下载，点「更新可用」即可切换。');
    }
  });
}
let registering;
function registerAppCache(){
  return registering??=navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).then(registration=>{
    updateRegistration=registration;
    if(registration.waiting&&navigator.serviceWorker.controller)showUpdate();
    registration.addEventListener('updatefound',()=>registration.installing?.addEventListener('statechange',()=>{
      if(registration.waiting&&navigator.serviceWorker.controller&&!updateInProgress)showUpdate();
    }));
    return registration;
  }).catch(error=>{registering=null;throw error;});
}
function afterLaunchPaint(){
  return new Promise(resolve=>{
    if(document.hidden)setTimeout(resolve,0);
    else requestAnimationFrame(()=>setTimeout(resolve,0));
  });
}
function showUpdate(){
  text('updateLabel','更新可用');
  $('update').toggleAttribute('data-ready',true);
}

function showDeviceStatus(message){
  deviceStatus=message;
  if($('deviceStatus'))text('deviceStatus',message);
  if(!privateSite&&RESUME_API){
    $('syncStatus').hidden=!message;
    text('syncStatus',message);
  }
}
async function sendableWorkspace(){
  await saveQueue;
  const [records,settings]=await Promise.all([get('library'),get('prefs')]);
  const {readSyncedFocus,syncableEpisode}=await import('./device-sync.js');
  const entry=records?.[RESUME_EPISODE];
  const online=entry&&!entry.local?{[RESUME_EPISODE]:syncableEpisode(entry)}:{};
  const last=online[RESUME_EPISODE]?RESUME_EPISODE:'';
  const focus=last?readSyncedFocus(settings?.teaFocus):undefined;
  return {version:1,library:online,last,lastAt:last===settings?.last?settings.lastAt||0:0,...(focus?{focus}:{})};
}
async function applyDeviceWorkspace(incoming,expected){
  const {applySyncedEpisode,readSyncedFocus}=await import('./device-sync.js');
  const newest=await sendableWorkspace();
  if(!canApplyDeviceWorkspace()||!sameValue(newest,expected))return false;
  const saved=await get('prefs');
  if(saved?.removedEpisodes?.[RESUME_EPISODE])return true;
  const record=incoming.library[RESUME_EPISODE];
  if(record&&!library[RESUME_EPISODE]?.local){
    library[RESUME_EPISODE]=applySyncedEpisode(library[RESUME_EPISODE],record);
    const focus=readSyncedFocus(incoming.focus);
    if(focus)prefs.teaFocus=focus;
    else if(!episode&&typeof prefs.immersive!=='boolean'&&record.lines.length)prefs.immersive=true;
  }
  if(record&&(!episode||episode.id===RESUME_EPISODE)){
    prefs.last=RESUME_EPISODE;
    prefs.lastAt=incoming.lastAt;
  }
  const next=library[prefs.last]||episode||Object.values(library)[0];
  if(!episode&&next){
    const saved=await persist();
    if(saved&&!episode)await selectEpisode(next,{saveOutgoing:false});
    return saved;
  }
  if(next&&next!==episode)await selectEpisode(next,{saveOutgoing:false});
  return persist();
}
function canApplyDeviceWorkspace(){
  return audio.paused&&!pendingSeekSave&&!player.waitTimer&&!translationJob&&!alignmentJob&&!importing&&!readingPdf&&!readingAudio&&
    (!sheet.open||Boolean($('devicePairCode')));
}
async function startDeviceSync(code){
  const {connectDevices}=await import('./device-sync.js');
  const client=await connectDevices({
    endpoint:RESUME_API,code,getState:sendableWorkspace,apply:applyDeviceWorkspace,report:showDeviceStatus,
    canApply:canApplyDeviceWorkspace,
  });
  const previous=deviceSync;
  const priorCode=deviceCode;
  const okay=await client.refresh();
  if(!okay&&priorCode!==code){client.stop();return false;}
  try{if(storedDeviceCode!==code)await put('device-resume-code',code);}
  catch(error){client.stop();throw error;}
  previous?.stop();
  deviceSync=client;
  deviceCode=storedDeviceCode=code;
  if(!okay)client.schedule();
  return true;
}
function makeDeviceLink(code){
  const url=new URL('./connect.html',location.href);
  url.hash=new URLSearchParams({resume:code}).toString();
  return url.href;
}
function openDeviceSheet(trigger=document.activeElement){
  openSheet('跨设备续听','<p class="note">在这台设备的主屏幕应用里粘贴一次私密续听链接。连接后，打开图标即可回到《Talking about tea》的进度、句子和专注模式。</p>'+
    '<label>续听链接<input id="devicePairCode" class="dialogInput" type="text" autocomplete="off" spellcheck="false"></label>'+
    '<p id="deviceStatus" class="note" role="status"></p><div class="sheetRow">'+
    '<button id="pairDevice" type="button" class="primary">连接这台设备</button>'+
    '<button id="pasteDeviceLink" type="button" class="option" hidden>粘贴续听链接</button>'+
    '<button id="copyDeviceLink" type="button" class="option" hidden>复制续听链接</button>'+
    '<button id="backToLibrary" type="button" class="option">返回节目库</button></div>',trigger);
  const field=$('devicePairCode');
  field.placeholder='粘贴你的私密续听链接';
  if(deviceCode)field.value=makeDeviceLink(deviceCode);
  $('copyDeviceLink').hidden=!deviceCode;
  $('copyDeviceLink').onclick=async()=>{
    try{await navigator.clipboard.writeText(makeDeviceLink(deviceCode));showDeviceStatus('续听链接已复制');}
    catch{field.focus();field.select();showDeviceStatus('链接已选中，可手动复制。');}
  };
  $('backToLibrary').onclick=()=>void openLibrary();
  showDeviceStatus(deviceStatus);
  const pair=$('pairDevice');
  const paste=$('pasteDeviceLink');
  paste.hidden=!navigator.clipboard?.readText||Boolean(deviceCode);
  paste.onclick=async()=>{
    try{
      const value=await navigator.clipboard.readText();
      if(!field.isConnected)return;
      const {readDeviceCode}=await import('./device-sync.js');
      if(!readDeviceCode(value))throw Error('invalid link');
      field.value=value;
      pair.click();
    }catch{
      if(!field.isConnected)return;
      field.focus();
      showDeviceStatus('请在上方输入框中手动粘贴私密续听链接。');
    }
  };
  pair.onclick=async()=>{
    if(pair.disabled)return;
    pair.disabled=true;
    showDeviceStatus('正在查找上次学习…');
    try{
      const {readDeviceCode}=await import('./device-sync.js');
      const code=readDeviceCode(field.value);
      if(!code)throw Error('请粘贴完整的续听链接。');
      if(await startDeviceSync(code)&&pair.isConnected){
        if(location.hash.startsWith('#resume='))history.replaceState(history.state,'',location.pathname+location.search);
        sheet.close();
      }
    }catch(error){showDeviceStatus(error.message);}
    finally{pair.disabled=false;}
  };
}

const pairingEnabled=Boolean(RESUME_API&&!privateSite);
const boot=readStartup(pairingEnabled).then(async ([localLibrary,localPrefs,savedCode])=>{
  library=Object.assign(Object.create(null),localLibrary);
  prefs=localPrefs||{};
  storedDeviceCode=savedCode||'';
  savedWorkspace=structuredClone({library,prefs});
  libraryState='ready';
  view=['focus','full','segment'].includes(prefs.readingView)?prefs.readingView:'segment';
  const initial=library[prefs.last]||Object.values(library)[0];
  if(initial&&pairingEnabled&&initial.id===RESUME_EPISODE&&!initial.local&&!prefs.teaFocus&&typeof prefs.immersive==='boolean'){
    prefs.teaFocus={enabled:prefs.immersive,at:prefs.lastAt||initial.positionAt||1};
    void persist();
  }
  restoringDevice=Boolean(!initial&&pairingEnabled&&!prefs.removedEpisodes?.[RESUME_EPISODE]&&
    (storedDeviceCode||location.hash.startsWith('#resume=')));
  await selectEpisode(initial);
  const url=new URLSearchParams(location.search).get('url')||new URLSearchParams(location.search).get('text');
  if(url)$('podcastUrl').value=url;
  if(privateSite){
    // Local playback is interactive before the authenticated refresh starts.
    const originalOperation=operation;
    const allowPull=()=>audio.paused&&!translationJob&&!alignmentJob&&!importing&&!readingPdf&&!$('sheet').open;
    const hydrate=()=>{
      view=['focus','full','segment'].includes(prefs.readingView)?prefs.readingView:'segment';
      const item=library[prefs.last]||Object.values(library)[0];
      if(item&&item!==episode)void selectEpisode(item,{saveOutgoing:false});
      else{
        const rate=prefs.rate||1;
        if(player.options.rate!==rate)player.configure({rate});
        paintReader();
      }
    };
    const {openCloud}=await import('./cloud.js');
    $('syncStatus').hidden=false;
    cloud=await openCloud({library,prefs,get,put,putAll,report:state=>text('syncStatus',state.text),onHydrate:hydrate,allowPull});
    cloud?.start();
    if(operation===originalOperation)hydrate();
  }
}).catch(()=>{
  libraryState='error';
  $('startupStatus').dataset.reported='';
  text('startupStatus','暂时无法读取本机学习记录，请重新载入应用。');
  report('浏览器存储暂不可用。请关闭隐私浏览后重试。');
});
const launchPainted=boot.then(afterLaunchPaint);
if(canCache)void launchPainted.then(registerAppCache).catch(()=>{});
if(pairingEnabled)void launchPainted.then(async()=>{
  if(libraryState!=='ready')return;
  const fragment=location.hash;
  const saved=storedDeviceCode;
  if(!saved&&!fragment.startsWith('#resume='))return;
  try{
    const {readDeviceCode}=await import('./device-sync.js');
    const pasted=readDeviceCode(fragment);
    const code=pasted||readDeviceCode(saved);
    if(!code)return;
    deviceCode=pasted?'':code;
    if(await startDeviceSync(code)){
      if(pasted)history.replaceState(history.state,'',location.pathname+location.search);
    }else if(pasted){
      openDeviceSheet();
      $('devicePairCode').value=makeDeviceLink(pasted);
    }
  }catch{showDeviceStatus('暂时无法连接续听服务。');}
  finally{
    const wasRestoring=restoringDevice;
    restoringDevice=false;
    if(!episode&&wasRestoring){
      paintReader();
      if(deviceStatus==='续听已同步')showDeviceStatus('续听已连接，暂时没有可恢复的节目。');
    }
  }
});
