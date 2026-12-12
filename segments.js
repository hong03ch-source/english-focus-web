const hasTime=value=>Number.isFinite(value)&&value>=0;
const keyOf=line=>`${line.text}\u0000${line.speaker||''}`;
const shortAck=/^(?:yes|yeah|yep|no|right|okay|ok|sure|exactly|of course|hmm|oh|mm-hmm|hi|hello)[.!?,\s]*$/i;
const greeting=/^(?:hi|hello|hey)\b/i;
const reaction=/^(?:am I|really|did you|do you|is it|oh really)\?/i;
const pivot=/^(?:anyway|on an?other note|moving on|by the way|let['’]s (?:move on|talk about|look at)|finally)\b/i;
const connection=/^(?:and|but|because|so|then|also|for example|for instance|that|this|it|they|which|when|if|well|I mean)\b/i;
const count=text=>text.trim().split(/\s+/).length;
const otherSpeaker=(a,b)=>Boolean(a.speaker&&b.speaker&&a.speaker!==b.speaker);

function hash(text){
  let value=2166136261;
  for(let i=0;i<text.length;i++)value=Math.imul(value^text.charCodeAt(i),16777619);
  return (value>>>0).toString(36);
}

function identify(lines){
  const reserved=new Set(lines.map(line=>line.id).filter(id=>typeof id==='string'&&id.length));
  const seen=new Set();
  const versions=new Map();
  return lines.map(line=>{
    if(typeof line.id==='string'&&line.id&&!seen.has(line.id)){seen.add(line.id);return line;}
    const stem='s-'+hash(keyOf(line));
    let number=versions.get(stem)||0,id;
    do{id=stem+'-'+(++number);}while(reserved.has(id)||seen.has(id));
    versions.set(stem,number);
    seen.add(id);
    return {...line,id};
  });
}

function follows(group,next){
  const first=group[0],previous=group.at(-1);
  if(pivot.test(next.text.trim()))return false;
  const gap=hasTime(next.start)&&hasTime(previous.end)?next.start-previous.end:null;
  if(gap!==null&&gap>1.65)return false;
  if(greeting.test(first.text))return group.length===1&&greeting.test(next.text);
  if(greeting.test(next.text))return false;
  const span=hasTime(next.end)&&hasTime(first.start)?next.end-first.start:null;
  const words=group.reduce((sum,line)=>sum+count(line.text),count(next.text));
  if(span!==null&&span>16||words>46)return false;
  const question=/\?\s*["'”’)]*$/.test(previous.text.trim());
  const answer=question&&!/\?\s*$/.test(next.text.trim());
  const acknowledgment=shortAck.test(next.text.trim())||shortAck.test(previous.text.trim());
  if(group.length>=3&&!(group.length===3&&words<=13&&(answer||acknowledgment)))return false;
  if(otherSpeaker(previous,next))return answer||acknowledgment&&words<=15||group.length===1&&reaction.test(next.text);
  if(previous.paragraph!=null&&next.paragraph!=null&&previous.paragraph!==next.paragraph){
    return answer||connection.test(next.text.trim())&&words<=23;
  }
  return answer||connection.test(next.text.trim())||acknowledgment||
    (previous.paragraph!=null&&previous.paragraph===next.paragraph)||
    (group.length===1&&span!==null&&span<=7&&words<=24);
}

const newGroup=lines=>({id:'g-'+lines[0].id,sentenceIds:lines.map(line=>line.id)});
function suggest(lines){
  const groups=[];
  let current=[];
  for(const line of lines){
    if(current.length&&!follows(current,line)){groups.push(newGroup(current));current=[];}
    current.push(line);
  }
  if(current.length)groups.push(newGroup(current));
  return groups;
}

export function prepareSegments(item){
  const source=Array.isArray(item.lines)?item.lines:[];
  const identified=identify(source);
  const lines=identified.every((line,i)=>line===source[i])?source:identified;
  const plan=item.segmentPlan;
  const groups=Array.isArray(plan?.groups)?plan.groups:[];
  const byId=new Map(lines.map((line,i)=>[line.id,i]));
  const used=new Set(),groupIds=new Set();
  const kept=groups.filter(group=>{
    if(typeof group?.id!=='string'||groupIds.has(group.id)||!Array.isArray(group.sentenceIds)||!group.sentenceIds.length)return false;
    const first=byId.get(group.sentenceIds[0]);
    if(first===undefined||!group.sentenceIds.every((id,i)=>byId.get(id)===first+i&&!used.has(id)))return false;
    group.sentenceIds.forEach(id=>used.add(id));
    groupIds.add(group.id);
    return true;
  });
  if(plan&&kept.length===groups.length&&used.size===lines.length)return {lines,segmentPlan:plan};
  // Replacing a PDF retains intact, ordered spans and proposes groups only over uncovered runs.
  const result=kept.slice();
  let run=[];
  const fill=()=>{
    for(const group of suggest(run)){
      let id=group.id;
      while(groupIds.has(id))id+='-new';
      groupIds.add(id);
      result.push({...group,id});
    }
    run=[];
  };
  for(const line of lines){
    if(used.has(line.id))fill();
    else run.push(line);
  }
  fill();
  if(!plan?.editedAt)result.sort((a,b)=>byId.get(a.sentenceIds[0])-byId.get(b.sentenceIds[0]));
  return {lines,segmentPlan:{groups:result,editedAt:Number.isFinite(plan?.editedAt)?plan.editedAt:0}};
}

export function segmentTimeline(lines,plan,duration){
  const byId=new Map(lines.map((line,i)=>[line.id,i]));
  const entries=(plan?.groups||[]).map(group=>({...group,indices:group.sentenceIds.map(id=>byId.get(id))}));
  const chronological=entries.slice().sort((a,b)=>a.indices[0]-b.indices[0]);
  for(let i=0;i<chronological.length;i++){
    const entry=chronological[i],next=chronological[i+1];
    const from=lines[entry.indices[0]]?.start;
    const to=next?lines[next.indices[0]]?.start:hasTime(duration)&&duration>0?duration:null;
    let previous=from;
    const ordered=entry.indices.every(index=>{
      const time=lines[index]?.start;
      if(!hasTime(time))return true;
      const valid=time>=previous&&(to===null||!hasTime(to)||time<to);
      previous=time;
      return valid;
    });
    const valid=hasTime(from)&&ordered&&(!next&&to===null||hasTime(to)&&to>from&&(!hasTime(duration)||!duration||to<=duration+.02));
    const check=entry.indices.some(index=>{
      const line=lines[index],following=lines[index+1];
      return !hasTime(line.start)||!hasTime(line.end)||line.end<=line.start||line.confidence==='low'||
        (hasTime(following?.start)&&line.end>following.start+.02);
    });
    Object.assign(entry,{check,start:hasTime(from)?from:null,end:hasTime(to)?to:null,range:valid?{start:from,end:next?to:null}:null});
  }
  return entries;
}

export function editSegments(lines,plan,{type,id,other,offset,direction}){
  const groups=plan.groups.slice();
  const index=groups.findIndex(group=>group.id===id);
  if(index<0)return null;
  const current=groups[index],ids=current.sentenceIds;
  if(type==='move'){
    const destination=index+direction;
    if(![-1,1].includes(direction)||!groups[destination])return null;
    [groups[index],groups[destination]]=[groups[destination],current];
  }else if(type==='split'){
    if(!Number.isInteger(offset)||offset<=0||offset>=ids.length)return null;
    const later=ids.slice(offset);
    let nextId='g-'+later[0];
    while(groups.some(group=>group.id===nextId))nextId+='-new';
    groups.splice(index,1,{...current,sentenceIds:ids.slice(0,offset)},{id:nextId,sentenceIds:later});
  }else if(type==='merge'){
    const otherIndex=groups.findIndex(group=>group.id===other);
    if(otherIndex<0||otherIndex===index)return null;
    const byId=new Map(lines.map((line,i)=>[line.id,i]));
    const candidate=groups[otherIndex];
    const joined=[...ids,...candidate.sentenceIds].sort((a,b)=>byId.get(a)-byId.get(b));
    if(!joined.every((sentence,i)=>byId.get(sentence)===byId.get(joined[0])+i))return null;
    groups.splice(Math.max(index,otherIndex),1);
    groups.splice(Math.min(index,otherIndex),1,{id:current.id,sentenceIds:joined});
  }else return null;
  return {groups,editedAt:Math.max(Date.now(),(plan.editedAt||0)+1)};
}
