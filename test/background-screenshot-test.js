'use strict';
const assert = require('node:assert/strict');
const settings = {apiKey:'fake', baseUrl:'https://example.invalid/v1', model:'vision-test', useCache:true, extraPrompt:''};
const values = {};
let listener, captures=0, calls=0, active=true, frame=0, changed=false, denied=false, last;
let tabUrl, senderUrl, missingDocument=false, navigateDuringCapture=false;
let reply = {questions:[{question:'1. What is 2 + 2?', answer:'B. 4', reason:'2 + 2 = 4'}]};
const url = 'https://quiz.example/practice';
tabUrl=senderUrl=url;
const dataUrl = 'data:image/png;base64,AQID';
const view = {href:url, width:1000, height:800, visibleWidth:1000, visibleHeight:800, offsetX:0, offsetY:0, x:0, y:0, visible:true, scale:1};
const storage = {async get(key){return key === 'mcqSettings' ? {mcqSettings:settings} : {[key]:values[key]};}, async set(data){Object.assign(values,data);}, async remove(){}};
global.chrome = {
 storage:{local:storage, session:storage},
 runtime:{onMessage:{addListener(fn){listener=fn;}}, onInstalled:{addListener(){}}},
 scripting:{async executeScript(config){if(config.target.documentIds)assert.equal(config.target.documentIds[0], 'current-doc');if(missingDocument)throw Error('No document with id current-doc');return [{result:{...view, x:changed?10:0}}];}},
 tabs:{onRemoved:{addListener(){}}, async get(){return {active, url:tabUrl, windowId:9};}, async captureVisibleTab(windowId, options){assert.equal(windowId,9);assert.equal(options.format,'png');captures++;if(denied)throw Error('denied');if(frame===99)changed=true;if(navigateDuringCapture)tabUrl=view.href=url+'#next';return dataUrl;}}
};
global.fetch = async (endpoint, options) => {
 calls++;last=JSON.parse(options.body);
 return {ok:true,json:async()=>({choices:[{message:{content:typeof reply==='string'?reply:JSON.stringify(reply)}}]})};
};
require('../background.js');
const send = (type,payload,documentId='current-doc') => new Promise(resolve=>listener({type,payload},{tab:{id:3,windowId:9},frameId:frame===99?0:frame,documentId,url:senderUrl},resolve));
let passed=0;
function check(name, condition){assert(condition,name);passed++;console.log('PASS — '+name);}
(async()=>{
 const capture = await send('MAS_CAPTURE_VIEWPORT');
 check('截取发送者窗口的可见PNG',capture.ok&&capture.dataUrl===dataUrl&&captures===1);
 check('生成稳定画面摘要',capture.digest.length===64&&(await send('MAS_CAPTURE_VIEWPORT')).digest===capture.digest);
 for(const current of [url+'#/',url+'?page=2#/question', 'https://quiz.example/next-question']){
  tabUrl=view.href=current;
  check('同一documentId的实时SPA地址允许截图：'+current,(await send('MAS_CAPTURE_VIEWPORT')).ok);
 }
 let captureBefore=captures;
 check('无documentId时不放行消息与标签页地址差异',!(await send('MAS_CAPTURE_VIEWPORT',undefined,null)).ok&&captures===captureBefore);
 missingDocument=true;
 check('发送者文档已被导航替换时不截图',!(await send('MAS_CAPTURE_VIEWPORT')).ok&&captures===captureBefore);missingDocument=false;
 tabUrl=url+'#different';
 check('实际文档地址与标签页不一致时不截图',!(await send('MAS_CAPTURE_VIEWPORT')).ok&&captures===captureBefore);
 tabUrl=view.href=url;
 navigateDuringCapture=true;
 check('截图期间同文档路由变化也拒绝结果',!(await send('MAS_CAPTURE_VIEWPORT')).ok);navigateDuringCapture=false;
 tabUrl=view.href=url;
 active=false;const before=captures;
 check('切换标签页后拒绝截图',!(await send('MAS_CAPTURE_VIEWPORT')).ok&&captures===before);active=true;
 frame=2;check('iframe不能重复截屏',!(await send('MAS_CAPTURE_VIEWPORT')).ok);frame=0;
 frame=99;check('截图途中视口变化时拒绝结果',!(await send('MAS_CAPTURE_VIEWPORT')).ok);frame=0;changed=false;
 denied=true;check('权限失败返回可操作提示',(await send('MAS_CAPTURE_VIEWPORT')).error.includes('插件图标'));denied=false;
 view.visible=false;check('隐藏的页面不截图',!(await send('MAS_CAPTURE_VIEWPORT')).ok);view.visible=true;
 for(const scale of [1.0000001192092896,0.9999998807907104,1.5]){
  view.scale=scale;check('有效缩放不拦截整页截图：'+scale,(await send('MAS_CAPTURE_VIEWPORT')).ok);
 }
 for(const scale of [0,NaN]){view.scale=scale;const before=captures;check('无效缩放不截屏',!(await send('MAS_CAPTURE_VIEWPORT')).ok&&captures===before);}
 view.scale=1;
 const first = await send('MAS_SOLVE_SCREENSHOT',{dataUrl});
 check('截图返回题目和完整答案',first.ok&&first.questions[0].answer==='B. 4');
 check('使用图文协议和high细节',last.messages[1].content[1].image_url.url===dataUrl&&last.messages[1].content[1].image_url.detail==='high');
 check('截图不带原有DOM选项协议',last.messages[0].content.includes('questions')&&!last.messages[0].content.includes('"answers":'));
 const count=calls;check('同截图复用答案缓存',(await send('MAS_SOLVE_SCREENSHOT',{dataUrl})).cached&&calls===count);
 settings.extraPrompt='New subject';check('附加提示变化不复用旧答案',!(await send('MAS_SOLVE_SCREENSHOT',{dataUrl})).cached&&calls===count+1);
 settings.model='another';await send('MAS_SOLVE_SCREENSHOT',{dataUrl});check('模型变化隔离缓存',calls===count+2);
 settings.baseUrl='https://other.invalid';await send('MAS_SOLVE_SCREENSHOT',{dataUrl});check('接口变化隔离缓存',calls===count+3);
 const beforeSteps=calls,briefBudget=last.max_tokens;
 check('默认简短协议不要求步骤',last.messages[0].content.includes('brief explanation')&&!last.messages[0].content.includes('"steps"'));
 settings.screenshotSteps=true;
 const steps=['列出算式 2 + 2', '详细说明'.repeat(100)+'\n结果为 4'];
 reply={questions:[{question:'1. What is 2 + 2?',answer:'B. 4',steps},{question:'2. Solve 2(x + 3) = x + 10',answer:'x = 4',steps:['2x + 6 = x + 10','2x − x = 10 − 6','x = 4','Check: 2(4 + 3) = 4 + 10 = 14']}]};
 const detailed=await send('MAS_SOLVE_SCREENSHOT',{dataUrl});
 check('步骤模式隔离简短缓存并请求分步解答',detailed.ok&&!detailed.cached&&calls===beforeSteps+1&&last.messages[0].content.includes('"steps"')&&!last.messages[0].content.includes('brief explanation')&&last.max_tokens>briefBudget);
 const prompt=last.messages[0].content;
 check('要求最简完整解法，步数按需决定',prompt.includes('shortest complete solution')&&prompt.includes('as many steps as needed')&&!prompt.includes('1-3'));
 check('保留公式、代入和关键中间结果，覆盖所有空和小题',prompt.includes('formula, substitutions, key intermediate results')&&prompt.includes('cover every blank or subpart'));
 check('多题分别保留超过三步的解答及长文本',JSON.stringify(detailed.questions)===JSON.stringify(reply.questions));
 const cached=await send('MAS_SOLVE_SCREENSHOT',{dataUrl});
 check('步骤模式可复用完整缓存',cached.cached&&calls===beforeSteps+1&&cached.questions[0].steps[1]===steps[1]);
 const brief=await send('MAS_SOLVE_SCREENSHOT',{dataUrl,screenshotSteps:false});
 check('切回简短模式时复用原答案',brief.cached&&!brief.questions[0].steps&&brief.questions[0].reason==='2 + 2 = 4'&&calls===beforeSteps+1);
 const other={dataUrl:'data:image/png;base64,BAUG',screenshotSteps:true};
 settings.screenshotSteps=false;
 for(const invalid of [undefined,[],['   '],['第一步',42],'纯文本']){
  reply={questions:[{question:'1',answer:'4',steps:invalid}]};
  const bad=await send('MAS_SOLVE_SCREENSHOT',other);
  check('缺失或无效步骤不写入缓存',!bad.ok&&bad.error.includes('解题步骤'));
 }
 reply={questions:[],reason:'请显示完整题目'};
 const hint=await send('MAS_SOLVE_SCREENSHOT',other);
 check('步骤模式无完整题目时仍返回提示',hint.ok&&!hint.cached&&!hint.questions.length&&hint.reason===reply.reason);
 check('不持久保存截图',!JSON.stringify(values).includes(dataUrl));
 const validBefore=calls;
 for (const invalid of ['not-image','data:image/svg+xml;base64,AQID','data:image/png;base64,'+'A'.repeat(12*1024*1024)]) {
  check('无效或超限截图不发送模型',!(await send('MAS_SOLVE_SCREENSHOT',{dataUrl:invalid})).ok&&calls===validBefore);
 }
 settings.useCache=false;
 reply={questions:[{question:'The ___ of a set of data is the value or values that occur most often.',answer:'mode',reason:'Most frequent value'}]};
 const singleBlank=await send('MAS_SOLVE_SCREENSHOT',{dataUrl});
 check('截屏填空支持单词答案而非选项字母',singleBlank.ok&&singleBlank.questions[0].answer==='mode');
 reply={questions:[{question:'The average is ___ and the middle value is ___.',answer:'Blank 1: arithmetic mean\nBlank 2: median'}]};
 const multiBlank=await send('MAS_SOLVE_SCREENSHOT',{dataUrl});
 check('截屏多空答案按序保留短语及换行',multiBlank.ok&&multiBlank.questions[0].answer==='Blank 1: arithmetic mean\nBlank 2: median');
 check('截屏提示词明确要求填空按顺序返回',last.messages[0].content.includes('for blanks give values in order'));
 reply={questions:[],reason:'请显示完整选项'};const unreadable=await send('MAS_SOLVE_SCREENSHOT',{dataUrl});
 check('无完整题目时输出提示而非猜答',unreadable.ok&&!unreadable.questions.length&&unreadable.reason.includes('完整选项'));
 for (const invalid of ['garbage',{questions:[{question:'1',answer:''}]},{questions:[]},{questions:[{question:'1',answer:{html:'x'}}]}]) {
  reply=invalid;check('拒绝无效模型回复',!(await send('MAS_SOLVE_SCREENSHOT',{dataUrl})).ok);
 }
 settings.apiKey='';const noKey=calls;check('缺Key不发送截图',!(await send('MAS_SOLVE_SCREENSHOT',{dataUrl})).ok&&calls===noKey);
 console.log(`background-screenshot-test: ${passed} PASS`);
})().catch(error=>{console.error(error);process.exitCode=1;});
