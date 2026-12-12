const validId=id=>typeof id==='string'&&id.length>0&&id.length<=2040&&
  !['__proto__','constructor','prototype'].includes(id);
const finiteTime=value=>Number.isFinite(value)&&value>=0;
const signature=line=>[line.text.trim(),String(line.speaker||'').trim()].join('\u0000');
const timed=line=>finiteTime(line.start)&&finiteTime(line.end)&&line.end>line.start;
const validString=(value,max)=>typeof value==='string'&&value.trim()&&value.length<=max;
const MAX_BACKUP=16*1024*1024;

// A small JSON index followed by the original audio bytes. No base64 copies.
export async function audioDigest(blob){
  const hash=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
}
export async function createBackup(episodes,last,readAudio){
  const files=[],audio=[];
  for(const item of episodes){
    if(!item.local)continue;
    const blob=await readAudio(item.id);
    if(!blob?.size)throw Error('缺少「'+item.title+'」的音频，请重新选择原文件再备份。');
    const digest=await audioDigest(blob);
    if(item.audioHash&&digest!==item.audioHash)throw Error('「'+item.title+'」的音频与记录不符。');
    audio.push({id:item.id,size:blob.size,type:blob.type,digest});
    files.push(blob);
  }
  const index=JSON.stringify({version:1,episodes,prefs:{last},...(files.length?{audio}:{})});
  parseLibraryBackup(index);
  const manifest=new Blob([index],{type:'application/json'});
  if(manifest.size>MAX_BACKUP)throw Error('文稿数据超过 16 MB，无法生成可恢复的备份。');
  if(!files.length)return manifest;
  const header=new Uint8Array([69,70,66,49,0,0,0,0]);
  new DataView(header.buffer).setUint32(4,manifest.size);
  return new Blob([header,await audioDigest(manifest),manifest,...files],{type:'application/octet-stream'});
}

export async function readBackup(file){
  const header=await file.slice(0,8).arrayBuffer();
  const binary=header.byteLength===8&&new DataView(header).getUint32(0)===0x45464231;
  const length=binary?new DataView(header).getUint32(4):file.size;
  if(length>MAX_BACKUP)throw Error('文稿索引超过 16 MB，无法打开。');
  const invalid=()=>Error('备份不完整或校验失败，请重新选择原始备份。');
  let offset=(binary?72:0)+length;
  const manifest=file.slice(binary?72:0,offset);
  if(binary&&await audioDigest(manifest)!==await file.slice(8,72).text())throw invalid();
  const index=await manifest.text();
  const imported=parseLibraryBackup(index);
  if(!binary)return imported;
  const audio=JSON.parse(index).audio;
  const media=new Map();
  const local=new Map(imported.episodes.filter(item=>item.local).map(item=>[item.id,item]));
  if(!Array.isArray(audio)||audio.length!==local.size)throw invalid();
  for(const entry of audio){
    const item=local.get(entry?.id);
    if(!item||media.has(entry.id)||!Number.isSafeInteger(entry.size)||entry.size<=0||
      entry.size>100*1024*1024||offset+entry.size>file.size)throw invalid();
    const blob=file.slice(offset,offset+entry.size,entry.type||'');
    const digest=await audioDigest(blob);
    if(digest!==entry.digest||item.audioHash&&digest!==item.audioHash||
        item.id.startsWith('local:')&&item.id!=='local:'+digest)throw invalid();
    media.set(entry.id,blob);
    offset+=entry.size;
  }
  if(offset!==file.size)throw invalid();
  return {...imported,media};
}

