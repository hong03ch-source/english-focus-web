import {mergeRecords,sameValue} from './merge-sync.js';

// All media and learning data are local to the browser origin.
let database;
function openDatabase() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('english-focus-study', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('items');
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
    request.onerror = () => {database = undefined; reject(request.error);};
  });
  return database;
}
async function operation(mode, fn) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('items', mode);
    const request = fn(tx.objectStore('items'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error || request.error);
  });
}
export const get = key => operation('readonly', s => s.get(key));
export async function readStartup(includePairing){
  const db=await openDatabase();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('items','readonly');
    const store=tx.objectStore('items');
    const library=store.get('library'),prefs=store.get('prefs');
    const pairing=includePairing?store.get('device-resume-code'):null;
    tx.oncomplete=()=>resolve([library.result,prefs.result,pairing?.result]);
    tx.onabort=tx.onerror=()=>reject(tx.error||Error('Unable to open the study library.'));
  });
}
export const put = (key, value) => operation('readwrite', s => s.put(value, key));
export const remove = key => operation('readwrite', s => s.delete(key));
export const putAll = entries => operation('readwrite', store => {
  let request;
  for (const [key,value] of entries) request=store.put(value,key);
  return request;
});

// Read and write in the same transaction so another tab's imports never disappear
// when this tab saves a playback position or a view preference.
export async function saveWorkspace(before,after,{media,removeId,restoreIds=[],restoreAudio=[]}={}){
  const db=await openDatabase();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('items','readwrite');
    const store=tx.objectStore('items');
    const libraryRequest=store.get('library');
    const prefsRequest=store.get('prefs');
    prefsRequest.onsuccess=()=>{
      const library=Object.assign(Object.create(null),libraryRequest.result);
      const prefs={...prefsRequest.result};
      const removed=Object.assign(Object.create(null),prefs.removedEpisodes);
      if(removeId){
        removed[removeId]=true;
        delete library[removeId];
        store.delete('audio:'+removeId);
      }
      for(const id of restoreIds)delete removed[id];
      for(const [id,item] of Object.entries(after.library)){
        if(removed[id])continue;
        const prior=before.library[id];
        const current=library[id];
        if(sameValue(prior,item)&&(current||!restoreIds.includes(id)))continue;
        library[id]=current?mergeRecords('episode:'+id,prior||{},item,current).value:item;
      }
      for(const [key,value] of Object.entries(after.prefs)){
        if(key!=='removedEpisodes'&&!sameValue(before.prefs[key],value))prefs[key]=value;
      }
      if(removed[prefs.last])delete prefs.last;
      if(removeId||restoreIds.length)prefs.removedEpisodes=removed;
      if(media&&!removed[media.id])store.put(media.blob,'audio:'+media.id);
      for(const [id,blob] of restoreAudio){
        const key='audio:'+id;
        const existing=store.getKey(key);
        existing.onsuccess=()=>{if(existing.result===undefined)store.put(blob,key);};
      }
      store.put(library,'library');
      store.put(prefs,'prefs');
    };
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(tx.error||Error('Unable to save the study library.'));
  });
}

