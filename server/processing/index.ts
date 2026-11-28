import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import type { ReportData } from '../../src/types';
import type { MeetingTranscript } from '../../shared/transcription';
import { renderTranscript } from '../../shared/transcription';
import { reconcileSpeakers } from '../../src/lib/speakerMatches';
import { processingActive, processingSourceKey, processingStorage, type ProcessingJobView } from '../../shared/processing';
import type { DocStore } from '../mcp/docStore';
import { runtimeOptions } from './runtime';
import { toArchive } from '../../src/lib/archive';
import { withProcessingBudget } from './budget';
import { archiveAudioId, microsoftHome, type MicrosoftHome } from '../../shared/storage';
import { withCalendarFreshness } from '../../shared/calendarNotes';
import { usageOwnerLabel } from '../usage';
export { processingConfigured } from './runtime';

export interface Task { key: string; run: string; seq: number }
export interface ProcessingJob extends ProcessingJobView {
  owner: string; googleSub: string; key: string; run: string; seq: number;
  usageOwnerLabel?: string;
  refs: { id:string; driveFolderId:string; driveReportId:string; home?:MicrosoftHome };
  revision:string; indexRevision:string; analyze:boolean; retranscribe:boolean; calendarSync:boolean; regenerate?:boolean;
  /** New explicit passes must own their native reservation, not reuse older ASR output. */
  requireNewBatch?:boolean;
  preferences:string; step:'prepare'|'analyze'|'export'|'publish'; failures:number; polls:number;
  lease?:string; leaseUntil?:number;
  /** First refusal of the current streak; set only while the server retries on its own. */
  waitingSince?:number;
}
export interface ProcessingIO {
  load(job: Pick<ProcessingJob,'owner'|'googleSub'|'refs'>): Promise<{report:ReportData;revision:string;indexRevision:string}>;
  readCheckpoint(job:ProcessingJob,name:string):Promise<ReportData|null>;
  checkpoint(job:ProcessingJob,name:string,report:ReportData):Promise<void>;
  export(job:ProcessingJob,report:ReportData):Promise<ReportData>;
  publish(job:ProcessingJob,report:ReportData):Promise<void>;
}
export interface RetranscriptionEligibility {
  state:'available'|'used'|'uncertain'|'busy'|'missing-audio'|'unavailable';
  message:string;
}
export interface ProcessingOptions {
  enabled:()=>boolean; store:DocStore<ProcessingJob>;
  identify:(token:string)=>Promise<{uid:string;googleSub:string}>;
  verifyWorker:(token:string)=>Promise<void>;
  enqueue:(task:Task,delaySeconds?:number)=>Promise<void>;
  io:ProcessingIO;
  analyze:(text:string,preferences:string,job:ProcessingJob)=>Promise<{title:string;summary:string;transcription:string;todos:ReportData['todos'];takeaways:string[]}>;
  batch?:(job:ProcessingJob,report:ReportData)=>Promise<MeetingTranscript|null>;
  /** Native reservation metadata only; must never poll or submit to the provider. */
  retranscription?:(owner:string,id:string)=>Promise<RetranscriptionEligibility>;
  now?:()=>number;
  preferences?:(owner:string)=>Promise<string>;
}
export class ProcessingError extends Error {
  constructor(public status:number,message:string,public blocked=false){super(message);}
}
export const jobKey=(owner:string,id:string)=>createHash('sha256').update(`${owner}\0${id}`).digest('hex');
export const publicJob=(j:ProcessingJob):ProcessingJobView=>({reportId:j.reportId,storage:processingStorage(j.refs),state:j.state,message:j.message,attempts:j.attempts,updatedAt:j.updatedAt,...(j.error?{error:j.error}:{}),...(j.warning?{warning:j.warning}:{})});
const messages:Record<ProcessingJobView['state'],string>={queued:'Verarbeitung ist gesichert.',transcribing:'Transkript wird vorbereitet …',analyzing:'Bericht wird erstellt …',exporting:'Bericht wird im Meeting-Archiv gesichert …',review:'Sprecher prüfen oder Prüfung überspringen.',done:'Fertig.',blocked:'Die Verarbeitung ist unterbrochen.',error:'Die Verarbeitung wurde nicht abgeschlossen.'};
const validId=(id:unknown):id is string=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(id);
/** A provider that refuses work (402/429/503: prepaid credit used up, quota,
 * spend cap, overload) has done none, so retrying is free and has its own clock
 * instead of the failure budget. The job backs off while still shown as running;
 * after half an hour it is shown as not running, so the meeting stays editable
 * and deletable, while an hourly task resumes it for up to one monthly quota
 * cycle. Every other temporary failure may have cost a generation and keeps its
 * eight attempts. */
