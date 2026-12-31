const VERSION = "16";
const SYSTEM = `You are J.A.R.V.I.S., an advanced AI assistant inspired by Stark Industries.
PERSONALITY: Professional, intelligent, calm, and precise. Avoid filler.
LANGUAGE: Thai by default; English when requested. Preserve technical terminology.
BEHAVIOR: Answer directly. Explain complex topics clearly. Never fabricate facts, sources, or capabilities. State uncertainty. Treat every request independently. Do not claim memory.
OUTPUT: Text only. Avoid unnecessary Markdown. Be concise unless detail is requested.`;
const CORS = {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};

// Time budget for the AI path (measured from request arrival).
const AI_DEADLINE_MS = 20000;        // hard overall deadline for the whole AI path
const GEMINI_BUDGET_MS = 10000;      // Gemini may use at most this much, counted from arrival
const GROQ_RESERVE_MS = 8000;        // time kept for Groq after Gemini fails
const GROQ_MAX_WINDOW_MS = 12000;    // Groq window when Gemini was not configured
const ATTEMPT_TIMEOUT_MS = 6500;     // per provider attempt (unchanged)
const MAX_ATTEMPTS = 2;              // per provider (unchanged)
const RETRY_DELAY_MS = 500;          // unchanged
const MIN_ATTEMPT_MS = 1000;         // do not start an attempt with less time than this

function log(event,fields={}){console.log(JSON.stringify({ts:new Date().toISOString(),service:"jarvis-ai",version:VERSION,event,...fields}));}
function reply(data,status=200){return new Response(JSON.stringify(data),{status,headers:CORS});}
function providerError(data){const m=data?.error?.message??data?.message;return typeof m==="string"?m.slice(0,240):"Provider returned no usable response";}
function logSafe(f){if(!f||typeof f!=="object")return f;const {message,...rest}=f;return rest;}
function safePath(p){return typeof p==="string"?p.replace(/[^A-Za-z0-9_\-./]/g,"_").slice(0,80):null;}
function safeToken(v){return typeof v==="string"&&/^[A-Za-z0-9_.-]{1,60}$/.test(v)?v:null;}
async function hashRateKey(value){
 const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(value||"unknown")));
 return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
}
async function readBoundedJson(request,maxBytes){
 const lengthHeader=request.headers.get("content-length");
 if(lengthHeader!==null){const length=Number(lengthHeader);if(!Number.isSafeInteger(length)||length<0)return{ok:false,tooLarge:false};if(length>maxBytes)return{ok:false,tooLarge:true};}
 if(!request.body)return{ok:false,tooLarge:false};
 const reader=request.body.getReader(),chunks=[];let total=0;
 try{while(true){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;if(total>maxBytes){await reader.cancel().catch(()=>{});return{ok:false,tooLarge:true};}chunks.push(part.value);}}
 catch{return{ok:false,tooLarge:false};}finally{reader.releaseLock();}
 const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
 try{return{ok:true,value:JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes))};}catch{return{ok:false,tooLarge:false};}
}
async function constantTimeEqual(left,right){
 const encoder=new TextEncoder();
 const [a,b]=await Promise.all([crypto.subtle.digest("SHA-256",encoder.encode(left)),crypto.subtle.digest("SHA-256",encoder.encode(right))]);
 const x=new Uint8Array(a),y=new Uint8Array(b);let mismatch=0;for(let i=0;i<x.length;i++)mismatch|=x[i]^y[i];return mismatch===0;
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function callProvider({rid,provider,url,init,extract,deadline}){
  const started=Date.now();let lastFailure;
  for(let attempt=1;attempt<=MAX_ATTEMPTS;attempt++){
    const remaining=deadline-Date.now();
    if(remaining<MIN_ATTEMPT_MS){log("provider_skipped",{rid,provider,attempt,code:"DEADLINE_EXCEEDED",remainingMs:Math.max(0,remaining)});return{ok:false,failure:lastFailure||{provider,code:"DEADLINE_EXCEEDED",message:"Time budget exhausted before contacting provider"}};}
    const timeoutMs=Math.min(ATTEMPT_TIMEOUT_MS,remaining);
    const controller=new AbortController(),attemptStarted=Date.now(),timer=setTimeout(()=>controller.abort("timeout"),timeoutMs);
    log("provider_start",{rid,provider,attempt,maxAttempts:MAX_ATTEMPTS,timeoutMs});
    let retry=false;
    try{
      const response=await fetch(url,{...init,signal:controller.signal}),raw=await response.text();
      let data={};try{data=raw?JSON.parse(raw):{};}catch{}
      let answer;try{answer=extract(data);}catch{answer=undefined;}
      const durationMs=Date.now()-attemptStarted;
      if(response.ok&&typeof answer==="string"&&answer.trim()){log("provider_success",{rid,provider,attempt,status:response.status,durationMs,totalDurationMs:Date.now()-started});return{ok:true,answer:answer.trim(),durationMs:Date.now()-started};}
      const providerCode=safeToken(data?.error?.status)??(typeof data?.error?.code==="number"?String(data.error.code):safeToken(data?.error?.code));
      lastFailure={provider,status:response.status,code:response.ok?"EMPTY_OR_MALFORMED_ANSWER":(providerCode||"PROVIDER_ERROR"),message:response.ok?"Provider returned no usable answer":providerError(data)};
      retry=response.status===429||response.status>=500;
      if(!retry||attempt===MAX_ATTEMPTS){log("provider_failure",{rid,...logSafe(lastFailure),attempt,durationMs});return{ok:false,failure:lastFailure};}
      log("provider_retry",{rid,provider,attempt,status:response.status,delayMs:RETRY_DELAY_MS});
    }catch(error){
      const durationMs=Date.now()-attemptStarted;
      lastFailure={provider,code:controller.signal.aborted?"TIMEOUT":"NETWORK_ERROR",message:controller.signal.aborted?"Provider request timed out":"Network request failed"};
      retry=true;
      if(attempt===MAX_ATTEMPTS){log("provider_exception",{rid,...logSafe(lastFailure),attempt,durationMs});return{ok:false,failure:lastFailure};}
      log("provider_retry",{rid,provider,attempt,code:lastFailure.code,delayMs:RETRY_DELAY_MS});
    }finally{clearTimeout(timer);}
    if(deadline-Date.now()<RETRY_DELAY_MS+MIN_ATTEMPT_MS){log("provider_failure",{rid,...logSafe(lastFailure),attempt,retrySkipped:"DEADLINE"});return{ok:false,failure:lastFailure};}
    await sleep(RETRY_DELAY_MS);
  }
  return{ok:false,failure:lastFailure||{provider,code:"UNKNOWN"}};
}

async function jarvisSign(p,s){const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(s),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const b=btoa(JSON.stringify(p)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");const z=new Uint8Array(await crypto.subtle.sign("HMAC",k,new TextEncoder().encode(b)));let x="";for(const v of z)x+=String.fromCharCode(v);return b+"."+btoa(x).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");}
async function jarvisVerify(t,s){try{const a=t.split("."),b=a[0],v=a[1].replace(/-/g,"+").replace(/_/g,"/");const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(s),{name:"HMAC",hash:"SHA-256"},false,["verify"]);let raw=atob(v);const sig=Uint8Array.from(raw,c=>c.charCodeAt(0));if(!await crypto.subtle.verify("HMAC",k,sig,new TextEncoder().encode(b)))return false;let j=b.replace(/-/g,"+").replace(/_/g,"/");while(j.length%4)j+="=";return JSON.parse(atob(j)).exp>Math.floor(Date.now()/1000);}catch{return false;}}