export function parseLibraryBackup(raw){
  if(typeof raw!=='string'||raw.length>MAX_BACKUP)throw Error('备份超过 16 MB，请选择较小的备份。');
  let data;
  try{data=JSON.parse(raw.replace(/^\uFEFF/,''));}
  catch{throw Error('无法读取备份，请选择原工作台导出的 JSON 文件或粘贴完整内容。');}
  const items=data?.format==='english-focus-episode'?[data.episode]:data?.episodes;
  if(data?.version!==1||!Array.isArray(items)||!items.length||items.length>1000||
    items.some(item=>!item||!validId(item.id)||!validString(item.title,1000)||!Array.isArray(item.lines)||
      item.lines.length>8000||item.lines.some(line=>!line||!validString(line.text,16000)))){
    throw Error('备份中没有可恢复的节目。');
  }
  if(new Set(items.map(item=>item.id)).size!==items.length)throw Error('备份中有重复的节目编号，请检查原始备份。');
  const episodes=items.map(item=>{
    const clean={...item,position:finiteTime(item.position)?item.position:0};
    clean.lines=item.lines.map(line=>{
      const cue={...line};
      if(cue.revisions!=null&&(!Array.isArray(cue.revisions)||cue.revisions.some(r=>typeof r?.previous?.text!=='string')))
        throw Error('备份的校对记录不完整，请检查原始备份。');
      if(!timed(cue)){cue.start=null;cue.end=null;}
      if(typeof cue.zh!=='string')delete cue.zh;
      if(typeof cue.speaker!=='string')delete cue.speaker;
      return cue;
    });
    return clean;
  });
  return {episodes,preferredId:typeof data.prefs?.last==='string'?data.prefs.last:''};
}

function sameTranscript(first,second){
  return first.length===second.length&&first.every((line,i)=>signature(line)===signature(second[i]));
}
function combineEpisode(saved,incoming){
  const adopted={...saved};
  for(const field of ['show','cover','guid','audio','duration','pdfName','officialUrl']){
    if(!adopted[field]&&incoming[field])adopted[field]=incoming[field];
  }
  if(!saved.lines?.length)adopted.lines=incoming.lines;
  else if(incoming.lines.length){
    adopted.lines=saved.lines.map((line,i)=>{
      const other=incoming.lines[i];
      const merged={...line};
      for(const field of ['zh','zhSource','note','star','hard','mistake','speaker']){
        if(!merged[field]&&other[field])merged[field]=other[field];
      }
      if(!timed(line)&&timed(other)){
        Object.assign(merged,{start:other.start,end:other.end,confidence:other.confidence});
      }
      return merged;
    });
  }
  if((!saved.position&&!saved.positionAt)||Number(incoming.positionAt||0)>Number(saved.positionAt||0)){
    adopted.position=incoming.position;
    if(incoming.positionAt)adopted.positionAt=incoming.positionAt;
    if(incoming.resumeCue)adopted.resumeCue=incoming.resumeCue;
    else delete adopted.resumeCue;
  }
  const plan=incoming.segmentPlan;
  if(Array.isArray(plan?.groups)&&(plan.editedAt||0)>(adopted.segmentPlan?.editedAt||-1)&&incoming.lines.length===adopted.lines?.length){
    const ids=new Map();
    adopted.lines=adopted.lines.map((line,i)=>{
      const importedId=incoming.lines[i].id;
      if(!importedId)return line;
      ids.set(importedId,line.id||importedId);
      return line.id?line:{...line,id:importedId};
    });
    adopted.segmentPlan={...plan,groups:plan.groups.filter(group=>Array.isArray(group?.sentenceIds))
      .map(group=>({...group,sentenceIds:group.sentenceIds.map(id=>ids.get(id)||id)}))};
  }
  return adopted;
}

export function mergeLibraryBackup(library,{episodes,preferredId}){
  const result=Object.assign(Object.create(null),library);
  const destinations=new Map();
  let added=0,merged=0,firstId,selectedId;
  for(const incoming of episodes){
    const matches=Object.values(result).filter(item=>item.local||incoming.local?
      Boolean(item.local&&incoming.local&&(item.id===incoming.id||item.audioHash&&item.audioHash===incoming.audioHash)):
      item.id===incoming.id||Boolean(incoming.guid&&item.guid===incoming.guid)||
      Boolean(incoming.audio&&item.audio===incoming.audio));
    const candidate=matches.find(item=>!item.lines?.length||!incoming.lines.length||
      sameTranscript(item.lines,incoming.lines));
    let id=incoming.id;
    if(candidate){
      id=candidate.id;
      result[id]=combineEpisode(candidate,incoming);
      merged++;
    }else{
      if(Object.hasOwn(result,id)){
        const stem='backup:'+id.slice(0,1950);
        let number=1;
        while(Object.hasOwn(result,stem+':'+number))number++;
        id=stem+':'+number;
      }
      result[id]={...incoming,id};
      added++;
    }
    firstId??=id;
    destinations.set(incoming.id,id);
    if(incoming.id===preferredId)selectedId=id;
  }
  return {library:result,added,merged,selectedId:selectedId||firstId,destinations};
}