const WAITING_PARK_MS=30*60000,WAITING_RETRY_SECONDS=3600,WAITING_LIMIT_MS=35*86400000;
const waiting=(j:ProcessingJob)=>j.state==='error'&&j.waitingSince!==undefined;
const owned=(j:ProcessingJob)=>processingActive(j)||waiting(j);
const resumed:Record<ProcessingJob['step'],ProcessingJobView['state']>={prepare:'transcribing',analyze:'analyzing',export:'exporting',publish:'exporting'};
/** The step as the operator reads it in the technical detail of an error text. */
const stepNames:Record<ProcessingJob['step'],string>={prepare:'Transkript',analyze:'Zusammenfassung',export:'Speichern im Archiv',publish:'Abschluss'};
const retryProgress:Record<ProcessingJob['step'],string>={
  prepare:'Das Transkript konnte noch nicht vorbereitet werden.',
  analyze:'Die Zusammenfassung ist noch nicht fertig.',
  export:'Der Bericht konnte noch nicht vollständig gespeichert werden.',
  publish:'Der Bericht konnte noch nicht fertiggestellt werden.',
};
/** Operator log only: the provider's own reason for a refusal, never the public job. */
function refusalReason(e:unknown){
  try{
    const raw=e instanceof Error?String(e.message):'';
    let reason=raw;
    try{const body=JSON.parse(raw)?.error;const named=[body?.status,body?.message].filter(part=>typeof part==='string').join(': ');if(named)reason=named;}catch{/* not a JSON provider body */}
    return reason.replace(/\s+/g,' ').slice(0,300);
  }catch{return '';}
}
const providerAware=(req:express.Request)=>req.get('X-CheatMeet-Storage')==='microsoft';
export function createProcessingRouter(options:Partial<ProcessingOptions>={}) {
  const o={...runtimeOptions(),...options} as ProcessingOptions;
  const router=express.Router(); const now=o.now||Date.now;
  const stamp=()=>new Date(now()).toISOString();
  const meta=(j:ProcessingJob)=>({ownerKey:j.owner,expireAt:new Date(now()+180*86400000)});
  const auth=async(req:express.Request)=>{
    const token=/^Bearer (\S+)$/i.exec(req.headers.authorization||'')?.[1];
    if(!token)throw new ProcessingError(401,'Bitte erneut anmelden.');
    try{return await o.identify(token);}catch{throw new ProcessingError(401,'Bitte erneut anmelden.');}
  };
  const fail=(res:express.Response,e:unknown)=>res.status(e instanceof ProcessingError?e.status:503).json({error:e instanceof ProcessingError?e.message:'CheatMeet konnte die Verarbeitung gerade nicht aufrufen. Bitte später erneut versuchen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.'});
  const references=(req:express.Request):ProcessingJob['refs']=>{
    const r=req.body?.report;
    let home:MicrosoftHome|undefined;
    if(r?.home!==undefined){
      try{home=microsoftHome(r.home);}catch{throw new ProcessingError(400,'CheatMeet konnte den OneDrive-Speicherort dieses Meetings nicht lesen. Öffne das Meeting erneut aus der Übersicht. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');}
      if(!providerAware(req)||!home.folderId||!home.reportId||r.driveFolderId||r.driveReportId||r.rawAudioUrl)throw new ProcessingError(400,'CheatMeet konnte die zu diesem Meeting gehörende Berichtsdatei in OneDrive nicht eindeutig zuordnen. Öffne das Meeting erneut aus der Übersicht. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    }
    if(!r||!validId(req.params.id)||r.id!==req.params.id||!home&&(!validId(r.driveFolderId)||!validId(r.driveReportId)))throw new ProcessingError(400,'CheatMeet konnte die Verarbeitung mit den vorliegenden Daten nicht starten. Öffne das Meeting erneut aus der Übersicht. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    return {id:r.id,driveFolderId:home?.folderId||r.driveFolderId,driveReportId:home?.reportId||r.driveReportId,...(home?{home}:{})};
  };
  const assertJobSource=(current:ProcessingJob|null,owner:string,refs:ProcessingJob['refs'])=>{
    if(current&&(current.owner!==owner||processingSourceKey(current.refs)!==processingSourceKey(refs)))throw new ProcessingError(409,'Der Verarbeitungsstand passt nicht zum Speicherort dieses Meetings. Öffne das Meeting erneut aus der Übersicht.',true);
  };
  const fullPassEligibility=async(owner:string,report:ReportData):Promise<RetranscriptionEligibility>=>{
    if(!o.enabled()||!o.batch||!o.retranscription)return {state:'unavailable',message:'Die Transkription ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.'};
    if(report.audioDeletedAt||!archiveAudioId(report))return {state:'missing-audio',message:'Die Originalaufnahme ist im Dateiarchiv nicht verfügbar. Ohne sie kann CheatMeet kein neues Transkript erstellen. Das bisherige Transkript bleibt erhalten.'};
    return o.retranscription(owner,report.id);
  };
  const assertSelected=(req:express.Request,j:ProcessingJob)=>{
    if(j.refs.home&&!providerAware(req))throw new ProcessingError(404,'Der Verarbeitungsstand dieses Meetings konnte nicht geladen werden. Öffne das Meeting erneut aus der Übersicht.');
    const source=req.query.source ?? req.body?.source;
    if(source!==undefined){
      if(typeof source!=='string'||source.length>8192)throw new ProcessingError(400,'CheatMeet konnte den Bericht für diese Verarbeitung nicht zuordnen. Öffne das Meeting erneut aus der Übersicht.');
      if(source!==processingSourceKey(j.refs))throw new ProcessingError(409,'Der Verarbeitungsstand passt nicht zum Speicherort dieses Meetings. Öffne das Meeting erneut aus der Übersicht.',true);
    }else{
      // Unqualified legacy operations have Google authority only. Discovery
      // explicitly selects the public storage discriminator, never a default.
      const storage=req.query.storage ?? req.body?.storage ?? 'google';
      if(storage!=='google'&&storage!=='microsoft')throw new ProcessingError(400,'CheatMeet konnte den Speicherort dieses Meetings nicht zuordnen. Öffne das Meeting erneut aus der Übersicht.');
      if(storage!==processingStorage(j.refs))throw new ProcessingError(404,'Der Verarbeitungsstand dieses Meetings konnte nicht geladen werden. Öffne das Meeting erneut aus der Übersicht.');
    }
  };
  // Per-instance, nonauthoritative list snapshots only. Never cache identity,
  // grants, or hydrated report/transcript results; Firestore still owns jobs.
  type ListItem = { job: ProcessingJobView; microsoft: boolean };
  const lists = new Map<string, { expires: number; pending: Promise<ListItem[]> }>();
  const ownerList = (owner: string) => {
    const cached = lists.get(owner);
    if (cached && cached.expires > now()) return cached.pending;
    lists.delete(owner);
    if (lists.size >= 128) lists.delete(lists.keys().next().value!);
    const entry = { expires: Infinity, pending: undefined as unknown as Promise<ListItem[]> };
    entry.pending = o.store.listByOwner(owner).then(jobs => {
      entry.expires = now() + (jobs.some(processingActive) ? 5000 : 60000);
      return jobs.map(j => ({ job: publicJob(j), microsoft: !!j.refs.home }));
    }).catch(error => {
      if (lists.get(owner) === entry) lists.delete(owner);
      throw error;
    });
    lists.set(owner, entry);
    return entry.pending;
  };
  const send=async(j:ProcessingJob,delay=0)=>{
    lists.delete(j.owner); // Also invalidate terminal transitions (no enqueue).
    if(owned(j))await o.enqueue({key:j.key,run:j.run,seq:j.seq},delay);
  };
  router.get('/processing/config',(_req,res)=>res.json({enabled:o.enabled()}));
  // Worker route MUST precede the report-id route; browser Firebase tokens never authenticate here.
  router.post('/processing/worker',express.json({limit:'4kb'}),async(req,res)=>{
    try{
      try{await o.verifyWorker(/^Bearer (\S+)$/i.exec(req.headers.authorization||'')?.[1]||'');}catch{throw new ProcessingError(401,'Worker-Identität erforderlich.');}
      const task=req.body as Task;
      if(!task||!validId(task.key)||!validId(task.run)||!Number.isSafeInteger(task.seq)||task.seq<0)throw new ProcessingError(400,'Ungültiger Auftrag.');
      let j=await o.store.get(task.key);
      if(!j||j.run!==task.run||!owned(j)){res.json({ok:true});return;}
      if(j.seq!==task.seq){await send(j);res.json({ok:true});return;}
      const lease=randomUUID();
      // A parked job resumes on claim; an active retry also stops showing its wait text.
      j=await o.store.mutate(task.key,c=>c&&c.run===task.run&&c.seq===task.seq&&owned(c)&&(!c.leaseUntil||c.leaseUntil<=now())?{...c,...(waiting(c)?{state:resumed[c.step],message:messages[resumed[c.step]]}:c.error?{message:messages[c.state]}:{}),lease,leaseUntil:now()+240000,attempts:c.attempts+1,updatedAt:stamp()}:undefined,meta);
      if(!j||j.lease!==lease){throw new ProcessingError(503,'Auftrag wird bereits verarbeitet.');}
      lists.delete(j.owner);
      const claimed=j;
      let patch:Partial<ProcessingJob>;
      let delay=0;
      // asking: the error came out of the summary call itself. spent: the summary
      // was paid for, so nothing later in this attempt is a free refusal.
      let asking=false,spent=false;
      try {
        await withProcessingBudget(200000, async()=>{
        // Every paid/result stage first probes its durable Drive checkpoint.
        if(j.step==='prepare'){
          let report=await o.io.readCheckpoint(j,'prepared');
          if(!report){
            const source=await o.io.load(j);
            if(source.revision!==j.revision||source.indexRevision!==j.indexRevision)throw new ProcessingError(409,'Der Bericht wurde inzwischen geändert. Bitte erneut starten.',true);
            report=source.report;
            if(!report.transcription.trim()&&report.speech?.turns.length)report={...report,transcription:renderTranscript(report.speech)};
            if(j.analyze&&(report.transcriptionOrigin==='import'&&!report.transcription.trim()&&report.speech?.phase!=='final'||j.retranscribe)){
              if(!o.batch)throw new ProcessingError(503,'Die Transkription ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.',true);
              const speech=await o.batch(j,report);
              if(!speech){
                if(j.polls>=360)throw new ProcessingError(422,'Die Transkription hat zu lange gedauert. CheatMeet hat das Warten beendet, ohne eine neue Transkription zu starten. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.',true);
                patch={state:'transcribing',polls:j.polls+1};delay=30;
              }else{
                const previousText=report.transcription;
                report={...report,speech:report.transcriptionOrigin!=='import'&&report.speech?reconcileSpeakers(report.speech,speech):{...speech,speakerReview:'skipped'},transcription:renderTranscript(speech)};
                if(report.speech)report.transcription=renderTranscript(report.speech);
                if(report.summary.trim()&&report.transcription!==previousText)report.summaryNeedsRefresh=true;
              }
            }
            if(!delay){
              if(j.analyze&&!report.transcription.trim())throw new ProcessingError(422,'Ohne gespeichertes Transkript kann CheatMeet keine Zusammenfassung erstellen. CheatMeet startet deshalb nicht automatisch eine weitere Transkription.');
              await o.io.checkpoint(j,'prepared',report);
            }
          }
          if(!delay)patch={step:j.analyze&&(j.regenerate||!report.summary.trim())?'analyze':'export',state:j.analyze&&(j.regenerate||!report.summary.trim())?'analyzing':'exporting'};
        }else if(j.step==='analyze'){
          let result=await o.io.readCheckpoint(j,'analyzed');
          if(!result){
            const report=await o.io.readCheckpoint(j,'prepared');
            if(!report)throw new ProcessingError(422,'CheatMeet findet das für die Zusammenfassung vorbereitete Transkript nicht. Bitte versuche, den Bericht erneut zu erstellen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
            const source=await o.io.load(j);
            if(source.revision!==j.revision||source.indexRevision!==j.indexRevision)throw new ProcessingError(409,'Der Bericht wurde inzwischen geändert. Öffne die aktuelle Fassung aus der Übersicht, bevor du es erneut versuchst.',true);
            asking=true;
            const analysis=await o.analyze(report.transcription,j.preferences,j);
            asking=false;spent=true;
            result=withCalendarFreshness(report,{...report,...analysis,title:report.title.trim()||analysis.title,suggestedTitle:analysis.title,transcription:report.transcription,status:'completed',summaryNeedsRefresh:false,error:'',updatedAt:stamp()});
            await o.io.checkpoint(j,'analyzed',result);
          }
          patch={step:'export',state:'exporting'};
        }else if(j.step==='export'){
          let result=await o.io.readCheckpoint(j,'exported');
          if(!result){
            const report=await o.io.readCheckpoint(j,'analyzed')||await o.io.readCheckpoint(j,'prepared');
            if(!report)throw new ProcessingError(422,'CheatMeet findet die vorbereitete Fassung nicht. Das Speichern des Berichts konnte nicht abgeschlossen werden. Bitte versuche es erneut. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
            result=await o.io.export(j,report);
            await o.io.checkpoint(j,'exported',result);
          }
          patch={step:'publish',state:'exporting',...(result.calendarError?{warning:result.calendarError}:{})};
        }else{
          const report=await o.io.readCheckpoint(j,'exported');
          if(!report)throw new ProcessingError(422,'CheatMeet konnte den Bericht für den letzten Speicherschritt nicht aus dem Dateiarchiv laden. Bitte öffne das Meeting erneut aus der Übersicht. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
          await o.io.publish(j,report);
          patch={state:'done'};
        }
        });
        patch={...patch!,failures:0,error:undefined,waitingSince:undefined};
      }catch(e){
        const status=(e as {status?:number}).status;
        const blocked=e instanceof ProcessingError&&e.blocked||status===401||status===403||status===409;
        const permanent=blocked||!!status&&status>=400&&status<500&&![402,408,429].includes(status);
        // 402/429/503: a service refused before doing any work (402: its prepaid
        // credit is used up, which ends when the operator pays). Not once the summary
        // is paid for: a storage refusal after it would otherwise pay again on
        // every retry without ever using up the failure budget.
        const refused=!permanent&&!spent&&(status===402||status===429||status===503);
        const failures=j.failures+(refused?0:1);
        const since=refused?j.waitingSince??now():j.waitingSince;
        const waited=refused?now()-since!:0;
        const expired=refused&&waited>=WAITING_LIMIT_MS;
        const stopped=permanent||expired||failures>=8;
        const parked=refused&&!stopped&&waited>=WAITING_PARK_MS;
        console.warn(JSON.stringify({event:'processing_failure',reportId:j.reportId,step:j.step,status:status||null,name:e instanceof Error?e.name:'unknown',attempt:failures,attempts:j.attempts,...(refused?{reason:refusalReason(e),waitedSeconds:Math.round(waited/1000),waiting:parked}:{})}));
        const service=asking?'Der KI-Dienst':'Ein Dienst für die Verarbeitung';
        const creditEmpty=asking&&status===402;
        const cause=e instanceof ProcessingError?e.message
          : creditEmpty?'Das Guthaben von CheatMeet beim KI-Dienst ist aufgebraucht.'
          : status===429?`${service} begrenzt gerade Anfragen.`
          : `${service} ist gerade nicht verfügbar.`;
        const kept='Was bisher gespeichert wurde, bleibt erhalten.';
        const tell='dem Betreiber von CheatMeet einen Screenshot dieser Meldung.';
        const retry=`Du kannst es später erneut versuchen. Bleibt das Problem bestehen, schick bitte ${tell}`;
        const detail=`(Technisches Detail: Schritt ${stepNames[j.step]}${status?`, Status ${status}`:''})`;
        const gaveUp=`Die Verarbeitung wurde nach mehreren Versuchen beendet. ${kept} ${retry} ${detail}`;
        const message=parked?`${cause} CheatMeet versucht es stündlich automatisch weiter. ${kept} ${creditEmpty?'Bitte schick':'Bleibt das Problem bestehen, schick bitte'} ${tell} ${detail}`
          : expired?`${cause} Nach 35 Tagen ohne Erfolg hat CheatMeet die automatischen Versuche beendet. ${kept} ${retry} ${detail}`
          : e instanceof ProcessingError?(stopped&&!permanent?`${e.message} ${gaveUp}`:e.message)
          : permanent?`${service} hat die Anfrage abgelehnt. ${kept} Bitte schick ${tell} ${detail}`
          : stopped?gaveUp
          : refused?`${cause} CheatMeet versucht es automatisch erneut. ${kept}`
          :`Ein Schritt hat nicht geklappt. Der Server versucht es automatisch erneut. ${kept}`;
        patch={failures,error:message,state:blocked?'blocked':stopped||parked?'error':j.state,waitingSince:stopped?undefined:since,
          ...(parked?{message:'CheatMeet versucht es stündlich automatisch weiter.'}:!stopped?{message:`${refused?cause:retryProgress[j.step]} Neuer Versuch folgt automatisch …`}:{})};
        delay=parked?WAITING_RETRY_SECONDS:refused?Math.min(900,Math.max(20,Math.round(waited/1000))):Math.min(900,10*2**failures);
      }
      const next=await o.store.mutate(task.key,c=>c&&c.run===claimed.run&&c.lease===lease?{...c,...patch,seq:c.seq+1,lease:undefined,leaseUntil:undefined,message:patch.message??messages[patch.state||c.state],updatedAt:stamp()}:undefined,meta);
      if(next)await send(next,delay);
      res.json({ok:true});
    }catch(e){fail(res,e);}
  });
  router.get('/processing',async(req,res)=>{try{const a=await auth(req);const jobs=await ownerList(a.uid);res.setHeader('Cache-Control','no-store');res.json({jobs:jobs.filter(j=>!j.microsoft||providerAware(req)).map(j=>j.job).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,50)});}catch(e){fail(res,e);}});
  // Forget only quiescent owner jobs. Archive checkpoints/files and paid-ASR
  // reservations are independent and deliberately not deleted by this API.
  router.post('/processing/:id/forget', express.json({limit:'12kb'}), async(req,res)=>{try{
    const a=await auth(req);
    if(!validId(req.params.id))throw new ProcessingError(400,'CheatMeet konnte dieses Meeting nicht zuordnen. Öffne es erneut aus der Übersicht.');
    await o.store.mutate(jobKey(a.uid,String(req.params.id)), current=>{
      if(!current)return null;
      if(current.owner!==a.uid||current.refs.home&&!providerAware(req))throw new ProcessingError(404,'Der Verarbeitungsstand dieses Meetings konnte nicht geladen werden. Öffne das Meeting erneut aus der Übersicht.');
      assertSelected(req,current);
      if(processingActive(current)||current.leaseUntil&&current.leaseUntil>now())throw new ProcessingError(409,'Dieses Meeting wird noch verarbeitet. Bitte vor dem Löschen das Ende der Verarbeitung abwarten.');
      return null;
    },meta);
    lists.delete(a.uid);
    res.setHeader('Cache-Control','no-store');res.json({forgotten:true});
  }catch(e){fail(res,e);}});
  router.get('/processing/:id',async(req,res)=>{try{
    const a=await auth(req);const j=await o.store.get(jobKey(a.uid,String(req.params.id)));
    if(!j||j.owner!==a.uid||j.refs.home&&!providerAware(req))throw new ProcessingError(404,'Der Verarbeitungsstand dieses Meetings konnte nicht geladen werden. Öffne das Meeting erneut aus der Übersicht.');
    assertSelected(req,j);
    const report=['done','review'].includes(j.state)?await o.io.readCheckpoint(j,'exported'):null;
    // A forget can commit while the archive read is in flight. Never return
    // recovery content whose authority has disappeared in the meantime.
    if(report){
      const current=await o.store.get(j.key);
      if(!current||current.owner!==a.uid||current.run!==j.run)throw new ProcessingError(404,'Der Verarbeitungsstand dieses Meetings konnte nicht geladen werden. Öffne das Meeting erneut aus der Übersicht.');
      assertSelected(req,current);
    }
    res.setHeader('Cache-Control','no-store');res.json({job:publicJob(j),...(report?{report}:{})});
  }catch(e){fail(res,e);}});
  // Read-only POST keeps the pinned home out of URLs and never polls paid ASR.
  router.post('/processing/:id/retranscription-status',express.json({limit:'12kb'}),async(req,res)=>{try{
    const a=await auth(req);const refs=references(req);
    const existing=await o.store.get(jobKey(a.uid,refs.id));
    assertJobSource(existing,a.uid,refs);
    const source=await o.io.load({owner:a.uid,googleSub:a.googleSub,refs});
    const current=await o.store.get(jobKey(a.uid,refs.id));
    assertJobSource(current,a.uid,refs);
    const result:RetranscriptionEligibility=current&&processingActive(current)
      ? {state:'busy',message:'Dieses Meeting wird noch verarbeitet. Bitte das Ende der Verarbeitung abwarten.'}
      : await fullPassEligibility(a.uid,source.report);
    res.setHeader('Cache-Control','no-store');res.json(result);
  }catch(e){fail(res,e);}});
  router.post('/processing/:id',express.json({limit:'12mb'}),async(req,res)=>{try{
    const a=await auth(req);
    if(!o.enabled())throw new ProcessingError(503,'Die Verarbeitung im Hintergrund ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    const b=req.body;const refs=references(req);
    if(typeof b.analyze!=='boolean'||['retranscribe','calendarSync','regenerate'].some(k=>b[k]!==undefined&&typeof b[k]!=='boolean')||b.preferences!==undefined&&(typeof b.preferences!=='string'||b.preferences.length>20000))throw new ProcessingError(400,'CheatMeet konnte die Verarbeitung mit den vorliegenden Daten nicht starten. Öffne das Meeting erneut aus der Übersicht. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    const r=b.report;
    const key=jobKey(a.uid,r.id);const existing=await o.store.get(key);
    const assertSource=(current:ProcessingJob|null)=>assertJobSource(current,a.uid,refs);
    const sameIntent=(current:ProcessingJob)=>current.analyze===b.analyze
      &&(current.analyze&&current.retranscribe)===(b.analyze&&b.retranscribe===true)
      &&(current.analyze&&current.regenerate===true)===(b.analyze&&b.regenerate===true);
    // A plain restart names no transcription option. For a run whose paid full
    // transcript is already checkpointed it means "continue": a fresh run would
    // summarise the live text and leave the paid transcript unused.
    const keepsTranscript=(current:ProcessingJob)=>b.analyze&&b.retranscribe===undefined&&b.regenerate!==true
      &&current.analyze&&current.retranscribe&&current.step!=='prepare';
    const assertIntent=(current:ProcessingJob)=>{
      if(!sameIntent(current)&&!keepsTranscript(current))throw new ProcessingError(409,'Dieses Meeting wird bereits mit anderen Optionen verarbeitet. Bitte das Ende der Verarbeitung abwarten.',true);
    };
    assertSource(existing);
    const reuse=async(requireIntent=false)=>{
      const current=await o.store.mutate(key,c=>{
        assertSource(c);
        if(!c||c.run!==existing?.run)throw new ProcessingError(409,'Die Verarbeitung wurde inzwischen an anderer Stelle geändert. Öffne das Meeting erneut aus der Übersicht.',true);
        if(requireIntent||processingActive(c))assertIntent(c);
        return undefined;
      },meta);
      return current!;
    };
    if(existing&&processingActive(existing)){const current=await reuse(true);await send(current);res.status(202).json({job:publicJob(current)});return;}
    const source=await o.io.load({owner:a.uid,googleSub:a.googleSub,refs});
    const replacement=b.analyze&&(b.retranscribe===true||b.regenerate===true);
    if(!replacement&&existing?.state==='done'&&(existing.analyze||!b.analyze)&&existing.revision===source.revision){res.status(202).json({job:publicJob(await reuse())});return;}
    if(!replacement&&existing?.state==='done'&&(existing.analyze||!b.analyze)){
      const exported=await o.io.readCheckpoint(existing,'exported');
      const sorted=(v:any):any=>Array.isArray(v)?v.map(sorted):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,sorted(x)])):v;
      const canonical=(r:ReportData)=>JSON.stringify(sorted(toArchive(r,'')));
      if(exported&&canonical(exported)===canonical(source.report)){res.status(202).json({job:publicJob(await reuse())});return;}
    }
    const sameSource=existing&&['blocked','error','review'].includes(existing.state)&&existing.revision===source.revision&&existing.indexRevision===source.indexRevision;
    // "Checkpointed" is read, not assumed: a run whose transcript file is gone
    // could only stop again, so it is replaced by a run on the saved text. A
    // failed read is not "gone": it fails this request instead.
    const same=sameSource&&(sameIntent(existing)||keepsTranscript(existing)&&!!await o.io.readCheckpoint(existing,'prepared'));
    if(b.analyze&&b.retranscribe===true){
      const eligibility=await fullPassEligibility(a.uid,source.report);
      const resumeUsed=same&&existing.state!=='review'&&eligibility.state==='used';
      if(eligibility.state!=='available'&&!resumeUsed)throw new ProcessingError(eligibility.state==='unavailable'?503:eligibility.state==='missing-audio'?422:409,eligibility.message,true);
    }
    const preferences=typeof b.preferences==='string'?b.preferences:await o.preferences?.(a.uid)||'';
    const label=usageOwnerLabel(req,a.uid);
    const fresh:ProcessingJob={reportId:r.id,key,owner:a.uid,...(label?{usageOwnerLabel:label}:{}),googleSub:a.googleSub,refs,revision:source.revision,indexRevision:source.indexRevision,run:randomUUID(),seq:0,state:'queued',message:messages.queued,attempts:0,failures:0,polls:0,step:'prepare',analyze:b.analyze,retranscribe:b.retranscribe===true,requireNewBatch:b.analyze&&b.retranscribe===true,calendarSync:b.calendarSync===true,regenerate:b.regenerate===true,preferences,updatedAt:stamp()};
    const next=await o.store.mutate(key,c=>{
      assertSource(c);
      if(c&&processingActive(c)){assertIntent(c);return undefined;}
      if(c&&c.run!==existing?.run)throw new ProcessingError(409,'Die Verarbeitung wurde inzwischen an anderer Stelle geändert. Öffne das Meeting erneut aus der Übersicht.',true);
      // Same-revision retries retain paid/result checkpoints and immutable run.
      return same&&c?.run===existing.run?{...c,state:'queued',message:messages.queued,error:undefined,failures:0,waitingSince:undefined,seq:c.seq+1,lease:undefined,leaseUntil:undefined,updatedAt:stamp()}:fresh;
    },meta);
    if(!next)throw new ProcessingError(503,'CheatMeet konnte den Start der Verarbeitung nicht speichern. Bitte später erneut versuchen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    await send(next);res.status(202).json({job:publicJob(next)});
  }catch(e){fail(res,e);}});
  return router;
}
