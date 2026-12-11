const own = (o,k) => Object.hasOwn(o||{},k);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function sameValue(a,b){
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>own(b,k)&&sameValue(a[k],b[k]));
}

const positionFields = new Set(['position','saved','positionAt','cursor','resumeCue']);
const timingFields = new Set(['start','end','confidence']);
const keySet = (...objects)=>new Set(objects.flatMap(o=>Object.keys(o||{})));
const project = (o,keys)=>Object.fromEntries([...keys].filter(k=>own(o,k)).map(k=>[k,o[k]]));

export function mergeRecords(key,before,local,remote){
  const conflicts=[];
  function merge(a,b,c,path){
    if(sameValue(b,c))return b;
    if(sameValue(a,b))return c;
    if(sameValue(a,c))return b;
    if(path==='lines'&&[a,b,c].every(Array.isArray)){
      if(a.length===b.length&&a.length===c.length){
        const hasIds=[a,b,c].every(rows=>rows.every(row=>row.id));
        const stable=(left,right)=>left.every((row,i)=>row.text===right[i].text&&row.speaker===right[i].speaker);
        const sameIds=a.every((row,i)=>row.id===b[i].id&&row.id===c[i].id);
        if(hasIds?sameIds:stable(a,b)||stable(a,c))return a.map((line,i)=>merge(line,b[i],c[i],'lines.'+i));
      }
    }
    if(path.startsWith('stats.')&&typeof b==='number'&&typeof c==='number'){
      if(path.endsWith('.updated'))return Math.max(b,c);
      const start=a??0;
      if(b>=start&&c>=start)return start+(b-start)+(c-start);
    }
    if(record(b)&&record(c)&&(record(a)||path.startsWith('stats'))){
      const fields=keySet(a,b,c);
      let result={};
      if(!path&&key.startsWith('episode:')){
        const position=b.positionAt&&b.positionAt>(c.positionAt||0)?b:c;
        Object.assign(result,project(position,positionFields));
        for(const field of positionFields)fields.delete(field);
      }
      if(/^lines\.\d+$/.test(path)){
        const timing=merge(project(a,timingFields),project(b,timingFields),project(c,timingFields),path+'.timing');
        Object.assign(result,timing);
        for(const field of timingFields)fields.delete(field);
      }
      if(path.endsWith('.timing')){
        conflicts.push(path);
        return c;
      }
      for(const field of fields){
        const value=merge(a?.[field],b[field],c[field],path?path+'.'+field:field);
        if(value!==undefined)Object.defineProperty(result,field,{value,writable:true,enumerable:true,configurable:true});
      }
      return result;
    }
    conflicts.push(path||key);
    return c;
  }
  return {value:merge(before,local,remote,''),conflicts};
}

