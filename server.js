import express from 'express';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {timingSafeEqual} from 'node:crypto';
import {google} from 'googleapis';
import {syncFurasOpportunities} from './furas-source.js';
const app=express(),{Pool}=pg,__dirname=path.dirname(fileURLToPath(import.meta.url));
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:5});
app.use(express.json({limit:'1mb'}));app.use(express.static(__dirname));
let furasSyncState={status:'not_started',lastRun:null,lastResult:null,error:null};
let furasSyncRunning=false;
async function runFurasSync(){if(furasSyncRunning)return {status:'already_running'};furasSyncRunning=true;furasSyncState={...furasSyncState,status:'running',error:null};try{const result=await syncFurasOpportunities(pool);furasSyncState={status:'success',lastRun:new Date().toISOString(),lastResult:result,error:null};return result;}catch(e){furasSyncState={...furasSyncState,status:'error',lastRun:new Date().toISOString(),error:String(e.message||e)};console.error('Furas sync failed:',e);throw e;}finally{furasSyncRunning=false;}}
const demo=[
{id:'DEMO-1048',title:'تشغيل وصيانة أنظمة تقنية المعلومات والدعم الفني',entity:'جهة حكومية تجريبية',activity:'تقنية المعلومات',city:'الرياض',estimated_value:2400000,publish_date:'2026-11-29',closing_date:'2026-12-22',status:'open',source:'demo'},
{id:'DEMO-1047',title:'توريد أجهزة ومعدات مختبرية',entity:'جهة حكومية تجريبية',activity:'توريد',city:'جدة',estimated_value:850000,publish_date:'2026-11-28',closing_date:'2026-12-18',status:'open',source:'demo'},
{id:'DEMO-1046',title:'تأهيل وصيانة المباني والمرافق',entity:'جهة حكومية تجريبية',activity:'إنشاءات',city:'الدمام',estimated_value:5800000,publish_date:'2026-11-27',closing_date:'2026-12-30',status:'open',source:'demo'}
];
async function init(){await pool.query(fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8'));const c=await pool.query('select count(*)::int n from tenders');if(!c.rows[0].n){for(const t of demo)await pool.query('insert into tenders(id,title,entity,activity,city,estimated_value,publish_date,closing_date,status,source) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[t.id,t.title,t.entity,t.activity,t.city,t.estimated_value,t.publish_date,t.closing_date,t.status,t.source]);}}
function getGmailConfig(){
  try {
    const config = JSON.parse(process.env.GMAIL_CONFIG_JSON || '{}');
    const {clientId, clientSecret, refreshToken, apiToken} = config;
    if (![clientId, clientSecret, refreshToken, apiToken].every(v => typeof v === 'string' && v.trim())) return null;
    return {clientId, clientSecret, refreshToken, apiToken};
  } catch {
    return null;
  }
}
app.get('/api/health',(q,s)=>s.json({ok:true,database:'connected',mode:'preview',sourceAdapters:{furas:'implemented',etimad:process.env.ETIMAD_API_BASE?'configured':'awaiting_authorized_access'},emailAdapter:getGmailConfig()?'configured':'awaiting_configuration'}));

app.post('/api/admin/email/send',async(q,s)=>{
  const config=getGmailConfig();
  const supplied=(q.get('authorization')||'').replace(/^Bearer\s+/i,'');
  const expected=config?.apiToken||'';
  const a=Buffer.from(supplied),b=Buffer.from(expected);
  if(!expected||a.length!==b.length||!timingSafeEqual(a,b))return s.status(403).json({error:'forbidden'});
  const {to,subject,text}=q.body||{};
  if(typeof to!=='string'||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)||typeof subject!=='string'||!subject.trim()||subject.length>200||typeof text!=='string'||!text.trim()||text.length>10000)return s.status(400).json({error:'invalid_email_payload'});
  try{
    const auth=new google.auth.OAuth2(config.clientId,config.clientSecret);
    auth.setCredentials({refresh_token:config.refreshToken});
    const gmail=google.gmail({version:'v1',auth});
    const cleanSubject=subject.replace(/[\r\n]/g,' ').trim();
    const mime=[
      'To: '+to,
      'Subject: =?UTF-8?B?'+Buffer.from(cleanSubject,'utf8').toString('base64')+'?=',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(text,'utf8').toString('base64')
    ].join('\r\n');
    const raw=Buffer.from(mime,'utf8').toString('base64url');
    const result=await gmail.users.messages.send({userId:'me',requestBody:{raw}});
    return s.status(200).json({ok:true,messageId:result.data.id});
  }catch(e){
    console.error('Gmail send failed:',e?.response?.data?.error?.message||e.message||'unknown error');
    return s.status(502).json({error:'gmail_send_failed'});
  }
});

