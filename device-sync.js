import {mergeRecords,sameValue} from './merge-sync.js';

const KEY_FORMAT=/^[A-Za-z0-9_-]{43}$/;
const encoder=new TextEncoder();
const decoder=new TextDecoder();
const context=encoder.encode('English Focus · device continuation · v1');
const empty=()=>({version:1,library:{},last:'',lastAt:0});
const maxEnvelopeBytes=1000000;

export function toBase64Url(bytes){
  let binary='';
  for(let offset=0;offset<bytes.length;offset+=8192){
    binary+=String.fromCharCode(...bytes.subarray(offset,offset+8192));
  }
  return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function fromBase64Url(text){
  return Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')),char=>char.charCodeAt(0));
}
export function readDeviceCode(value){
  const input=String(value||'').trim();
  if(KEY_FORMAT.test(input))return input;
  const fragment=input.startsWith('#')?input.slice(1):input.split('#')[1];
  const code=new URLSearchParams(fragment).get('resume');
  return KEY_FORMAT.test(code||'')?code:'';
}
export async function deviceKeys(code){
  if(!readDeviceCode(code)||!KEY_FORMAT.test(code))throw Error('续听链接无效。');
  const secret=await crypto.subtle.importKey('raw',fromBase64Url(code),'HKDF',false,['deriveBits','deriveKey']);
  const target=info=>({name:'HKDF',hash:'SHA-256',salt:context,info:encoder.encode(info)});
  const [key,access]=await Promise.all([
    crypto.subtle.deriveKey(target('content'),secret,{name:'AES-GCM',length:256},false,['encrypt','decrypt']),
    crypto.subtle.deriveBits(target('relay access'),secret,256),
  ]);
  return {key,access:toBase64Url(new Uint8Array(access))};
}
export async function sealWorkspace(state,key){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:context},key,encoder.encode(JSON.stringify(state)));
  const envelope=JSON.stringify({version:1,iv:toBase64Url(iv),body:toBase64Url(new Uint8Array(encrypted))});
  if(envelope.length>maxEnvelopeBytes)throw Error('节目库超过在线续听容量，资料已保存在本机。');
  return envelope;
}
export async function openWorkspace(envelope,key){
  if(envelope.length>maxEnvelopeBytes)throw Error('在线资料过大。');
  const data=JSON.parse(envelope);
  if(data?.version!==1||typeof data.iv!=='string'||typeof data.body!=='string')throw Error('在线资料格式无效。');
  const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:fromBase64Url(data.iv),additionalData:context},key,fromBase64Url(data.body));
  const state=JSON.parse(decoder.decode(clear));
  if(state?.version!==1||!state.library||Array.isArray(state.library)||typeof state.library!=='object')throw Error('在线节目库无法读取。');
  return state;
}

export function mergeDeviceState(before,local,remote){
  const library=Object.assign(Object.create(null),remote.library);
  for(const [id,item] of Object.entries(local.library)){
    const online=library[id];
    if(!online){library[id]=item;continue;}
    const merged={...mergeRecords('episode:'+id,before.library[id]||{},item,online).value};
    const localAt=item.positionAt||0,remoteAt=online.positionAt||0;
    if(localAt!==remoteAt){
      const newest=localAt>remoteAt?item:online;
      for(const field of ['position','positionAt','resumeCue']){
        if(Object.hasOwn(newest,field))merged[field]=newest[field];
        else delete merged[field];
      }
    }
    const plan=recentSegmentPlan(item,online);
    if(plan)merged.segmentPlan=plan;
    library[id]=merged;
  }
  const activity=state=>Math.max(state.lastAt||0,state.library[state.last]?.positionAt||0);
  const preferred=local.last&&(!remote.last||activity(local)>activity(remote))?local:remote;
  const focus=readSyncedFocus(local.focus);
  const remoteFocus=readSyncedFocus(remote.focus);
  const latest=focus&&(!remoteFocus||focus.at>remoteFocus.at)?focus:remoteFocus;
  return {version:1,library,last:preferred.last||'',lastAt:preferred.lastAt||0,...(latest?{focus:latest}:{})};
}

export function readSyncedFocus(value){
  return value&&typeof value.enabled==='boolean'&&Number.isFinite(value.at)&&value.at>0?
    {enabled:value.enabled,at:value.at}:undefined;
}

const sharedFields=['id','title','show','guid','audio','cover','duration','position','positionAt','resumeCue','pdfName'];
const sharedLineFields=['id','text','zh','speaker','start','end','confidence','zhSource','paragraph'];
const selectFields=(object,fields)=>Object.fromEntries(fields
  .filter(field=>Object.hasOwn(object,field)).map(field=>[field,object[field]]));
