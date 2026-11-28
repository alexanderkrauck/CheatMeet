import { Readable } from 'node:stream';
import { createBatchTranscriptionService } from '../server/transcription';
import { submissionKey, type Submission, type SubmissionStore } from '../server/transcriptionStore';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createProcessingRouter, type ProcessingJob, type ProcessingOptions } from '../server/processing';
import { memoryDocStore } from '../server/mcp/docStore';
import type { ReportData } from '../src/types';
import { processingSourceKey } from '../shared/processing';

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); }))); });
const report: ReportData = { id:'meeting-1', date:'2026-09-30T10:00:00Z',title:'Mein Meeting',summary:'',transcription:'Das ist der gespeicherte Text.',todos:[],takeaways:[],driveFolderId:'folder',driveReportId:'json' };
async function setup(extra: Partial<ProcessingOptions> = {}) {
  const store = memoryDocStore<ProcessingJob>();
  const queue = vi.fn(async (_task: import('../server/processing').Task, _delay?: number) => {});
  const artifacts = new Map<string, ReportData>();
  const io = {
    load: vi.fn(async () => ({report:structuredClone(report),revision:'source-v1',indexRevision:'index-v1'})),
    readCheckpoint: vi.fn(async (_j: ProcessingJob, name: string) => artifacts.get(name) || null),
    checkpoint: vi.fn(async (_j: ProcessingJob, name: string, value: ReportData) => { artifacts.set(name,structuredClone(value)); }),
    export: vi.fn(async (_j: ProcessingJob, value: ReportData) => value),
    publish: vi.fn(async () => {}),
  };
  const analyze = vi.fn(async (text: string) => ({title:'KI Titel',summary:'Zusammenfassung',transcription:text,todos:[],takeaways:[]}));
  const app = express();
  app.use('/api', createProcessingRouter({enabled:()=>true,store,enqueue:queue,identify:async t=>({uid:t,googleSub:`sub-${t}`}),verifyWorker:async t=>{if(t!=='worker')throw Error('no');},io,analyze,preferences:async()=>'',retranscription:async()=>({state:'available',message:'Ein Durchlauf ist verfügbar.'}),...extra}));
  const server = createServer(app); servers.push(server);
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  const call = async (path: string, body?: unknown, token='alice', microsoft=false) => {
    const res=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',...(microsoft?{'X-CheatMeet-Storage':'microsoft'}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:res.status,body:await res.json().catch(() => ({}))};
  };
  return {store,queue,io,analyze,call,artifacts};
}
it.each(['alice','bob'])('stores only the verified bearer owner label for later worker usage (%s subject)',async sub=>{
  const h=await setup({identify:async()=>({uid:'alice',googleSub:'sub-alice'})});
  const token='qa.'+Buffer.from(JSON.stringify({sub,name:'Verified Alice'})).toString('base64url')+'.synthetic';
  const result=await h.call('/processing/meeting-1',{report,analyze:true,ownerLabel:'Untrusted label',usageOwnerLabel:'Untrusted label'},token);
  expect(result.status).toBe(202);
  const j=await h.store.get((await import('../server/processing')).jobKey('alice',report.id));
  expect((j as any)?.usageOwnerLabel).toBe(sub==='alice'?'Verified Alice':undefined);
  expect(result.body.job.usageOwnerLabel).toBeUndefined();
});

