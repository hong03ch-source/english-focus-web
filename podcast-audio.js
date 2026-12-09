const maxAudioBytes=40*1024*1024;
const maxAudioSeconds=30*60;
const sampleRate=16000;

export async function podcastSamples(source,knownDuration,signal){
  if(knownDuration>maxAudioSeconds){
    throw Error('设备内对齐支持最长 30 分钟的节目。长节目可用「校准本句」。');
  }
  const response=await fetch(source,{credentials:'omit',signal,referrerPolicy:'no-referrer'}).catch(error=>{
    if(error.name==='AbortError')throw error;
    throw Error('音频源限制网页读取，无法自动对齐。仍可播放和校准本句。');
  });
  if(!response.ok||!response.body)throw Error('暂时无法读取音频，请稍后再试。');
  const tooLarge='设备内对齐支持 40 MB 以内的音频。长节目可用「校准本句」。';
  if(Number(response.headers.get('Content-Length'))>maxAudioBytes)throw Error(tooLarge);
  const reader=response.body.getReader();
  const chunks=[];
  let bytes=0;
  while(true){
    const {value,done}=await reader.read();
    if(done)break;
    bytes+=value.length;
    if(bytes>maxAudioBytes){await reader.cancel();throw Error(tooLarge)}
    chunks.push(value);
  }
  const buffer=new Uint8Array(bytes);
  let offset=0;
  for(const chunk of chunks){
    buffer.set(chunk,offset);
    offset+=chunk.length;
  }
  chunks.length=0;
  const AudioDecoder=globalThis.OfflineAudioContext||globalThis.webkitOfflineAudioContext;
  if(!AudioDecoder)throw Error('此浏览器暂不支持设备内音频解码。');
  const context=new AudioDecoder(1,1,sampleRate);
  const decoded=await context.decodeAudioData(buffer.buffer).catch(()=>{
    throw Error('此浏览器暂时无法解码这期节目的音频。');
  });
  if(decoded.duration>maxAudioSeconds)throw Error('设备内对齐支持最长 30 分钟的节目。');
  const mono=new Float32Array(decoded.length);
  for(let index=0;index<decoded.numberOfChannels;index++){
    const channel=decoded.getChannelData(index);
    for(let sample=0;sample<mono.length;sample++)mono[sample]+=channel[sample]/decoded.numberOfChannels;
  }
  return mono;
}