export function syncableEpisode(item){
  const plan=item.segmentPlan?.editedAt>0?item.segmentPlan:undefined;
  return {...selectFields(item,sharedFields),...(plan?{segmentPlan:plan}:{}),lines:(item.lines||[]).map(line=>selectFields(line,sharedLineFields))};
}
function recentSegmentPlan(first,second){
  const a=first.segmentPlan,b=second.segmentPlan;
  return a&&(!b||(a.editedAt||0)>(b.editedAt||0))?a:b;
}
export function applySyncedEpisode(previous,next){
  if(!previous)return next;
  const observed=new Map();
  const byId=new Map();
  const lineKey=line=>JSON.stringify([line.text,line.speaker||'']);
  for(const line of previous.lines||[]){
    const key=lineKey(line);
    if(!observed.has(key))observed.set(key,[]);
    observed.get(key).push(line);
    if(line.id)byId.set(line.id,line);
  }
  const used=new Set();
  const lines=next.lines.map(line=>{
    const matches=observed.get(lineKey(line));
    while(matches?.length&&used.has(matches[0]))matches.shift();
    const prior=(line.id&&byId.get(line.id))||matches?.shift();
    if(prior)used.add(prior);
    return {...prior,...line};
  });
  const result={...previous,...next,lines};
  const plan=recentSegmentPlan(previous,next);
  if(plan)result.segmentPlan=plan;
  if(!next.resumeCue&&next.positionAt!==previous.positionAt)delete result.resumeCue;
  return result;
}

export async function connectDevices({endpoint,code,getState,apply,report,canApply}){
  const {key,access}=await deviceKeys(code);
  const headers={Authorization:'Bearer '+access};
  let baseline=empty(),remote=empty(),tag='"r0"',loaded=false,running,timer,closed=false,flushQueued=false;
  let lastPush=0;
  const signal=()=>{
    if(typeof AbortSignal.timeout==='function')return AbortSignal.timeout(9500);
    const timeout=new AbortController();
    setTimeout(()=>timeout.abort(),9500);
    return timeout.signal;
  };
  const responseTag=response=>(response.headers.get('ETag')||'').replace(/^W\//,'');
  async function pull(){
    const requestURL=new URL(endpoint);
    if(loaded)requestURL.searchParams.set('after',tag.slice(2,-1));
    const response=await fetch(requestURL,{cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',
      headers,signal:signal()});
    if(response.status===403)throw Error('续听链接无法连接这个同步空间。');
    if(response.status===204){
      if(loaded&&responseTag(response)===tag)return;
      remote=empty();tag='"r0"';loaded=true;return;
    }
    if(!response.ok)throw Error('暂时连不上续听服务。');
    remote=await openWorkspace(await response.text(),key);
    tag=responseTag(response);
    if(!/^"r\d+"$/.test(tag||''))throw Error('同步版本无效。');
    loaded=true;
  }
  async function push(state){
    const body=await sealWorkspace(state,key);
    const response=await fetch(endpoint,{method:'PUT',body,headers:{...headers,'If-Match':tag,'Content-Type':'application/json'},
      cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',keepalive:body.length<=58000,signal:signal()});
    if(response.status===409){loaded=false;return false;}
    if(!response.ok)throw Error('续听进度已保存在本机，稍后重试同步。');
    remote=state;
    tag=responseTag(response);
    lastPush=Date.now();
    return true;
  }
  async function cycle(){
    try{
      for(let attempt=0;attempt<3&&!closed;attempt++){
        await pull();
        const local=await getState();
        const next=mergeDeviceState(baseline,local,remote);
        if(closed)return false;
        if(!sameValue(next,remote)&&!await push(next))continue;
        if(!sameValue(next,local)){
          if(canApply()&&await apply(structuredClone(next),local)===true)baseline=next;
          else{
            report('本机进度已保存 · 暂停后更新续听');
            return true;
          }
        }else{
          baseline=next;
        }
        report('续听已同步');
        return true;
      }
      return false;
    }catch(error){
      if(!closed)report(error.name==='TypeError'||error.name==='TimeoutError'||error.name==='AbortError'?
        '暂时连不上续听服务 · 已存本机':error.message||'改动已保存在本机');
      return false;
    }
  }
  function refresh(){
    if(closed)return Promise.resolve(false);
    if(!navigator.onLine){report('离线 · 已存本机');return Promise.resolve(false);}
    return running??=(cycle().finally(()=>{
      running=null;
      if(flushQueued&&!closed){flushQueued=false;void refresh();}
    }));
  }
  function flush(){
    if(timer){clearTimeout(timer);timer=null;}
    if(running){flushQueued=true;return running;}
    return refresh();
  }
  function schedule(){
    if(closed||timer)return;
    timer=setTimeout(()=>{timer=null;void refresh();},Math.max(1200,9500-(Date.now()-lastPush)));
  }
  const interval=setInterval(()=>{if(!document.hidden)void refresh();},22000);
  return {refresh,flush,schedule,stop(){closed=true;clearInterval(interval);clearTimeout(timer);}};
}
