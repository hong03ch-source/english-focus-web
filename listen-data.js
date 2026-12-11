export function checkedTiming(from,to,duration){
  if(from===''&&to==='')return {start:null,end:null,confidence:'low'};
  const start=Number(from),end=Number(to);
  if(from===''||to===''||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||
     (Number.isFinite(duration)&&duration>0&&end>duration+.01)){
    throw Error('请填写音频范围内的有效起止位置。结束时间须晚于开始时间。');
  }
  return {start,end,confidence:'manual'};
}

export function transcriptIssues(lines,index,duration){
  const line=lines[index];
  if(!line)return [];
  const issues=[];
  const normalize=value=>value.trim().replace(/[\s\p{P}]+/gu,'').toLowerCase();
  if([lines[index-1],lines[index+1]].some(other=>other&&other.speaker===line.speaker&&normalize(other.text)===normalize(line.text)))issues.push('与相邻句的原文相同');
  if(!Number.isFinite(line.start)||!Number.isFinite(line.end)||line.start<0||line.end<=line.start||duration>0&&line.end>duration+.01)issues.push('时间轴待核对');
  if(Number.isFinite(line.start)&&Number.isFinite(lines[index-1]?.start)&&line.start<lines[index-1].start)issues.push('句首早于前一句');
  if(!line.zh?.trim())issues.push('缺少中文译文');
  return issues;
}

export function reviewedLine(line,changes,at=Date.now()){
  const fields=['text','zh','speaker','start','end','confidence','zhSource'];
  if(fields.every(field=>!(field in changes)||line[field]===changes[field]))return line;
  const previous=Object.fromEntries(fields.filter(field=>Object.hasOwn(line,field)).map(field=>[field,line[field]]));
  return {...line,...changes,revisions:[...(line.revisions||[]),{at,previous}]};
}

export function mergeImportedTranscript(previous,incoming){
  const normalize=text=>String(text||'').trim().replace(/\s+/g,' ').toLowerCase();
  const textKey=line=>normalize(line.text);
  const original=line=>line.revisions?.[0]?.previous||line;
  const wanted=new Map();
  const existing=new Map();
  for(const line of incoming)wanted.set(textKey(line),(wanted.get(textKey(line))||0)+1);
  for(const line of previous){
    const correctedKey=textKey(line),originalKey=textKey(original(line));
    const key=wanted.has(originalKey)?originalKey:correctedKey;
    if(!wanted.has(key))continue;
    if(!existing.has(key))existing.set(key,[]);
    existing.get(key).push(line);
  }
  return incoming.map(line=>{
    const key=textKey(line),matching=existing.get(key);
    if(!matching||matching.length!==wanted.get(key))return line;
    let index=matching.findIndex(old=>[old.speaker,original(old).speaker].some(speaker=>normalize(speaker)===normalize(line.speaker)));
    if(index<0&&matching.length===1&&(!matching[0].speaker||!line.speaker))index=0;
    if(index<0)return line;
    const [old]=matching.splice(index,1);
    wanted.set(key,wanted.get(key)-1);
    const updated={...old,...line,speaker:line.speaker||old.speaker};
    if(old.revisions?.length){
      if(original(old).text!==old.text)updated.text=old.text;
      if((original(old).speaker||'')!==(old.speaker||''))updated.speaker=old.speaker;
    }
    if(old.confidence==='manual'||line.start==null&&old.start!=null){
      Object.assign(updated,{start:old.start,end:old.end,confidence:old.confidence});
    }else if(old.start!==line.start||old.end!==line.end){
      updated.confidence=line.confidence;
    }
    if(old.zh&&(!line.zh||old.zhSource==='manual'||old.zhSource==='reviewed')){
      Object.assign(updated,{zh:old.zh,zhSource:old.zhSource});
    }
    return updated;
  });
}