it.each(['microsoft', 'google-folder', 'google-json', 'microsoft-root'] as const)('rejects concurrent distinct %s same-ID sources inside native mutation', async kind => {
  const h = await setup();
  const home = {provider:'microsoft' as const,connectionId:'c',driveId:'d',rootId:'root',rootName:'Meetings',folderId:'f',reportId:'j'};
  const first = kind === 'microsoft-root' ? {...report,driveFolderId:undefined,driveReportId:undefined,home} : report;
  const other = kind === 'microsoft' ? {...report,driveFolderId:undefined,driveReportId:undefined,home}
    : kind === 'microsoft-root' ? {...first,home:{...home,rootId:'other-root'}}
    : {...report,[kind === 'google-folder' ? 'driveFolderId' : 'driveReportId']:'other'};
  let release!: () => void;
  h.io.load.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return {report:first,revision:'source-v1',indexRevision:'index-v1'};
  });
  const pending = h.call('/processing/meeting-1',{report:first,analyze:false},'alice',true);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect((await h.call('/processing/meeting-1',{report:other,analyze:false},'alice',true)).status).toBe(202);
  release();
  expect((await pending).status).toBe(409);
  expect(h.queue).toHaveBeenCalledTimes(1);
});
it.each(['driveFolderId','driveReportId'] as const)('rejects sequential Google reuse with a different %s',async field=>{
  const h=await setup();
  await h.call('/processing/meeting-1',{report,analyze:false});
  expect((await h.call('/processing/meeting-1',{report:{...report,[field]:'other'},analyze:false})).status).toBe(409);
});
it('accepts Microsoft-only homes and hides their jobs from legacy Google-only clients',async()=>{
  const h=await setup({identify:async token=>({uid:token,googleSub:''})});
  const home={provider:'microsoft' as const,connectionId:'ms-account',driveId:'b!drive',rootId:'root',rootName:'Meetings',folderId:'ms-folder',reportId:'ms-json'};
  const ms={...report,driveFolderId:undefined,driveReportId:undefined,home};
  h.io.load.mockResolvedValue({report:ms,revision:'source-v1',indexRevision:'index-v1'});
  expect((await h.call('/processing/meeting-1',{report:ms,analyze:false},'alice',true)).status).toBe(202);
  expect(h.io.load).toHaveBeenCalledWith(expect.objectContaining({owner:'alice',refs:expect.objectContaining({home})}));
  expect((await h.call('/processing')).body.jobs).toEqual([]);
  expect((await h.call('/processing',undefined,'alice',true)).body.jobs).toHaveLength(1);
  expect((await h.call('/processing/meeting-1')).status).toBe(404);
  expect((await h.call('/processing/meeting-1',undefined,'alice',true)).status).toBe(404);
  expect((await h.call('/processing/meeting-1?storage=microsoft',undefined,'alice',true)).status).toBe(200);
  expect((await h.call('/processing/meeting-1',undefined,'bob',true)).status).toBe(404);
});
it('coalesces owner lists while authenticating and filtering every request, with bounded idle caching',async()=>{
  const start=Date.now();let time=start;
  const store=memoryDocStore<ProcessingJob>();
  const query=vi.spyOn(store,'listByOwner');
  const identify=vi.fn(async(token:string)=>{if(token==='revoked')throw Error('revoked');return {uid:token,googleSub:''};});
  const h=await setup({store,identify,now:()=>time});
  const home={provider:'microsoft' as const,connectionId:'c',driveId:'d',rootId:'r',rootName:'Meetings',folderId:'f',reportId:'j'};
  const ms={...report,driveFolderId:undefined,driveReportId:undefined,home};
  h.io.load.mockResolvedValue({report:ms,revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report:ms,analyze:false},'alice',true);
  let release!:()=>void;
  query.mockImplementationOnce(async owner=>{await new Promise<void>(r=>{release=r;});return store.get((await import('../server/processing')).jobKey(owner,report.id)).then(j=>j?[j]:[]);});
  const first=h.call('/processing');
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
  const second=h.call('/processing',undefined,'alice',true);
  await vi.waitFor(()=>expect(identify).toHaveBeenCalledTimes(3));
  release();
  expect((await first).body.jobs).toEqual([]);
  expect((await second).body.jobs).toHaveLength(1);
  expect(query).toHaveBeenCalledTimes(1);
  expect((await h.call('/processing',undefined,'revoked')).status).toBe(401);
  expect((await h.call('/processing',undefined,'bob')).body.jobs).toEqual([]);
  expect(query).toHaveBeenCalledTimes(2);
  time=start+4999;await h.call('/processing');expect(query).toHaveBeenCalledTimes(2);
  time=start+5000;await h.call('/processing');expect(query).toHaveBeenCalledTimes(3);
  // Idle entries survive 60 seconds, and the map cannot retain unlimited owners.
  await h.call('/processing',undefined,'idle');
  time+=59999;await h.call('/processing',undefined,'idle');expect(query).toHaveBeenCalledTimes(4);
  time++;await h.call('/processing',undefined,'idle');expect(query).toHaveBeenCalledTimes(5);
  for(let n=0;n<128;n++)await h.call('/processing',undefined,`owner-${n}`);
  const before=query.mock.calls.length;
  await h.call('/processing',undefined,'idle');expect(query).toHaveBeenCalledTimes(before+1);
});
it('invalidates cached lists on acceptance and every worker transition including done',async()=>{
  const store=memoryDocStore<ProcessingJob>();const query=vi.spyOn(store,'listByOwner');
  const h=await setup({store});
  expect((await h.call('/processing')).body.jobs).toEqual([]);
  await h.call('/processing/meeting-1',{report,analyze:false});
  expect((await h.call('/processing')).body.jobs[0].state).toBe('queued');
  expect(query).toHaveBeenCalledTimes(2);
  for(const state of ['exporting','exporting','done']){
    await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
    expect((await h.call('/processing')).body.jobs[0].state).toBe(state);
  }
  expect(query).toHaveBeenCalledTimes(5);
  await h.call('/processing');expect(query).toHaveBeenCalledTimes(5);
});
it('forgets only owner terminal jobs before deletion, invalidates cached lists and refuses active or foreign work', async () => {
  const h = await setup();
  await h.call('/processing/meeting-1', { report, analyze: false });
  expect((await h.call('/processing/meeting-1/forget', {})).status).toBe(409);
  for (let n = 0; n < 3; n++) await h.call('/processing/worker', h.queue.mock.calls.at(-1)![0], 'worker');
  expect((await h.call('/processing')).body.jobs).toHaveLength(1);
  expect((await h.call('/processing/meeting-1/forget', {}, 'bob')).status).toBe(200);
  expect((await h.call('/processing/meeting-1')).status).toBe(200);
  const before = h.io.checkpoint.mock.calls.length;
  const task = h.queue.mock.calls.at(-1)![0];
  expect((await h.call('/processing/meeting-1/forget', {})).status).toBe(200);
  expect((await h.call('/processing')).body.jobs).toEqual([]);
  expect((await h.call('/processing/meeting-1')).status).toBe(404);
  await h.call('/processing/worker', task, 'worker');
  expect(h.io.checkpoint).toHaveBeenCalledTimes(before);
  expect(h.artifacts.has('exported')).toBe(true); // Keeping archive files is independent.
});

