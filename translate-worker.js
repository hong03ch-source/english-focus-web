import {TRANSLATION_ASSETS} from './runtime.js';

const assets = new URL(TRANSLATION_ASSETS, import.meta.url);
const modelName = 'Xenova/opus-mt-en-zh';
async function prepareModel(task, model, revision, fetchProgress) {
  const {env, pipeline} = await import(new URL('transformers.min.js', assets).href);
  env.allowLocalModels = false;
  env.remoteHost = assets.href;
  env.remotePathTemplate = 'models/{model}/';
  env.backends.onnx.wasm.numThreads = 1;
  env.backends.onnx.wasm.wasmPaths = assets.href;
  return pipeline(task, model, {
    device: 'wasm',
    dtype: 'q8',
    revision,
    progress_callback: fetchProgress,
  });
}

let translator;
let whisper;
function downloadProgress(){
  const downloads = new Map();
  let previous = -1;
  return info => {
    if(info.status!=='progress'||info.total<1000000)return;
    downloads.set(info.file,info.loaded);
    const received=[...downloads.values()].reduce((total,bytes)=>total+bytes,0);
    const megabytes=Math.floor(received/1000000);
    if(megabytes===previous)return;
    previous=megabytes;
    postMessage({type:'download',megabytes});
  };
}
function cleanChinese(value) {
  return value.trim()
    .replace(/([\p{Script=Han}])\s*,\s*(?=[\p{Script=Han}])/gu,'$1，')
    .replace(/([。！？])\1+/g,'$1');
}

self.onmessage = async ({data}) => {
  try {
    if(data.samples){
      whisper ??= prepareModel('automatic-speech-recognition','Xenova/whisper-tiny.en','79fb389fc764e7c395bd330e9531d9d32ada7049',downloadProgress());
      const transcribe=await whisper;
      postMessage({type:'transcribing'});
      const result=await transcribe(data.samples,{
        chunk_length_s:25,
        stride_length_s:4,
        return_timestamps:'word'
      });
      const words=result.chunks.map(chunk=>({
        word:chunk.text.trim(),start:chunk.timestamp[0],end:chunk.timestamp[1]
      })).filter(word=>word.word&&Number.isFinite(word.start)&&Number.isFinite(word.end)&&word.end>word.start);
      postMessage({type:'aligned',words});
    }else{
      translator ??= prepareModel('translation',modelName,'046f55aec303cdee3e0318604406d4df20f1e8ea',downloadProgress());
      const translate=await translator;
      const result=await translate(data,{num_beams:1,max_new_tokens:160});
      postMessage({type:'result',lines:result.map(item=>cleanChinese(item.translation_text))});
    }
  } catch (error) {
    postMessage({type: 'error', message: error?.message || 'Translation did not complete.'});
  }
};
