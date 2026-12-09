'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { review, release, resolveSpeakers } = require('../lib/crm/speaker-review');
test('speaker gate validates complete current mapping and preserves turn attribution', () => {
 const payload={data:{content:[{speakerIndex:0,speaker:'Speaker 1',text:'First'},{speakerIndex:2,text:'Second'},{speakerIndex:0,speaker:'Changed label',text:'Again'}]}};
 const r=review(payload,''); assert.equal(r.speakers.length,2);
 for(const f of [undefined,{}, {revision:'stale',names:['Douglas','Alex']}, {revision:r.revision,names:['Douglas']}, {revision:r.revision,names:['Douglas','']}, {revision:r.revision,names:['Douglas','Speaker 2']}, {revision:r.revision,names:['Douglas',{}]}]) assert.throws(()=>release(r,f),{status:400});
 assert.equal(release(r,{revision:r.revision,names:['Douglas','Alex']}).text,'Douglas: First\n\nAlex: Second\n\nDouglas: Again');
 assert.equal(review({data:{content:[{speaker:'Alex',text:'Hello'},{text:'Missing'}]}},'').speakers.length,0);
 for(const text of ['Unlabelled evidence','', 'Preamble\nAlex: Hello']) assert.throws(()=>release(review({},text),{names:['Douglas']}));
 const strings=review({data:{content:[{speaker:'Alex',text:'One'},{speaker:'Douglas',text:'Two'}]}},'');
 assert.equal(strings.speakers.length,2);
 assert.equal(release(strings,{revision:strings.revision,names:['Alex','Douglas']}).mapping[1].key,'label:Douglas');
 const plain=review({},'Alex: Hello\ncontinued\nSpeaker 2: Yes');
 assert.equal(release(plain,{revision:plain.revision,names:['Alex','Douglas']}).text,'Alex: Hello\n    continued\n\nDouglas: Yes');
});

test('every long fragment repeats confirmed identity and continuation lines stay quoted', () => {
 const r=review({data:{content:[{speakerIndex:0,text:'word '.repeat(9000)+'\nDouglas: quoted words'},{speakerIndex:1,text:'Fine'}]}},'');
 const result=release(r,{revision:r.revision,names:['Alex','Bea']});
 assert.ok(result.parts.length>2);
 for (const part of result.parts) { assert.ok(part.length<=20000); assert.match(part,/^(Alex|Bea): /); }
 assert.ok(result.text.includes('\n    Douglas: quoted words'));
});

test('a terminal lone surrogate is consumed without hanging', () => {
 const r=review({data:{content:[{speakerIndex:0,text:'abc\uD83D'}]}},'');
 assert.equal(release(r,{revision:r.revision,names:['Alex']}).text,'Alex: abc\uD83D');
});

test('resolveSpeakers matches self, CRM people, linked emails and attendees; only genuine unknowns ask Who is', () => {
 const payload = {
   data: {
     meeting: {
       speakers: [
         { index: 0, email: 'douglas@mclellan.scot' },
         { index: 1 },
         { index: 2, email: 'sarah@example.invalid' },
         { index: 3 },
         { index: 4 },
         { index: 5 },
         { index: 6 },
         { index: 7, email: 'unknown@noemail.krisp.ai' },
       ],
     },
     content: [
       { speaker: 'Speaker 0', speakerIndex: 0, text: 'Self by linked email.' },
       { speaker: 'Douglas McLellan', speakerIndex: 1, text: 'East Coast Douglas.' },
       { speaker: 'Speaker 2', speakerIndex: 2, text: 'Linked Krisp speaker email.' },
       { speaker: 'Egan, Sarah (IT)', speakerIndex: 3, text: 'Directory format.' },
       { speaker: 'Sal', speakerIndex: 4, text: 'Alias match.' },
       { speaker: 'Ruth Power', speakerIndex: 5, text: 'Named but not in CRM.' },
       { speaker: 'Speaker 6', speakerIndex: 6, text: 'Genuine unknown.' },
       { speakerIndex: 7, text: 'Noemail placeholder stays unknown.' },
     ],
   },
 };
 const rev = review(payload, '');
 const people = [
   { id: 'p1', name: 'Sarah Egan', space: 'work' },
   { id: 'p2', name: 'Sarah Murphy', space: 'personal' },
 ];
 const aliases = [{ person_id: 'p1', alias_norm: 'sal' }];
 const resolved = resolveSpeakers(rev, {
   payload,
   people,
   aliases,
   selfNames: ['douglas', 'douglas mclellan', 'dougie'],
   isSelfEmail: e => e === 'douglas@mclellan.scot',
   personForEmail: e => (e === 'sarah@example.invalid' ? people[0] : null),
 });
 assert.deepEqual(resolved.map(s => [s.label, s.resolved, s.via, s.needsName]), [
   ['Speaker 0', 'Douglas McLellan', 'self', false],
   ['Douglas McLellan', 'Douglas McLellan', 'self', false],
   ['Speaker 2', 'Sarah Egan', 'email', false],
   ['Egan, Sarah (IT)', 'Sarah Egan', 'person', false],
   ['Sal', 'Sarah Egan', 'person', false],
   ['Ruth Power', 'Ruth Power', 'label', false],
   ['Speaker 6', '', null, true],
   ['Speaker 7', '', null, true],
 ]);

 // Ambiguous first name fails closed without guessing, then disambiguates when on the calendar invite.
 const firstOnly = review({ data: { content: [{ speaker: 'Sarah', text: 'Hello' }, { speaker: 'McLellan, Douglas (IT)', text: 'Hi' }] } }, '');
 const ambig = resolveSpeakers(firstOnly, { people, selfNames: ['douglas', 'douglas mclellan'] });
 assert.deepEqual(ambig.map(s => [s.resolved, s.via, s.needsName]), [
   ['Sarah', 'label', false],
   ['Douglas McLellan', 'self', false],
 ]);
 const byEvent = resolveSpeakers(firstOnly, {
   people,
   selfNames: ['douglas', 'douglas mclellan'],
   event: { space: 'personal', attendees: JSON.stringify([{ name: 'Sarah Murphy', email: 'sm@example.invalid' }]) },
 });
 assert.equal(byEvent[0].resolved, 'Sarah Murphy');
 assert.equal(byEvent[0].via, 'attendee');
});

test('release accepts speakerKeys in any DOM order and rejects tampered keys', () => {
 const rev = review({ data: { content: [
   { speaker: 'Douglas McLellan', speakerIndex: 0, text: 'First turn.' },
   { speaker: 'Speaker 1', speakerIndex: 1, text: 'Unknown turn.' },
   { speaker: 'Sarah Egan', speakerIndex: 2, text: 'Third turn.' },
 ] } }, '');
 // Unknown rendered first, known speakers rendered after in Edit drawer.
 const out = release(rev, {
   revision: rev.revision,
   speakerKeys: ['index:1', 'index:0', 'index:2'],
   names: ['Ruth Power', 'Douglas McLellan', 'Sarah Egan'],
 });
 assert.equal(out.text, 'Douglas McLellan: First turn.\n\nRuth Power: Unknown turn.\n\nSarah Egan: Third turn.');
 for (const badKeys of [
   ['index:0', 'index:0', 'index:2'],
   ['index:0', 'index:1'],
   ['index:0', 'index:1', 'index:99'],
 ]) {
   assert.throws(() => release(rev, { revision: rev.revision, speakerKeys: badKeys, names: ['A', 'B', 'C'] }), { status: 400 });
 }
});