const timed = line => line && Number.isFinite(line.start) && Number.isFinite(line.end) && line.start >= 0 && line.end > line.start;
const bound = (n, low, high) => Math.min(high, Math.max(low, n));
export class Player {
  constructor(audio, callbacks = {}) {
    this.audio = audio;
    this.callbacks = callbacks;
    this.lines = [];
    this.index = -1;
    this.repeat = 1;
    this.range = null;
    this.rangeEnded = false;
    this.playAttempt = 0;
    this.options = {mode:'episode', repeats:3, rate:1, pauseSeconds:0, pauseRatio:0, pauseAtEnd:false,restartOnEnd:true,a:null,b:null,skip:[]};
    this.abort = new AbortController();
    for (const event of ['play','pause','timeupdate','ended','error','loadedmetadata','seeked','waiting','playing']) {
      audio.addEventListener(event, () => this.event(event), {signal:this.abort.signal});
    }
    if (globalThis.navigator?.mediaSession) {
      const actions = {play:()=>this.play(),pause:()=>this.pause(),previoustrack:()=>this.step(-1),nexttrack:()=>this.step(1),seekto:e=>this.seek(e.seekTime),seekforward:e=>this.seek(audio.currentTime+(e.seekOffset||10)),seekbackward:e=>this.seek(audio.currentTime-(e.seekOffset||10))};
      for (const [name,handler] of Object.entries(actions)) {
        try {navigator.mediaSession.setActionHandler(name, callbacks.mediaActions?.[name] ?? handler);} catch {}
      }
    }
  }
  load(src, lines = [], {position=0,rate=1,preload='metadata'}={}) {
    this.pause();
    this.clearRange(false);
    this.held = null;
    this.index = -1;
    this.repeat = 1;
    this.lines = lines;
    this.pending = Math.max(0,position || 0);
    this.lastPosition = this.pending;
    this.options.a = this.options.b = null;
    this.options.skip = [];
    this.audio.preload = preload;
    this.deferredSource = preload==='none'?src:null;
    if(this.deferredSource)this.audio.removeAttribute('src');
    else this.audio.src = src;
    this.audio.load();
    this.configure({rate});
  }
  configure(options = {}) {
    if ('mode' in options || 'repeats' in options) this.cancelWait();
    Object.assign(this.options, options);
    if (this.options.mode !== 'episode' || !this.options.pauseAtEnd) this.held = null;
    this.audio.preservesPitch = true;
    if ('webkitPreservesPitch' in this.audio) this.audio.webkitPreservesPitch = true;
    const rate=bound(Number(this.options.rate)||1,0.5,2);
    if(this.audio.playbackRate!==rate)this.audio.playbackRate=rate;
    if ('mode' in options || 'repeats' in options) this.repeat = 1;
    this.emit();
  }
  state() {
    const audio = this.audio;
    return {index:this.index,position:audio.currentTime||0,duration:Number.isFinite(audio.duration)?audio.duration:0,
      playing:!audio.paused && !audio.ended,rate:audio.playbackRate,repeat:this.repeat,waiting:!!this.waitTimer,held:!!this.held,
      range:this.range,rangeEnded:this.rangeEnded};
  }
  emit() { this.callbacks.onState?.(this.state()); }
  stats(values) { this.callbacks.onStats?.({seconds:0, completed:0,repeats:0,practiced:null,...values}); }
  cancelWait() { clearTimeout(this.waitTimer); this.waitTimer = null; }
  async play() {
    this.cancelWait();
    const attempt=++this.playAttempt;
    if(this.deferredSource){
      this.audio.src=this.deferredSource;
      this.deferredSource=null;
    }else if(this.audio.error&&this.audio.getAttribute('src')){
      this.pending??=this.audio.currentTime||this.lastPosition||0;
      this.audio.load();
    }
    const position=this.pending??this.audio.currentTime;
    if(this.range&&(this.rangeEnded||position<this.range.start||position>=this.rangeEnd()))this.seek(this.range.start);
    if (this.held) this.seek(this.held.resumeAt);
    try { await this.audio.play(); }
    catch(error) { if(attempt===this.playAttempt&&error.name !== 'AbortError') this.callbacks.onError?.('无法播放音频。请检查网络、音频授权或重新选择本地文件。'); }
  }
  pause() { this.playAttempt++; this.cancelWait(); this.audio.pause(); this.emit(); }
  select(index) {
    if (index === this.index) return;
    this.index = index;
    this.callbacks.onSentence?.(index);
  }
  get lines(){return this.transcript;}
  set lines(lines){
    this.transcript=lines;
    let latestEnd=0;
    this.timeline=lines.map((line,index)=>({line,index})).filter(({line})=>timed(line))
      .sort((a,b)=>a.line.start-b.line.start||b.index-a.index)
      .map(entry=>({...entry,endThrough:latestEnd=Math.max(latestEnd,entry.line.end)}));
  }
  find(time) {
    let low=0,high=this.timeline.length;
    while(low<high){
      const mid=(low+high)>>>1;
      if(this.timeline[mid].line.start<=time)low=mid+1;
      else high=mid;
    }
    for(let i=low-1;i>=0&&this.timeline[i].endThrough>time;i--){
      if(this.timeline[i].line.end>time)return this.timeline[i].index;
    }
    return -1;
  }
  seek(time) {
    if (!Number.isFinite(time)) return;
    this.cancelWait();
    this.held = null;
    const duration=this.audio.readyState&&Number.isFinite(this.audio.duration)?this.audio.duration:Infinity;
    const target = bound(time,0,duration);
    if(this.range&&(target<this.range.start||target>=this.rangeEnd()))this.clearRange(false);
    this.rangeEnded=false;
    if (!this.audio.readyState) this.pending = target;
    else{
      this.pending=null;
      this.audio.currentTime = target;
    }
    this.lastPosition = target;
    this.select(this.find(target));
    this.emit();
  }
  rangeEnd(range=this.range) {
    const duration=this.audio.readyState&&Number.isFinite(this.audio.duration)?this.audio.duration:Infinity;
    return Math.min(range?.end??Infinity,duration);
  }
  setRange(range,{loop=false,notify=true}={}) {
    if(!range||!Number.isFinite(range.start)||range.start<0||
      (range.end!==null&&!Number.isFinite(range.end))||this.rangeEnd(range)<=range.start)return false;
    this.cancelWait();
    this.held=null;
    if(!this.range||this.range.start!==range.start||this.range.end!==range.end){
      this.rangeEnded=false;
      this.repeat=1;
    }
    this.range={start:range.start,end:range.end,loop:Boolean(loop)};
    if(notify)this.emit();
    return true;
  }
  playRange(range,{loop=false,play=true,position=range?.start}={}) {
    if(!this.setRange(range,{loop,notify:false}))return false;
    this.seek(Number.isFinite(position)&&position>=range.start&&position<this.rangeEnd()?position:range.start);
    if(play)void this.play();
    return true;
  }
  clearRange(notify=true) {
    if(!this.range)return;
    this.range=null;
    this.rangeEnded=false;
    if(notify)this.emit();
  }
  sentence(index, play = true) {
    const line = this.lines[index];
    if (!line) return false;
    this.repeat = 1;
    if (!timed(line)) { this.pause(); this.select(index); this.emit(); return false; }
    this.seek(line.start);
    this.select(index);
    if (play) this.play();
    return true;
  }
  step(delta) {return this.sentence(bound(this.index+delta,0,this.lines.length-1));}
  event(event) {
    const audio = this.audio;
    if (event === 'loadedmetadata') {
      if(this.range&&this.rangeEnd()<=this.range.start){
        this.clearRange(false);
        this.pending=null;
        this.pause();
      }
      if(this.pending != null) {const time = this.pending; this.pending = null; this.seek(time);}
      audio.playbackRate = this.options.rate;
    }
    if (event === 'error') {
      this.cancelWait();
      clearInterval(this.timer);
      this.callbacks.onError?.('音频加载失败。可以导入同一期节目的本地音频。');
    }
    if (event === 'playing') {
      this.lastWall = performance.now(); this.lastPosition = audio.currentTime;
      clearInterval(this.timer);
      this.timer = setInterval(()=>this.tick(),25);
    }
    if (event === 'pause' || event === 'waiting' || event === 'ended') { clearInterval(this.timer); this.timer = null; }
    if (event === 'timeupdate' || event === 'ended') this.tick(event === 'ended');
    this.emit();
  }
  again(time, index, delay) {
    const resume = () => {
      this.seek(time);
      if(index >= 0) this.select(index);
      this.play();
    };
    if(delay > 0) {
      this.audio.pause();
      this.seek(time);
      if(index>=0)this.select(index);
      this.waitTimer = setTimeout(resume,delay*1000);
      this.emit();
    } else resume();
  }
  tick(ended=false) {
    const audio = this.audio;
    if(this.waitTimer || this.held || this.rangeEnded || audio.seeking || (!ended && audio.paused)) return;
    const t = audio.currentTime, now = performance.now(), opts = this.options;
    const wall = (now-this.lastWall)/1000, media = (t-this.lastPosition)/audio.playbackRate;
    if (media > 0 && wall >= 0 && media < wall+0.5) this.stats({seconds:Math.min(media,wall)});
    this.lastWall = now; this.lastPosition = t;
    if(this.range){
      const end=this.rangeEnd();
      if(ended||t>=end){
        if(this.range.loop){
          this.repeat++;
          this.stats({repeats:1});
          this.again(this.range.start,-1,opts.pauseSeconds);
        }else{
          this.rangeEnded=true;
          if(Number.isFinite(end)&&Math.abs(t-end)>.001)audio.currentTime=end;
          this.pause();
        }
      }else this.select(this.find(t));
      return;
    }
    if (opts.mode === 'ab' && Number.isFinite(opts.a) && Number.isFinite(opts.b) && opts.b > opts.a && (t >= opts.b || t < opts.a)) {
      this.repeat++; this.stats({repeats:1}); this.again(opts.a,-1,0); return;
    }
    for(const [start,end] of opts.skip || []) {
      if (t >= start && t < end) {this.seek(end); return;}
    }
    const line = this.lines[this.index];
    if (opts.mode==='episode' && opts.pauseAtEnd && timed(line) && t >= line.end) {
      this.stats({practiced:this.index,...(ended?{completed:1}:{})});
      this.held={resumeAt:ended?0:line.end};
      audio.pause();
      if (!ended && Math.abs(t-line.end)>.03) audio.currentTime=line.end;
      this.emit();
      return;
    }
    if ((opts.mode==='sentence'||opts.mode==='sequence') && timed(line) && t>=line.end) {
      let next = this.index;
      if (opts.mode==='sequence' && this.repeat>=opts.repeats) {
        next = this.lines.findIndex((s,i)=>i>this.index && timed(s));
        if (next<0) next=this.lines.findIndex(timed);
        this.repeat=1;
      } else { this.repeat++; this.stats({repeats:1}); }
      this.stats({practiced:this.index});
      const delay = opts.pauseRatio>0?(line.end-line.start)*opts.pauseRatio:opts.pauseSeconds;
      this.again(this.lines[next].start,next,delay);
      return;
    }
    if(ended) {
      this.stats({completed:1});
      if(opts.restartOnEnd)this.again(0,-1,0);
      return;
    }
    if(opts.mode!=='sentence'||!timed(line)||t<line.start)this.select(this.find(t));
  }
  destroy() { this.pause(); clearInterval(this.timer); this.abort.abort(); }
}