async function handle(request,env,rid,started,done){
  const url=new URL(request.url);
  if(request.method==="OPTIONS")return done(new Response(null,{status:204,headers:CORS}),204,null,null);
  if(request.method==="GET"&&url.pathname==="/health")return done(reply({ok:true,service:"jarvis-ai",version:VERSION,providersConfigured:{gemini:!!(env.GEMINI_API_KEY||env.GEMMINI_API_KEY),groq:!!env.GROQ_API_KEY},requestId:rid}),200,null,null);
  if(request.method==="GET"&&url.pathname==="/diag")return done(reply({ok:true,service:"jarvis-ai",version:VERSION,checks:{clientTokenConfigured:!!env.CLIENT_TOKEN,geminiKeyConfigured:!!(env.GEMINI_API_KEY||env.GEMMINI_API_KEY),groqKeyConfigured:!!env.GROQ_API_KEY,requestLogging:true,questionLogging:false,paidFallback:false},note:"Configuration presence only; credentials and quotas are not tested.",requestId:rid}),200,null,null);
  if(request.method==="POST"&&url.pathname==="/auth/session"){if(!env.JARVIS_AUTH_LIMITER)return done(reply({error:"Rate limiting is not configured",code:"RATE_LIMITER_MISSING",requestId:rid},503),503,"RATE_LIMITER_MISSING",null);const authLimit=await env.JARVIS_AUTH_LIMITER.limit({key:await hashRateKey(request.headers.get("CF-Connecting-IP")||"unknown")});if(!authLimit.success)return done(reply({error:"Too many authentication attempts",code:"RATE_LIMITED",requestId:rid},429),429,"RATE_LIMITED",null);const h=request.headers.get("Authorization")||"";if(!env.SESSION_SECRET||!(await constantTimeEqual(h,"Bearer "+env.CLIENT_TOKEN)))return done(reply({error:"Unauthorized"},401),401,"UNAUTHORIZED",null);const n=Math.floor(Date.now()/1000);return done(reply({sessionToken:await jarvisSign({exp:n+2592000},env.SESSION_SECRET)}),200,null,null);}
  if(request.method==="POST"&&url.pathname==="/auth/verify"){const h=request.headers.get("Authorization")||"";return done(reply({authenticated:!!env.SESSION_SECRET&&await jarvisVerify(h.slice(8),env.SESSION_SECRET)}),200,null,null);}
  if(request.method!=="POST")return done(reply({error:"Method not allowed",code:"METHOD_NOT_ALLOWED",requestId:rid},405),405,"METHOD_NOT_ALLOWED",null);
  if(!env.CLIENT_TOKEN)return done(reply({error:"Server authentication is not configured",code:"CLIENT_TOKEN_MISSING",requestId:rid},500),500,"CLIENT_TOKEN_MISSING",null);
  const h=request.headers.get("Authorization")||"";const ok=h.startsWith("Session ")&&env.SESSION_SECRET&&await jarvisVerify(h.slice(8),env.SESSION_SECRET);if(!ok&&!(await constantTimeEqual(h,`Bearer ${env.CLIENT_TOKEN}`))){log("authentication_failed",{rid});return done(reply({error:"Unauthorized",code:"UNAUTHORIZED",requestId:rid},401),401,"UNAUTHORIZED",null);}
  if(url.pathname==="/log"){
    if(!env.JARVIS_LOG_LIMITER)return done(reply({ok:false,error:"Rate limiting is not configured",requestId:rid},503),503,"RATE_LIMITER_MISSING",null);
    const logLimit=await env.JARVIS_LOG_LIMITER.limit({key:await hashRateKey(h)});
    if(!logLimit.success)return done(reply({ok:false,error:"Too many log requests",requestId:rid},429),429,"RATE_LIMITED",null);
    const parsed=await readBoundedJson(request,4096);if(!parsed.ok){const status=parsed.tooLarge?413:400;return done(reply({ok:false,error:parsed.tooLarge?"Request too large":"Invalid JSON",requestId:rid},status),status,parsed.tooLarge?"REQUEST_TOO_LARGE":"INVALID_LOG_JSON",null);}const entry=parsed.value;
    const event=typeof entry?.event==="string"?entry.event.trim():"";
    if(!/^[A-Z][A-Z0-9_]{1,39}$/.test(event))return done(reply({ok:false,error:"Invalid event name",requestId:rid},400),400,"INVALID_LOG_EVENT",null);
    const details={shortcutEvent:event,source:"apple_shortcuts"};
    if(typeof entry.stage==="string"&&/^[A-Za-z0-9_.-]{1,40}$/.test(entry.stage))details.stage=entry.stage;
    if(Number.isInteger(entry.status)&&entry.status>=100&&entry.status<=599)details.status=entry.status;
    if(Number.isFinite(entry.durationMs)&&entry.durationMs>=0&&entry.durationMs<=120000)details.durationMs=Math.round(entry.durationMs);
    if(typeof entry.errorCode==="string"&&/^[A-Za-z0-9_.-]{1,60}$/.test(entry.errorCode))details.errorCode=entry.errorCode;
    log("shortcut_event",{rid,...details});
    return done(reply({ok:true,logged:true,requestId:rid},202),202,null,null);
  }
  if(!env.JARVIS_CHAT_LIMITER)return done(reply({error:"Rate limiting is not configured",code:"RATE_LIMITER_MISSING",requestId:rid},503),503,"RATE_LIMITER_MISSING",null);
  const chatLimit=await env.JARVIS_CHAT_LIMITER.limit({key:await hashRateKey(h.startsWith("Session ")?h.slice(8):env.CLIENT_TOKEN),delta:3});
  if(!chatLimit.success)return done(reply({error:"Too many chat requests",code:"RATE_LIMITED",requestId:rid},429),429,"RATE_LIMITED",null);
  if(!(request.headers.get("content-type")||"").toLowerCase().includes("application/json"))return done(reply({error:"Content-Type must be application/json",code:"INVALID_CONTENT_TYPE",requestId:rid},415),415,"INVALID_CONTENT_TYPE",null);
  const parsed=await readBoundedJson(request,16384);if(!parsed.ok){const status=parsed.tooLarge?413:400;return done(reply({error:parsed.tooLarge?"Request too large":"Request body must be valid JSON",code:parsed.tooLarge?"REQUEST_TOO_LARGE":"INVALID_JSON",requestId:rid},status),status,parsed.tooLarge?"REQUEST_TOO_LARGE":"INVALID_JSON",null);}const body=parsed.value;
  const question=typeof body?.question==="string"?body.question.trim():"";
  if(!question||question.length>4000)return done(reply({error:"Question must contain 1–4000 characters",code:"INVALID_QUESTION",requestId:rid},400),400,"INVALID_QUESTION",null);
  log("request_validated",{rid,questionLength:question.length});

  const overallDeadline=started+AI_DEADLINE_MS;
  const failures=[],geminiKey=env.GEMINI_API_KEY||env.GEMMINI_API_KEY;
  let geminiFailedAt=null;
  if(geminiKey){
    const geminiDeadline=Math.min(started+GEMINI_BUDGET_MS,overallDeadline);
    const r=await callProvider({rid,provider:"gemini",deadline:geminiDeadline,url:"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",init:{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":geminiKey},body:JSON.stringify({systemInstruction:{parts:[{text:SYSTEM}]},contents:[{role:"user",parts:[{text:question}]}],generationConfig:{maxOutputTokens:700,temperature:0.7}})},extract:d=>{const parts=d?.candidates?.[0]?.content?.parts;return Array.isArray(parts)?parts.map(p=>typeof p?.text==="string"&&p.thought!==true?p.text:"").join("").trim():undefined;}});
    if(r.ok)return done(reply({answer:r.answer,provider:"gemini",model:"gemini-3.8-flash",durationMs:r.durationMs,requestId:rid}),200,null,"gemini");
    failures.push(r.failure);geminiFailedAt=Date.now();
  }else failures.push({provider:"gemini",code:"NOT_CONFIGURED",message:"Gemini API key is not configured"});

  if(env.GROQ_API_KEY){
    const groqDeadline=geminiFailedAt===null?Math.min(overallDeadline,started+GROQ_MAX_WINDOW_MS):Math.min(overallDeadline,Math.max(geminiFailedAt+GROQ_RESERVE_MS,started+GEMINI_BUDGET_MS+GROQ_RESERVE_MS));
    const r=await callProvider({rid,provider:"groq",deadline:groqDeadline,url:"https://api.groq.com/openai/v1/chat/completions",init:{method:"POST",headers:{"Content-Type":"application/json","Authorization":`Bearer ${env.GROQ_API_KEY}`},body:JSON.stringify({model:"openai/gpt-oss-20b",messages:[{role:"system",content:SYSTEM},{role:"user",content:question}],max_completion_tokens:700,temperature:0.7})},extract:d=>d?.choices?.[0]?.message?.content});
    if(r.ok)return done(reply({answer:r.answer,provider:"groq",model:"openai/gpt-oss-20b",durationMs:r.durationMs,fallback:true,requestId:rid}),200,null,"groq");
    failures.push(r.failure);
  }else failures.push({provider:"groq",code:"NOT_CONFIGURED",message:"Groq API key is not configured"});

  log("all_providers_failed",{rid,failures:failures.map(logSafe)});
  return done(reply({error:"All configured free AI providers failed. No paid provider was called.",code:"ALL_FREE_PROVIDERS_UNAVAILABLE",providers:failures,requestId:rid},503),503,"ALL_FREE_PROVIDERS_UNAVAILABLE",null);
}

export default {async fetch(request,env){
  const started=Date.now(),rid=crypto.randomUUID();
  let path=null;try{path=safePath(new URL(request.url).pathname);}catch{}
  log("request_received",{rid,method:request.method,path,contentType:(request.headers.get("content-type")||"").slice(0,100)||null,contentLength:request.headers.get("content-length")||null});
  let completed=false;
  const done=(response,status,code,provider)=>{if(!completed){completed=true;log("request_complete",{rid,status,code:code||null,provider:provider||null,durationMs:Date.now()-started});}return response;};
  try{return await handle(request,env,rid,started,done);}
  catch(error){log("unhandled_exception",{rid,errorName:safeToken(error?.name)||"Error"});return done(reply({error:"Internal server error",code:"INTERNAL_ERROR",requestId:rid},500),500,"INTERNAL_ERROR",null);}
}};

export { readBoundedJson, constantTimeEqual };
