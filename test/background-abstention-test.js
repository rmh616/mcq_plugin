'use strict';
const assert=require('node:assert/strict');
const settings={apiKey:'fake',model:'test',baseUrl:'https://example.invalid',useCache:true};
const values={};let listener,calls=0,content,lastRequest;
const storage={async get(key){return key==='mcqSettings'?{mcqSettings:settings}:{[key]:values[key]};},async set(data){Object.assign(values,data);},async remove(){}};
global.chrome={storage:{local:storage,session:storage},runtime:{onMessage:{addListener(fn){listener=fn;}},onInstalled:{addListener(){}}},tabs:{onRemoved:{addListener(){}}}};
global.fetch=async(_url,options)=>{
 calls++;lastRequest=JSON.parse(options.body);
 const reply=typeof content==='function'?content(lastRequest):content;
 return {ok:true,json:async()=>({choices:[{message:{content:reply}}]})};
};
require('../background.js');
const q={hash:'ambiguous',type:'single',stem:'What can be inferred if the median is not centered in the box of a box plot?',options:[
 {letter:'A',text:'The distribution is negatively skewed.'},{letter:'B',text:'The data are uniformly distributed.'},
 {letter:'C',text:'The distribution is symmetric.'},{letter:'D',text:'The distribution is positively skewed.'}
]};
const send=payload=>new Promise(resolve=>listener({type:'MCQ_SOLVE',payload},{},resolve));
let passed=0;const check=(name,ok)=>{assert(ok,name);passed++;console.log('PASS — '+name);};
(async()=>{
 const reason='An off-center median suggests skewness, but its direction depends on which side of the box the median is closer to. The supplied question does not specify that side.';
 content=JSON.stringify({answers:[],confidence:0.98,reason});
 const abstention=await send(q);
 check('空答案是明确拒答而非解析失败',!abstention.ok&&abstention.code==='MODEL_ABSTAINED'&&!abstention.error.includes('解析'));
 check('完整显示模型解释而非截断原始JSON',abstention.reason===reason&&abstention.error.endsWith(reason)&&!abstention.error.includes('{'));
 check('高置信度不把拒答转成选项',abstention.confidence===0.98&&!abstention.letters);
 check('文字单选最多复核一次，持续拒答不缓存',calls===2&&!Object.keys(values).some(key=>key.startsWith('mcq:')));
 await send(q);check('手动重试仍可重新求解',calls===4);
 check('复核提示比较选项与题干的贴合程度，也允许留空',lastRequest.messages[0].content.includes('more direct match to the stem')&&lastRequest.messages[0].content.includes('no option is better supported'));
 check('发送四个完整选项且不虚构图表',typeof lastRequest.messages[1].content==='string'&&q.options.every(option=>lastRequest.messages[1].content.includes(option.text)));
 content='```json\n{"answers":[],"reason":"Not enough information."}\n```';
 check('围栏JSON同样识别拒答',(await send({...q,hash:'fenced'})).code==='MODEL_ABSTAINED');
 content='{"answers":[]}';
 check('无解释拒答提供手动处理提示',(await send({...q,hash:'no-reason'})).error.includes('手动处理'));
 content='{"answers":[],"reason":"No supported option."}';
 for(const excluded of [{type:'multi'},{kind:'matching'},{stem:''},{images:[{dataUrl:'data:image/png;base64,AQID'}]}]){
  const before=calls,result=await send({...q,...excluded,hash:'excluded-'+calls});
  check('多选、配对、缺题干及图文题的明确拒答只请求一次',result.code==='MODEL_ABSTAINED'&&calls===before+1);
 }
 for(const invalid of ['{}','{"answers":["Z"]}','{"reason":"B is discussed but no answer provided."}','I cannot determine an answer.']){
  content=invalid;const before=calls,result=await send({...q,hash:'invalid-'+calls});
  check('格式错误不触发复核',!result.ok&&result.code!=='MODEL_ABSTAINED'&&result.error.includes('解析')&&calls===before+1);
 }
 for(const invalidReview of ['{"answers":["A","B"],"reason":"Tie."}','{"answers":["A","Z"],"reason":"Tie."}','{"answers":["Z"],"reason":"Unsupported."}','A might be plausible','{"answers":["A"],"reason":" "}']){
  content=request=>request.messages[0].content.includes('Reassess')?invalidReview:'{"answers":[],"reason":"No unique answer."}';
  const before=calls,result=await send({...q,hash:'invalid-review-'+calls});
  check('复核只接受JSON中一个有效选项字母和理由',result.code==='MODEL_ABSTAINED'&&result.reason==='No unique answer.'&&calls===before+2);
 }
 content='{"answers":["D"],"confidence":0.9,"reason":"Valid independent test answer."}';
 values['mcq:test:valid']={letters:['A']};
 const beforeValid=calls,valid=await send({...q,hash:'valid'});
 check('正常答案只请求一次并使用更新后的提示词和独立缓存',valid.ok&&valid.letters.join('')==='D'&&!('abstained' in valid)&&calls===beforeValid+1&&lastRequest.messages[0].content.includes('best-supported option'));
 const before=calls,cached=await send({...q,hash:'valid'});
 check('成功答案仍可缓存',cached.cached&&calls===before);
 console.log(`background-abstention-test: ${passed} PASS`);
})().catch(error=>{console.error(error);process.exitCode=1;});