export class Recorder {
  async start() {
    if (this.recording || this.starting) throw new Error('正在录音');
    if(!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) throw new Error('请使用 HTTPS 或 localhost，并在浏览器中启用麦克风。');
    this.starting = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio:true});
      const recorder = new MediaRecorder(stream), chunks = [];
      this.recording = recorder;
      this.result = new Promise((resolve,reject) => {
        recorder.ondataavailable = e => {if(e.data.size) chunks.push(e.data);};
        recorder.onstop = () => {
          stream.getTracks().forEach(track=>track.stop()); this.recording=null;
          resolve(new Blob(chunks,{type:recorder.mimeType||chunks[0]?.type}));
        };
        recorder.onerror = e => {stream.getTracks().forEach(track=>track.stop());this.recording=null;reject(e.error);};
      });
      this.result.catch(()=>{});
      recorder.start(1000);
    } catch(error) {stream?.getTracks().forEach(track=>track.stop());this.recording=null;throw error;}
    finally {this.starting = false;}
  }
  async stop() {
    if (!this.result) throw new Error('还没有录音');
    if(this.recording?.state==='recording') this.recording.stop();
    return this.result;
  }
}

const words = text => String(text||'').trim().split(/\s+/).filter(Boolean);
const norm = word => word.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu,'');
const stamp = value => value.replace(',','.').split(':').reduce((sum,v)=>sum*60+Number(v),0);
export function parseTranscript(input,{preserveOrder=false}={}) {
  const source = String(input).replace(/^\uFEFF/,'').replace(/\r/g,'').trim();
  const cues = [];
  if(source.includes('-->') || /^WEBVTT/.test(source)) {
    const timing = /^(\d{1,3}:[0-5]\d(?::[0-5]\d)?[.,]\d{1,3})\s+-->\s+(\d{1,3}:[0-5]\d(?::[0-5]\d)?[.,]\d{1,3})(?=\s|$)/;
    for(const block of source.split(/\n[ \t]*\n/)) {
      if(/^NOTE(?:\s|$)/.test(block.trim()))continue;
      const rows = block.trim().split('\n'), i = rows.findIndex(row=>timing.test(row));
      if(preserveOrder&&block.includes('-->')&&(i<0||rows.some((row,k)=>k!==i&&row.includes('-->'))))
        throw Error('第 '+(cues.length+1)+' 条字幕的时间或分隔有误，请修正后重试。');
      if(i<0) continue;
      const [,from,to] = rows[i].match(timing);
      const payload = rows.slice(i+1).join(' ');
      const speaker=payload.match(/^<v(?:\.[^\s>]+)?\s+([^>]+)>/)?.[1]?.trim();
      const text = payload.replace(/<[^>]*>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').trim();
      const cue = {start:stamp(from),end:stamp(to),text,...(speaker?{speaker}:{})};
      if(text && timed(cue)) cues.push(cue);
      else if(preserveOrder)throw Error('第 '+(cues.length+1)+' 条字幕缺少正文或起止时间有误。');
    }
    if(!cues.length) throw new Error('字幕中没有可读取的有效时间区间');
    return preserveOrder?cues:cues.sort((a,b)=>a.start-b.start);
  }
  const splitter = globalThis.Intl?.Segmenter && new Intl.Segmenter('en',{granularity:'sentence'});
  return source.split(/\n+/).flatMap(row => splitter?Array.from(splitter.segment(row),s=>s.segment):row.split(/(?<=[.!?])\s+/))
    .map(text=>text.trim()).filter(Boolean).map(text=>({text,start:null,end:null}));
}

export function diffDictation(expected,actual) {
  const a = words(expected), b = words(actual);
  if(a.length*b.length>4000000) throw new Error('请逐句检查默写');
  const table = Array.from({length:a.length+1},()=>new Uint32Array(b.length+1));
  for(let i=0;i<=a.length;i++) table[i][0]=i;
  for(let j=0;j<=b.length;j++) table[0][j]=j;
  for(let i=1;i<=a.length;i++) for(let j=1;j<=b.length;j++)
    table[i][j]=Math.min(table[i-1][j]+1,table[i][j-1]+1,table[i-1][j-1]+Number(norm(a[i-1])!==norm(b[j-1])));
  let i=a.length,j=b.length;
  const result=[];
  while(i||j) {
    const e=a[i-1], v=b[j-1], same=i&&j&&norm(e)===norm(v);
    if(i&&j&&table[i][j]===table[i-1][j-1]+Number(!same)) {
      result.push({type:e===v?'correct':same?'minor':'wrong',expected:e,actual:v});i--;j--;
    } else if(i&&table[i][j]===table[i-1][j]+1) {result.push({type:'missing',expected:e,actual:''});i--;}
    else {result.push({type:'extra',expected:'',actual:v});j--;}
  }
  return result.reverse();
}

// Match official wording to observed word boundaries; never interpolate timestamps.
export function alignTranscript(lines,segments) {
  const observations=segments.flatMap(segment=>segment.words?.length?segment.words:
    [{word:segment.text,start:segment.start,end:segment.end}]).filter(timed);
  const observedTokens = observations.map(segment=>words(segment.word||segment.text).map(norm).filter(Boolean));
  let cursor=0;
  return lines.map(line=>{
    const target=words(line.text).map(norm).filter(Boolean);
    let best=null;
    // Standalone short replies recur. Only match them near the previous anchor.
    const lookahead = target.length <= 2 ? 6 : 100;
    for(let i=cursor;i<Math.min(observations.length,cursor+lookahead);i++) {
      // Incrementally extend a single edit-distance column as candidate words arrive.
      let column=Array.from({length:target.length+1},(_,k)=>k);
      let length=0;
      for(let j=i;j<observations.length && j<i+target.length+4;j++) {
        if(length+observedTokens[j].length>target.length*1.4+1) break;
        for(const token of observedTokens[j]) {
          length++;
          const next=[length];
          for(let k=1;k<=target.length;k++) {
            next[k]=Math.min(column[k]+1,next[k-1]+1,column[k-1]+Number(token!==target[k-1]));
          }
          column=next;
        }
        if(length<target.length*.7 || !target.length) continue;
        const score=1-column[target.length]/Math.max(length,target.length);
        if(score>=.72 && (!best || score>best.score)) best={i,j,score};
        if(score===1) break;
      }
      if(best?.score===1) break;
    }
    if(!best) return {...line,start:null,end:null,confidence:'unmatched'};
    cursor=best.j+1;
    return {...line,start:observations[best.i].start,end:observations[best.j].end,confidence:best.score>=.9?'high':'low'};
  });
}
