// Many feed publishers opt in to browser access. Read those without a relay.
const mediaTypes=/^audio\/|^(?:application\/ogg)/i;
const mediaPath=/\.(?:mp3|m4a|aac|ogg|wav|opus)$/i;
const MAX_FEED_BYTES=5*1024*1024;

function urlFor(value,base){
  if(!value)return null;
  try{
    const url=new URL(value,base);
    return url.protocol==='https:'&&!url.username&&!url.password?url:null;
  }catch{return null}
}
function feedField(node,name){
  return [...(node?.children||[])].find(child=>child.localName===name)?.textContent.trim()||'';
}
function feedCover(node,base){
  for(const image of [...node.children].filter(child=>child.localName==='image')){
    const cover=urlFor(image.getAttribute('href')||feedField(image,'url'),base);
    if(cover)return cover.href;
  }
  return urlFor(feedField(node,'logo')||feedField(node,'icon'),base)?.href||'';
}
export function parsePublicFeed(xml,base){
  if(/<!\s*(DOCTYPE|ENTITY)/i.test(xml))throw Error('不支持带外部声明的订阅源。');
  const doc=new DOMParser().parseFromString(xml,'application/xml');
  if(doc.querySelector('parsererror'))throw Error('订阅源格式无效。');
  const root=doc.documentElement,channel=root.querySelector('channel')||root;
  const feedTitle=feedField(channel,'title');
  const channelCover=feedCover(channel,base);
  const episodes=[];
  for(const entry of [...channel.children].filter(el=>['item','entry'].includes(el.localName))){
    const candidates=[...entry.children].filter(el=>el.localName==='enclosure'||el.localName==='link'&&el.getAttribute('rel')==='enclosure');
    const track=candidates.map(el=>{
      const location=el.getAttribute('url')||el.getAttribute('href');
      if(!location)return null;
      const url=urlFor(location,base);
      return url&&(mediaTypes.test(el.getAttribute('type')||'')||mediaPath.test(url.pathname))?url:null;
    }).find(Boolean);
    if(!track)continue;
    const guid=feedField(entry,'guid')||feedField(entry,'id')||track.href;
    const title=feedField(entry,'title')||'播客单集';
    episodes.push({id:'feed:'+base+'#'+guid,guid,title,show:feedTitle,audio:track.href,cover:feedCover(entry,base)||channelCover});
    if(episodes.length>=120)break;
  }
  if(!episodes.length)throw Error('订阅源没有提供可播放的 HTTPS 音频。');
  return episodes;
}
export async function readPublicFeed(url){
  if(!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)||/\.(local|localhost|internal)$/i.test(url.hostname)){
    throw Error('请提供公开的订阅源网址。');
  }
  const response=await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(6500),referrerPolicy:'no-referrer'});
  if(!response.ok||!response.body||Number(response.headers.get('Content-Length'))>MAX_FEED_BYTES)throw Error('无法读取这个订阅源。');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let size=0,body='';
  while(true){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.byteLength;
    if(size>MAX_FEED_BYTES){await reader.cancel();throw Error('订阅源过大。');}
    body+=decoder.decode(value,{stream:true});
  }
  return parsePublicFeed(body+decoder.decode(),response.url||url.href);
}