it('constrains terminal lookup and forget to stable source, ignoring consumed audio', async () => {
  const h=await setup();
  await h.call('/processing/meeting-1',{report,analyze:false});
  for(let n=0;n<3;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  const sibling={...report,driveFolderId:'sibling-folder'};
  const query=(r:ReportData)=>`/processing/meeting-1?source=${encodeURIComponent(processingSourceKey(r))}`;
  expect((await h.call(query(sibling),undefined,'alice',true)).status).toBe(409);
  expect((await h.call('/processing/meeting-1/forget',{source:processingSourceKey(sibling)},'alice',true)).status).toBe(409);
  expect((await h.call(query({...report,rawAudioUrl:undefined}))).status).toBe(200);
  expect((await h.call('/processing/meeting-1/forget',{source:processingSourceKey(report)})).status).toBe(200);
  expect((await h.call(query(report))).status).toBe(404);
});
it.each([false,true])('invalidates changed managed calendar notes before export (changed=%s)',async changed=>{
  const h=await setup();
  const previous={...report,summary:changed?'Alt':'Zusammenfassung',calendarEventId:'event',calendarSyncedAt:'old-success'};
  h.io.load.mockResolvedValue({report:previous,revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report:previous,analyze:true,regenerate:true});
  for(let n=0;n<2;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(h.artifacts.get('analyzed')?.calendarSyncedAt).toBe(changed?undefined:'old-success');
  expect(h.artifacts.get('analyzed')?.calendarEventId).toBe('event');
  h.io.export.mockImplementationOnce(async (_job,value)=>({...value,calendarSyncedAt:'new-success'}));
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(h.artifacts.get('exported')?.calendarSyncedAt).toBe('new-success');
});
it('does not return an exported checkpoint after its job was forgotten mid-read', async () => {
  const h = await setup();
  await h.call('/processing/meeting-1', { report, analyze: false });
  for (let n = 0; n < 3; n++) await h.call('/processing/worker', h.queue.mock.calls.at(-1)![0], 'worker');
  let release!: (value: ReportData) => void;
  h.io.readCheckpoint.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const read = h.call('/processing/meeting-1');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await h.call('/processing/meeting-1/forget', {});
  release(report);
  expect((await read).status).toBe(404);
});

it('rejects browser tokens at worker and never does work on GET',async()=>{
  const h=await setup();await h.call('/processing/meeting-1',{report,analyze:true});
  const task=h.queue.mock.calls[0][0];
  expect((await h.call('/processing/worker',task,'alice')).status).toBe(401);
  await h.call('/processing/meeting-1');await h.call('/processing');
  expect(h.analyze).not.toHaveBeenCalled();expect(h.io.checkpoint).not.toHaveBeenCalled();
});
it('serializes duplicate dispatch and ignores an old run after new revision',async()=>{
  const h=await setup();await h.call('/processing/meeting-1',{report,analyze:true});
  const task=h.queue.mock.calls[0][0];
  const results=await Promise.all([h.call('/processing/worker',task,'worker'),h.call('/processing/worker',task,'worker')]);
  expect(results.some(r=>r.status===200)).toBe(true);
  expect(h.io.checkpoint).toHaveBeenCalledTimes(1);
  for(let n=0;n<3;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  h.io.load.mockResolvedValue({report:{...report,transcription:'Neue Revision'},revision:'new',indexRevision:'new'});
  await h.call('/processing/meeting-1',{report,analyze:true});
  const current=h.queue.mock.calls.at(-1)![0];
  expect(current.run).not.toBe(task.run);
  await h.call('/processing/worker',task,'worker');
  expect(h.queue.mock.calls.at(-1)![0]).toEqual(current);
});
it('retries transient errors with bounds and does not repeat a Drive analysis checkpoint',async()=>{
  const h=await setup();await h.call('/processing/meeting-1',{report,analyze:true});
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  h.analyze.mockRejectedValueOnce(Object.assign(Error('private-provider-detail'),{status:429}));
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('analyzing');
  expect(JSON.stringify((await h.call('/processing/meeting-1')).body)).not.toContain('private-provider-detail');
  expect(h.queue.mock.calls.at(-1)![1]).toBeGreaterThan(0);
  h.artifacts.set('analyzed',{...report,summary:'Already durable'});
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(h.analyze).toHaveBeenCalledTimes(1);
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('exporting');
});
it('leaves a persisted acceptance retryable if enqueue fails before acknowledgment',async()=>{
  const h=await setup();h.queue.mockRejectedValueOnce(Error('network'));
  expect((await h.call('/processing/meeting-1',{report,analyze:true})).status).toBe(503);
  const run=h.queue.mock.calls[0][0].run;
  expect((await h.call('/processing/meeting-1',{report,analyze:true})).status).toBe(202);
  expect(h.queue.mock.calls[1][0].run).toBe(run);
});
it('can explicitly analyze a previously save-only job without performing ASR while saving',async()=>{
  const batch=vi.fn(async()=>null);const h=await setup({batch});
  await h.call('/processing/meeting-1',{report,analyze:false,retranscribe:true});
  for(let n=0;n<3;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('done');
  expect(batch).not.toHaveBeenCalled();expect(h.analyze).not.toHaveBeenCalled();
  await h.call('/processing/meeting-1',{report,analyze:true});
  for(let n=0;n<4;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(h.analyze).toHaveBeenCalledTimes(1);
});
it('accepts durable text-only processing, checkpoints each step and hydrates final report owner-only',async()=>{
  const h=await setup();
  const accepted=await h.call('/processing/meeting-1',{report:{...report,transcription:'UNTRUSTED'},analyze:true});
  expect(accepted.status).toBe(202);
  expect(accepted.body.job.state).toBe('queued');
  expect(h.queue).toHaveBeenCalledTimes(1);
  for(let n=0;n<5;n++) {
    const task=h.queue.mock.calls.at(-1)![0];
    expect((await h.call('/processing/worker',task,'worker')).status).toBe(200);
    if((await h.call('/processing/meeting-1')).body.job.state==='done') break;
  }
  expect(h.analyze).toHaveBeenCalledWith(report.transcription,'',expect.objectContaining({owner:'alice',reportId:report.id,refs:expect.objectContaining({id:report.id})}));
  const final=await h.call('/processing/meeting-1');
  expect(final.body.job.state).toBe('done');
  expect(final.body.report.summary).toBe('Zusammenfassung');
  expect(final.body.report.title).toBe('Mein Meeting');
  expect((await h.call('/processing/meeting-1',undefined,'bob')).status).toBe(404);
  expect((await h.call('/processing',undefined,'bob')).body.jobs).toEqual([]);
  expect(JSON.stringify(await h.store.listByOwner('alice'))).not.toContain(report.transcription);
  expect(JSON.stringify(final.body.job)).not.toContain('sub-alice');
});

it('never submits another batch pass after an uncertain paid POST even when processing is resumed',async()=>{
  const docs=new Map<string,Submission>();
  const store:SubmissionStore={get:async k=>docs.get(k)||null,set:async(k,v)=>{docs.set(k,v);},reserve:async(k,v)=>{if(docs.has(k))return false;docs.set(k,v);return true;},retry:async(k,v)=>{if(docs.get(k)?.state!=='retryable')return false;docs.set(k,v);return true;}};
  let submissions=0;
  const provider=vi.fn(async(url:any)=>{
    if(String(url).endsWith('/upload'))return new Response(JSON.stringify({upload_url:'provider-private-upload'}));
    submissions++;throw Error('socket lost after provider accepted');
  });
  const service=createBatchTranscriptionService({store,apiKey:'test-key',fetchImpl:provider as any});
  const batch=async(j:ProcessingJob,r:ReportData)=>{
    const found=await service.poll(j.owner,r.id);
    if(found.state==='completed')return found.speech;
    if(found.state==='retryable')await service.start(j.owner,r.id,['de'],Readable.from(['audio']));
    return null;
  };
  const h=await setup({batch});
  h.io.load.mockResolvedValue({report:{...report,transcription:'',transcriptionOrigin:'import'},revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report,analyze:true});
  for(let n=0;n<2;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('blocked');
  expect(docs.get(submissionKey('alice','meeting-1:final'))?.state).toBe('reserved');
  await h.call('/processing/meeting-1',{report,analyze:true});
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(submissions).toBe(1);expect(h.analyze).not.toHaveBeenCalled();
});
it('recovers the archived speech document when its derived transcript string is missing',async()=>{
  const h=await setup();h.io.load.mockResolvedValue({report:{...report,transcription:'',speech:{provider:'assemblyai',phase:'final',languages:['de'],turns:[{id:'batch:0',speaker:'batch:A',text:'Gesicherte Worte',startMs:0,endMs:1000,final:true}],speakerNames:{},speakerReview:'skipped'}},revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report,analyze:true});
  for(let n=0;n<2;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(h.analyze).toHaveBeenCalledWith(expect.stringContaining('Gesicherte Worte'),'',expect.objectContaining({owner:'alice',reportId:report.id}));
});
it('uses existing imported text for recovery instead of spending another batch pass',async()=>{
  const batch=vi.fn(async()=>null);const h=await setup({batch});
  h.io.load.mockResolvedValue({report:{...report,transcriptionOrigin:'import'},revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report,analyze:true});
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(batch).not.toHaveBeenCalled();
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('analyzing');
});
it('summarizes speaker-ambiguous retranscription without requiring names or another paid pass',async()=>{
  const speech={provider:'assemblyai' as const,phase:'final' as const,languages:['de'],turns:[{id:'batch:0',speaker:'batch:A',text:'Neue Worte',startMs:0,endMs:1000,final:true}],speakerNames:{}};
  const batch=vi.fn(async()=>speech);const h=await setup({batch});
  h.io.load.mockResolvedValue({report:{...report,rawAudioUrl:'audio',transcriptionOrigin:'live',speech:{...speech,phase:'live',turns:[]}},revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report,analyze:true,retranscribe:true});
  for(let n=0;n<4;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  const result=(await h.call('/processing/meeting-1')).body;
  expect(result.job.state).toBe('done');
  expect(result.report.speech.speakerReview).toBe('pending');
  expect(result.report.summary).toBe('Zusammenfassung');
  expect(h.analyze).toHaveBeenCalledWith(expect.stringContaining('Neue Worte'),'',expect.objectContaining({owner:'alice',reportId:report.id}));
  expect(batch).toHaveBeenCalledTimes(1);
});
it('bounds transient failures, blocks invalid grants and accepts explicit same-run recovery',async()=>{
  const h=await setup();await h.call('/processing/meeting-1',{report,analyze:true});
  h.io.load.mockRejectedValueOnce(new (await import('../server/processing')).ProcessingError(401,'Bitte Google erneut verbinden.',true));
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  const stopped=(await h.call('/processing/meeting-1')).body.job;
  expect(stopped.state).toBe('blocked');
  const old=h.queue.mock.calls.at(-1)![0];
  await h.call('/processing/meeting-1',{report,analyze:true});
  expect(h.queue.mock.calls.at(-1)![0].run).toBe(old.run);
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  h.analyze.mockRejectedValue(Error('offline'));
  for(let n=0;n<8;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('error');
  expect(h.analyze).toHaveBeenCalledTimes(8);
});
it('does not rerun a completed job when Drive now contains its exported revision',async()=>{
  const h=await setup();await h.call('/processing/meeting-1',{report,analyze:true});
  for(let n=0;n<4;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  const done=(await h.call('/processing/meeting-1')).body.report;
  h.io.load.mockResolvedValue({report:done,revision:'exported-v2',indexRevision:'index-v2'});
  const before=h.queue.mock.calls.length;
  expect((await h.call('/processing/meeting-1',{report,analyze:true})).body.job.state).toBe('done');
  expect(h.queue).toHaveBeenCalledTimes(before);
});
it('regenerates an edited report only when explicitly requested, otherwise preserves its summary',async()=>{
  for(const regenerate of [false,true]){
    const h=await setup();
    h.io.load.mockResolvedValue({report:{...report,summary:'Bestehende Zusammenfassung',summaryNeedsRefresh:true},revision:'edited-v2',indexRevision:'index-v2'});
    await h.call('/processing/meeting-1',{report,analyze:true,regenerate});
    for(let n=0;n<4;n++)await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
    expect(h.analyze).toHaveBeenCalledTimes(regenerate?1:0);
    expect((await h.call('/processing/meeting-1')).body.report.summaryNeedsRefresh).toBe(!regenerate);
    expect((await h.call('/processing/meeting-1')).body.report.summary).toBe(regenerate?'Zusammenfassung':'Bestehende Zusammenfassung');
  }
});
it('defaults omitted preferences from the server, but respects an explicit empty override',async()=>{
  const preferences=vi.fn(async()=> 'Server-Präferenz');
  const h=await setup({preferences});
  await h.call('/processing/meeting-1',{report,analyze:true});
  expect(preferences).toHaveBeenCalledWith('alice');
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(h.analyze).toHaveBeenCalledWith(report.transcription,'Server-Präferenz',expect.objectContaining({owner:'alice',reportId:report.id}));
});
it('preserves reviewed final import speech without reading the paid batch job again',async()=>{
  const batch=vi.fn(async()=>null);const h=await setup({batch});
  h.io.load.mockResolvedValue({report:{...report,transcriptionOrigin:'import',speech:{provider:'assemblyai',phase:'final',languages:['de'],turns:[],speakerNames:{},speakerReview:'reviewed'}},revision:'source-v1',indexRevision:'index-v1'});
  await h.call('/processing/meeting-1',{report,analyze:true});
  await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');
  expect(batch).not.toHaveBeenCalled();
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('analyzing');
});

// A provider that refuses work (quota, spend cap, overload) must not hand the
// meeting back to the browser: the server keeps it and resumes on its own.
const refusal=(status=429)=>Object.assign(Error(JSON.stringify({error:{code:status,status:'RESOURCE_EXHAUSTED',message:'Your project has exceeded its monthly spending cap.'}})),{name:'ApiError',status});
const analysed={title:'KI Titel',summary:'Zusammenfassung',transcription:report.transcription,todos:[],takeaways:[]};
/** A job at its summary step, with a clock the test moves along the server's own schedule. */
async function atAnalysis(){
  // The store expires jobs against the real clock, so the test clock starts there.
  let time=Date.now();
  const h=await setup({now:()=>time});
  const attempt=async()=>{await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');};
  const state=async()=>(await h.call('/processing/meeting-1')).body.job.state as string;
  const elapse=(seconds:number)=>{time+=seconds*1000;};
  /** Runs the scheduled attempts, each after the delay the server asked for, until the job is no longer shown as running. */
  const untilNotRunning=async()=>{for(let n=0;n<30;n++){await attempt();if(await state()==='error')return;elapse(h.queue.mock.calls.at(-1)![1]||0);}throw Error('still running');};
  await h.call('/processing/meeting-1',{report,analyze:true});
  await attempt();
  return {...h,attempt,state,elapse,untilNotRunning};
}
// 402: the prepaid credit of the provider account is used up. Like a reached
// spend cap it ends when the operator pays, not when the user presses a button.
it.each([402,429,503])('keeps a job the provider refused (%s) and finishes it without a browser once the provider accepts again',async status=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal(status));
  await h.attempt();
  // The first half hour backs off as a running job, exactly like a short outage.
  expect(await h.state()).toBe('analyzing');
  expect(h.queue.mock.calls.at(-1)![1]).toBe(20);
  h.elapse(20);
  await h.untilNotRunning();
  const parked=(await h.call('/processing/meeting-1')).body.job;
  // Then it is no longer shown as running, so the meeting stays editable and deletable.
  expect(parked.state).toBe('error');
  expect(parked.error).toContain('automatisch weiter');
  expect(JSON.stringify(parked)).not.toContain('spending cap');
  expect(h.queue.mock.calls.at(-1)![1]).toBe(3600);
  const refused=h.analyze.mock.calls.length;
  expect(refused).toBe(9);
  h.elapse(3600);await h.attempt();
  expect(h.analyze).toHaveBeenCalledTimes(refused+1);
  expect(await h.state()).toBe('error');
  expect(h.queue.mock.calls.at(-1)![1]).toBe(3600);
  h.analyze.mockResolvedValue(analysed);
  h.elapse(3600);
  for(let n=0;n<3;n++)await h.attempt();
  const done=(await h.call('/processing/meeting-1')).body;
  expect(done.job.state).toBe('done');
  expect(done.job.error).toBeUndefined();
  expect(done.report.summary).toBe('Zusammenfassung');
  expect(h.analyze).toHaveBeenCalledTimes(refused+2);
});
it('stops waiting for a refusing provider after 35 days and still accepts a manual restart',async()=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal());
  await h.untilNotRunning();
  h.elapse(34*86400);await h.attempt();
  expect((await h.call('/processing/meeting-1')).body.job.error).toContain('automatisch weiter');
  const scheduled=h.queue.mock.calls.length;
  h.elapse(86400);await h.attempt();
  const stopped=(await h.call('/processing/meeting-1')).body.job;
  expect(stopped.state).toBe('error');
  expect(stopped.error).toContain('35 Tagen');
  expect(stopped.error).not.toContain('automatisch weiter');
  expect(h.queue).toHaveBeenCalledTimes(scheduled);
  h.analyze.mockResolvedValue(analysed);
  expect((await h.call('/processing/meeting-1',{report,analyze:true})).body.job.state).toBe('queued');
  for(let n=0;n<3;n++)await h.attempt();
  expect(await h.state()).toBe('done');
});
it('restarts a waiting job at once on request and restarts its waiting clock',async()=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal());
  await h.untilNotRunning();
  const run=h.queue.mock.calls.at(-1)![0].run;
  h.elapse(35*86400);
  expect((await h.call('/processing/meeting-1',{report,analyze:true})).body.job.state).toBe('queued');
  expect(h.queue.mock.calls.at(-1)![0].run).toBe(run);
  expect(h.queue.mock.calls.at(-1)![1]).toBeFalsy();
  await h.untilNotRunning();
  expect((await h.call('/processing/meeting-1')).body.job.error).toContain('automatisch weiter');
  expect(h.queue.mock.calls.at(-1)![1]).toBe(3600);
});
it('lets the owner delete a waiting meeting; its scheduled attempt then does nothing',async()=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal());
  await h.untilNotRunning();
  const attempts=h.analyze.mock.calls.length;
  expect((await h.call('/processing/meeting-1/forget',{})).status).toBe(200);
  h.elapse(3600);await h.attempt();
  expect(h.analyze).toHaveBeenCalledTimes(attempts);
});
it('keeps the eight attempts for failures that may have cost a generation, whatever refusals come in between',async()=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal());
  await h.untilNotRunning();
  // The provider answers again, but now times out: resumed as a running job with the normal short retries.
  h.analyze.mockRejectedValueOnce(Error('timeout'));
  h.elapse(3600);await h.attempt();
  expect(await h.state()).toBe('analyzing');
  expect(h.queue.mock.calls.at(-1)![1]).toBe(20);
  for(let n=0;n<6;n++){
    h.analyze.mockRejectedValueOnce(refusal()).mockRejectedValueOnce(Error('timeout'));
    await h.attempt();await h.attempt();
  }
  const scheduled=h.queue.mock.calls.length;
  h.analyze.mockRejectedValueOnce(Error('timeout'));
  await h.attempt();
  const stopped=(await h.call('/processing/meeting-1')).body.job;
  expect(stopped.state).toBe('error');
  expect(stopped.error).not.toContain('automatisch weiter');
  expect(h.queue).toHaveBeenCalledTimes(scheduled);
});
it('logs why the provider refused, but never shows it in the public job',async()=>{
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  try{
    const h=await atAnalysis();
    h.analyze.mockRejectedValueOnce(refusal());
    await h.attempt();
    const logged=warn.mock.calls.map(call=>String(call[0])).find(line=>line.includes('processing_failure'))!;
    expect(JSON.parse(logged)).toMatchObject({status:429,attempt:0,attempts:2,waitedSeconds:0,waiting:false,reason:'RESOURCE_EXHAUSTED: Your project has exceeded its monthly spending cap.'});
    expect(JSON.stringify((await h.call('/processing/meeting-1')).body)).not.toContain('spending cap');
  }finally{warn.mockRestore();}
});
it('names the AI service only when the summary call itself failed',async()=>{
  const failing=(status:number)=>Object.assign(Error('unavailable'),{status});
  const text=async(h:{call:(path:string)=>Promise<{body:any}>})=>(await h.call('/processing/meeting-1')).body.job.error as string;
  const ai=await atAnalysis();
  ai.analyze.mockRejectedValue(refusal());
  await ai.untilNotRunning();
  expect(await text(ai)).toMatch(/^Der KI-Dienst begrenzt gerade Anfragen\. .+ stündlich automatisch weiter/);
  // The archive refuses before the summary is asked for.
  const archive=await atAnalysis();
  archive.io.readCheckpoint.mockRejectedValue(failing(503));
  await archive.untilNotRunning();
  expect(await text(archive)).toMatch(/^Ein Dienst für die Verarbeitung ist gerade nicht verfügbar\. .+ stündlich automatisch weiter/);
  expect(archive.analyze).not.toHaveBeenCalled();
  const missing=await atAnalysis();
  missing.io.readCheckpoint.mockRejectedValue(failing(404));
  await missing.attempt();
  expect(await text(missing)).toBe(`Ein Dienst für die Verarbeitung hat die Anfrage abgelehnt. ${KEPT} Bitte schick ${TELL} (Technisches Detail: Schritt Zusammenfassung, Status 404)`);
  const rejected=await atAnalysis();
  rejected.analyze.mockRejectedValue(failing(400));
  await rejected.attempt();
  expect(await text(rejected)).toBe(`Der KI-Dienst hat die Anfrage abgelehnt. ${KEPT} Bitte schick ${TELL} (Technisches Detail: Schritt Zusammenfassung, Status 400)`);
});
const KEPT='Was bisher gespeichert wurde, bleibt erhalten.';
const TELL='dem Betreiber von CheatMeet einen Screenshot dieser Meldung.';
const GAVE_UP=`Die Verarbeitung wurde nach mehreren Versuchen beendet. ${KEPT} Du kannst es später erneut versuchen. Bleibt das Problem bestehen, schick bitte ${TELL}`;
it.each([
  [402,'Das Guthaben von CheatMeet beim KI-Dienst ist aufgebraucht.'],
  [429,'Der KI-Dienst begrenzt gerade Anfragen.'],
  [503,'Der KI-Dienst ist gerade nicht verfügbar.'],
])('explains why the report is waiting (%s) without telling the user to retry',async(status,cause)=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal(status));
  await h.attempt();
  const waiting=(await h.call('/processing/meeting-1')).body.job;
  expect(waiting.state).toBe('analyzing');
  expect(waiting.message).toBe(`${cause} Neuer Versuch folgt automatisch …`);
  expect(waiting.error).toBe(`${cause} CheatMeet versucht es automatisch erneut. ${KEPT}`);
  h.elapse(20);
  await h.untilNotRunning();
  const parked=(await h.call('/processing/meeting-1')).body.job.error;
  expect(parked).toBe(`${cause} CheatMeet versucht es stündlich automatisch weiter. ${KEPT} ${status===402 ? 'Bitte schick' : 'Bleibt das Problem bestehen, schick bitte'} ${TELL} (Technisches Detail: Schritt Zusammenfassung, Status ${status})`);
  h.elapse(35*86400);await h.attempt();
  const expired=(await h.call('/processing/meeting-1')).body.job.error;
  expect(expired).toBe(`${cause} Nach 35 Tagen ohne Erfolg hat CheatMeet die automatischen Versuche beendet. ${KEPT} Du kannst es später erneut versuchen. Bleibt das Problem bestehen, schick bitte ${TELL} (Technisches Detail: Schritt Zusammenfassung, Status ${status})`);
  for(const shown of [waiting.message,waiting.error,parked,expired])expect(shown).not.toMatch(/Auftrag|Aufträge|Konfiguration|Dienstfehler|spending cap/);
});
it('says that processing gave up after repeated failures, and that it can be started again',async()=>{
  const {ProcessingError}=await import('../server/processing');
  const job=async(h:{call:(path:string)=>Promise<{body:any}>})=>(await h.call('/processing/meeting-1')).body.job;
  const timeouts=await atAnalysis();
  timeouts.analyze.mockRejectedValue(Error('timeout'));
  await timeouts.attempt();
  // The progress headline is what the user sees between attempts.
  expect(await job(timeouts)).toMatchObject({state:'analyzing',message:'Die Zusammenfassung ist noch nicht fertig. Neuer Versuch folgt automatisch …',error:`Ein Schritt hat nicht geklappt. Der Server versucht es automatisch erneut. ${KEPT}`});
  let messageDuringAttempt: string | undefined;
  timeouts.analyze.mockImplementationOnce(async () => {
    messageDuringAttempt=(await job(timeouts)).message;
    throw Error('timeout');
  });
  timeouts.elapse(timeouts.queue.mock.calls.at(-1)![1]!);
  await timeouts.attempt();
  expect(messageDuringAttempt).toBe('Bericht wird erstellt …');
  for(let n=0;n<6;n++)await timeouts.attempt();
  expect(await job(timeouts)).toMatchObject({state:'error',error:`${GAVE_UP} (Technisches Detail: Schritt Zusammenfassung)`});
  // A cause the server names itself keeps its own words; the outcome is added once the attempts are used up.
  const storage=await atAnalysis();
  storage.io.readCheckpoint.mockRejectedValue(new ProcessingError(502,'Drive hat den Upload nicht bestätigt.'));
  await storage.attempt();
  expect(await job(storage)).toMatchObject({state:'analyzing',error:'Drive hat den Upload nicht bestätigt.'});
  for(let n=0;n<7;n++)await storage.attempt();
  expect(await job(storage)).toMatchObject({state:'error',error:`Drive hat den Upload nicht bestätigt. ${GAVE_UP} (Technisches Detail: Schritt Zusammenfassung, Status 502)`});
  // A cause that ends the run at once already says what to do: nothing is added.
  const grant=await atAnalysis();
  grant.io.readCheckpoint.mockRejectedValue(new ProcessingError(401,'Bitte Google erneut verbinden.',true));
  await grant.attempt();
  expect(await job(grant)).toMatchObject({state:'blocked',error:'Bitte Google erneut verbinden.'});
});
it.each([402,429,503])('counts a storage refusal (%s) after a paid analysis against the eight attempts',async status=>{
  const h=await atAnalysis();
  const {ProcessingError}=await import('../server/processing');
  // The summary is generated and billed, then the archive refuses to store it.
  h.io.checkpoint.mockRejectedValue(new ProcessingError(status,'Google-Dienst derzeit nicht verfügbar.'));
  for(let n=0;n<8;n++)await h.attempt();
  const stopped=(await h.call('/processing/meeting-1')).body.job;
  expect(stopped.state).toBe('error');
  expect(stopped.error).not.toContain('automatisch weiter');
  expect(h.analyze).toHaveBeenCalledTimes(8);
  const scheduled=h.queue.mock.calls.length;
  await h.attempt();
  expect(h.analyze).toHaveBeenCalledTimes(8);
  expect(h.queue).toHaveBeenCalledTimes(scheduled);
});
it('does not wait when a 503 means the job cannot continue',async()=>{
  const h=await atAnalysis();
  const {ProcessingError}=await import('../server/processing');
  h.io.load.mockRejectedValueOnce(new ProcessingError(503,'Transkription ist nicht eingerichtet.',true));
  const scheduled=h.queue.mock.calls.length;
  await h.attempt();
  const job=(await h.call('/processing/meeting-1')).body.job;
  expect(job.state).toBe('blocked');
  expect(job.error).not.toContain('automatisch');
  expect(h.queue).toHaveBeenCalledTimes(scheduled);
});
it('ends a waiting job without paying when the meeting was edited meanwhile',async()=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal());
  await h.untilNotRunning();
  const asked=h.analyze.mock.calls.length,scheduled=h.queue.mock.calls.length;
  h.io.load.mockResolvedValue({report:structuredClone(report),revision:'source-v2',indexRevision:'index-v1'});
  h.elapse(3600);await h.attempt();
  expect(await h.state()).toBe('blocked');
  expect(h.analyze).toHaveBeenCalledTimes(asked);
  expect(h.queue).toHaveBeenCalledTimes(scheduled);
});
it('refuses to delete a waiting meeting while its hourly attempt is running',async()=>{
  const h=await atAnalysis();
  h.analyze.mockRejectedValue(refusal());
  await h.untilNotRunning();
  let reject!:(error:unknown)=>void;
  h.analyze.mockImplementationOnce(()=>new Promise<never>((_resolve,fail)=>{reject=fail;}));
  h.elapse(3600);
  const running=h.attempt();
  await vi.waitFor(()=>expect(reject).toBeTypeOf('function'));
  expect((await h.call('/processing/meeting-1/forget',{})).status).toBe(409);
  reject(refusal());await running;
  expect((await h.call('/processing/meeting-1/forget',{})).status).toBe(200);
});
/** A run that paid for the full transcript and then stopped at its summary. */
async function stoppedAfterFullTranscript(){
  const speech={provider:'assemblyai' as const,phase:'final' as const,languages:['de'],turns:[{id:'batch:0',speaker:'batch:A',text:'Der vollständige Text.',startMs:0,endMs:1000,final:true}],speakerNames:{}};
  const batch=vi.fn(async()=>speech);
  const retranscription=vi.fn(async()=>({state:'available' as const,message:'Ein Durchlauf ist verfügbar.'}));
  const h=await setup({batch,retranscription});
  h.io.load.mockResolvedValue({report:{...report,rawAudioUrl:'audio',transcriptionOrigin:'live',speech:{...speech,phase:'live',turns:[]}},revision:'source-v1',indexRevision:'index-v1'});
  const attempt=async()=>{await h.call('/processing/worker',h.queue.mock.calls.at(-1)![0],'worker');};
  await h.call('/processing/meeting-1',{report,analyze:true,retranscribe:true});
  await attempt();
  h.analyze.mockRejectedValue(Error('offline'));
  for(let n=0;n<8;n++)await attempt();
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('error');
  h.analyze.mockResolvedValue(analysed);
  return {...h,attempt,batch,retranscription,run:h.queue.mock.calls.at(-1)![0].run as string};
}
it('continues a stopped run on its paid full transcript when restarted without options',async()=>{
  const h=await stoppedAfterFullTranscript();
  // The restart card of the report page names no transcription option.
  expect((await h.call('/processing/meeting-1',{report,analyze:true,regenerate:false})).status).toBe(202);
  expect(h.queue.mock.calls.at(-1)![0].run).toBe(h.run);
  for(let n=0;n<3;n++)await h.attempt();
  const finished=(await h.call('/processing/meeting-1')).body;
  expect(finished.job.state).toBe('done');
  expect(finished.report.summary).toBe('Zusammenfassung');
  expect(h.batch).toHaveBeenCalledTimes(1);
  expect(h.retranscription).toHaveBeenCalledTimes(1);
  // Eight failed summaries of the stopped run, then exactly one more.
  expect(h.analyze).toHaveBeenCalledTimes(9);
  expect(h.analyze).toHaveBeenLastCalledWith(expect.stringContaining('Der vollständige Text.'),'',expect.objectContaining({reportId:report.id}));
});
it('starts over on the saved text when the restart explicitly declines the full transcript',async()=>{
  const h=await stoppedAfterFullTranscript();
  expect((await h.call('/processing/meeting-1',{report,analyze:true,retranscribe:false})).status).toBe(202);
  expect(h.queue.mock.calls.at(-1)![0].run).not.toBe(h.run);
});
it('does not continue a stopped run whose transcript file is gone or whose meeting was edited',async()=>{
  const gone=await stoppedAfterFullTranscript();
  gone.artifacts.delete('prepared');
  expect((await gone.call('/processing/meeting-1',{report,analyze:true,regenerate:false})).status).toBe(202);
  expect(gone.queue.mock.calls.at(-1)![0].run).not.toBe(gone.run);
  const edited=await stoppedAfterFullTranscript();
  const loaded=await edited.io.load();
  edited.io.load.mockResolvedValue({...loaded,revision:'source-v2'});
  expect((await edited.call('/processing/meeting-1',{report,analyze:true,regenerate:false})).status).toBe(202);
  expect(edited.queue.mock.calls.at(-1)![0].run).not.toBe(edited.run);
});
it('fails the restart instead of starting over when the transcript file cannot be read',async()=>{
  const h=await stoppedAfterFullTranscript();
  const {ProcessingError}=await import('../server/processing');
  const scheduled=h.queue.mock.calls.length;
  // A temporary archive error is not a missing file: nothing may be replaced.
  h.io.readCheckpoint.mockRejectedValueOnce(new ProcessingError(503,'Google-Dienst derzeit nicht verfügbar.'));
  const failed=await h.call('/processing/meeting-1',{report,analyze:true,regenerate:false});
  expect(failed.status).toBe(503);
  expect(failed.body.error).toBe('Google-Dienst derzeit nicht verfügbar.');
  expect(h.queue).toHaveBeenCalledTimes(scheduled);
  expect((await h.call('/processing/meeting-1')).body.job.state).toBe('error');
  // Once the archive answers again the same run continues.
  expect((await h.call('/processing/meeting-1',{report,analyze:true,regenerate:false})).status).toBe(202);
  expect(h.queue.mock.calls.at(-1)![0].run).toBe(h.run);
});