app.get('/api/admin/sources/status',(q,s)=>s.json({furas:furasSyncState,etimad:process.env.ETIMAD_API_BASE?'configured':'awaiting_authorized_access'}));
app.post('/api/admin/sources/furas/sync',async(q,s)=>{if(!process.env.SOURCE_SYNC_TOKEN||q.get('authorization')!==`Bearer ${process.env.SOURCE_SYNC_TOKEN}`)return s.status(403).json({error:'forbidden'});try{s.json(await runFurasSync());}catch(e){s.status(502).json({error:'furas_sync_failed',message:e.message});}});
app.get('/api/tenders',async(q,s)=>{const {q:term='',activity='',city='',status=''}=q.query;const r=await pool.query("select * from tenders where ($1='' or title ilike '%'||$1||'%' or id ilike '%'||$1||'%') and ($2='' or activity=$2) and ($3='' or city=$3) and ($4='' or status=$4) order by publish_date desc nulls last",[term,activity,city,status]);s.json({items:r.rows,sourceMode:r.rows.some(x=>x.source==='demo')?'demo':'live'});});
app.post('/api/tenders/import',async(q,s)=>{const t=q.body;if(!t.id||!t.title)return s.status(400).json({error:'id and title required'});const r=await pool.query('insert into tenders(id,title,entity,activity,city,estimated_value,publish_date,closing_date,status,source,source_url,raw) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict(id) do update set title=excluded.title,entity=excluded.entity,activity=excluded.activity,city=excluded.city,estimated_value=excluded.estimated_value,publish_date=excluded.publish_date,closing_date=excluded.closing_date,status=excluded.status,source=excluded.source,source_url=excluded.source_url,raw=excluded.raw,updated_at=now() returning *',[t.id,t.title,t.entity||null,t.activity||null,t.city||null,t.estimated_value||null,t.publish_date||null,t.closing_date||null,t.status||'open',t.source||'manual',t.source_url||null,t.raw||{}]);await pool.query('insert into audit_events(event_type,details) values($1,$2)',['tender_upsert',{id:t.id}]);s.json(r.rows[0]);});
app.get('/api/saved-searches',async(q,s)=>s.json((await pool.query("select * from saved_searches where user_id='preview-user' order by id desc")).rows));
app.post('/api/saved-searches',async(q,s)=>{if(!q.body.name)return s.status(400).json({error:'name required'});s.status(201).json((await pool.query('insert into saved_searches(name,filters) values($1,$2) returning *',[q.body.name,q.body.filters||{}])).rows[0]);});
app.delete('/api/saved-searches/:id',async(q,s)=>{await pool.query("delete from saved_searches where id=$1 and user_id='preview-user'",[q.params.id]);s.status(204).end();});
app.get('/api/alerts',async(q,s)=>s.json((await pool.query("select * from alert_rules where user_id='preview-user' order by id desc")).rows));
app.post('/api/alerts',async(q,s)=>{const b=q.body;if(!b.name)return s.status(400).json({error:'name required'});s.status(201).json((await pool.query('insert into alert_rules(name,filters,channels,enabled) values($1,$2,$3,$4) returning *',[b.name,b.filters||{},b.channels||['in_app'],b.enabled!==false])).rows[0]);});
app.patch('/api/alerts/:id',async(q,s)=>s.json((await pool.query("update alert_rules set enabled=$1 where id=$2 and user_id='preview-user' returning *",[!!q.body.enabled,q.params.id])).rows[0]||{}));
app.get('/api/notifications',async(q,s)=>s.json((await pool.query("select * from notifications where user_id='preview-user' order by id desc limit 100")).rows));
app.post('/api/notifications/:id/read',async(q,s)=>{await pool.query("update notifications set read_at=now() where id=$1 and user_id='preview-user'",[q.params.id]);s.json({ok:true});});
app.get('/api/subscription',async(q,s)=>s.json((await pool.query("select * from subscriptions where user_id='preview-user' order by id desc limit 1")).rows[0]||null));
app.post('/api/subscription/change',(q,s)=>{if(!['basic','professional','business'].includes(q.body.plan_code))return s.status(400).json({error:'invalid plan'});s.status(202).json({status:'awaiting_payment_gateway',plan_code:q.body.plan_code,message:'لا يتم تفعيل الاشتراك أو تحصيل الأموال قبل ربط مزود دفع معتمد'});});
app.get('/api/services',(q,s)=>s.json([{code:'boq',name:'استخراج جداول الكميات BOQ'},{code:'docs',name:'الحصول على وثائق المنافسة'},{code:'technical',name:'التحليل الفني المتقدم'},{code:'reports',name:'تقارير سوق مخصصة'},{code:'feasibility',name:'دراسة جدوى المنافسة'},{code:'offer',name:'إعداد مسودة العرض الفني'},{code:'enterprise',name:'تكاملات الشركات'}]));
app.post('/api/services/request',async(q,s)=>{if(!q.body.service_code)return s.status(400).json({error:'service_code required'});s.status(201).json((await pool.query('insert into service_requests(service_code,details) values($1,$2) returning *',[q.body.service_code,q.body.details||{}])).rows[0]);});
app.get('/api/services/requests',async(q,s)=>s.json((await pool.query("select * from service_requests where user_id='preview-user' order by id desc")).rows));
app.get('/api/admin/status',async(q,s)=>{const a=await pool.query('select (select count(*) from tenders)::int tenders,(select count(*) from alert_rules)::int alert_rules,(select count(*) from notifications)::int notifications,(select count(*) from service_requests)::int service_requests');s.json({...a.rows[0],database:'connected',etimadAdapter:process.env.ETIMAD_API_BASE?'configured':'not_configured',paymentAdapter:process.env.PAYMENT_API_KEY?'configured':'not_configured'});});
app.use((e,q,s,n)=>{console.error(e);s.status(500).json({error:'internal_error'});});
const port=process.env.PORT||3000;init().then(()=>{app.listen(port,'0.0.0.0',()=>console.log('MIRVAN API listening on '+port));if(process.env.FURAS_SYNC_ENABLED!=='false'){runFurasSync().catch(()=>{});setInterval(()=>runFurasSync().catch(()=>{}),6*60*60*1000).unref();}}).catch(e=>{console.error(e);process.exit(1)});