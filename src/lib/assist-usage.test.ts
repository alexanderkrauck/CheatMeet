import { afterEach, beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ user: null as any }));
vi.mock('./firebase', () => ({ auth: { get currentUser() { return f.user; } } }));
import { askMeeting, headline, meetingContext, meetingInsights } from './assist';
beforeEach(() => {
  f.user = { uid: 'alice', getIdToken: async () => 'identity' };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ answer: 'Answer' })));
});
afterEach(() => vi.unstubAllGlobals());
it('binds assistant requests to their meeting and provider namespace', async () => {
  await askMeeting({question:'Question',transcript:'Transcript'}, {meetingId:'meeting',storage:'microsoft'});
  await meetingInsights({transcript:'Transcript'}, {meetingId:'meeting',storage:'microsoft'});
  for (const [,init] of vi.mocked(fetch).mock.calls) {
    expect(init?.headers).toMatchObject({'X-CheatMeet-Meeting-ID':'meeting','X-CheatMeet-Storage':'microsoft'});
    expect(JSON.parse(init?.body as string).owner).toBeUndefined();
  }
});
it('does not dispatch an old meeting request after the signed-in account changes during token lookup', async () => {
  f.user.getIdToken = async () => { f.user = {uid:'bob',getIdToken:async()=> 'other'}; return 'identity'; };
  await expect(askMeeting({question:'Question',transcript:'Transcript'},{meetingId:'meeting',storage:'google'})).rejects.toThrow(/Konto.*geändert/);
  expect(fetch).not.toHaveBeenCalled();
});
it('uploads only the recent part of a long meeting and returns where the answer comes from', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ answer: 'Antwort', basis: 'general', extra: 'ignored' }));
  const answer = await askMeeting({question:'Was heißt EBITDA?',transcript:'früh '.repeat(5000)+'zuletzt gesagt',thread:[{question:'A',answer:'B'}]});
  expect(answer).toEqual({answer:'Antwort',basis:'general'});
  const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string);
  expect(body.transcript).toHaveLength(12000);
  expect(body.transcript.endsWith('zuletzt gesagt')).toBe(true);
  expect(body.thread).toEqual([{question:'A',answer:'B'}]);
});
it('tells the assistant which voice is the user from the labels of the live transcript', () => {
  const speech = (turns: {speaker:string;id:string}[], names: Record<string,string> = {}) =>
    ({provider:'assemblyai' as const,phase:'live' as const,languages:['de'],speakerNames:names,turns:turns.map(t=>({...t,startMs:0,endMs:1,text:'x',final:true}))});
  // One confirmed person on the microphone carries the user's name, even after a rename.
  expect(meetingContext(speech([{speaker:'mic:single',id:'mic:0:1:0'}],{'mic:single':'Alex K.'}),' Budgetrunde ','Alexander'))
    .toEqual({title:'Budgetrunde',me:'Alex K.',mic:'self'});
  expect(meetingContext(speech([{speaker:'mic:0:A',id:'mic:0:1:0'},{speaker:'system:0:A',id:'system:0:1:0'}]),'','Alexander'))
    .toEqual({me:'Alexander',mic:'device'});
  // Without a name there is nobody to attribute anything to.
  expect(meetingContext(speech([{speaker:'mic:0:A',id:'mic:0:1:0'}]),undefined,'Ich')).toEqual({mic:'room'});
  expect(meetingContext(undefined,undefined,'Alexander')).toEqual({me:'Alexander',mic:'room'});
  // Recorded system audio counts from the start, before a remote voice was transcribed.
  expect(meetingContext(speech([{speaker:'mic:0:A',id:'mic:0:1:0'}]),undefined,'Alexander',['mic','system'])).toEqual({me:'Alexander',mic:'device'});
});
it('puts the newest suggestion above the panes, else the newest question', () => {
  const notes = {prompts:['älter','neuer'],questions:['erste','letzte'],actions:[],decisions:[],terms:[]};
  expect(headline(notes)).toBe('neuer');
  expect(headline({...notes,prompts:[]})).toBe('letzte');
  expect(headline({...notes,prompts:[],questions:[]})).toBe('');
});
