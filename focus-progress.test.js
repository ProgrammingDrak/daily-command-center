const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('./public/js/focus-progress.js');
const P = require('./public/js/progress-actual.js');
const projection = require('./public/js/actual-projection.js');
const policy = require('./public/js/work-checkin-policy.js');
const span = (id, startMin, endMin, extra = {}) => ({ id, title: id, startMin, endMin, ...extra });

test('the activity span begins and ends at evidence or plans, never working-hour defaults', () => {
  const result = F.model([span('plan', 600, 660)], { segments: [span('actual', 450, 480)] }, [], null);
  assert.deepEqual(result.range, { start: 450, end: 660, total: 210 });
  assert.deepEqual(F.model([], { segments: [] }, [], null).range, null);
  assert.deepEqual(F.model([], { segments: [span('actual', 450, 480)] }, [], null).range,
    { start: 450, end: 480, total: 30 });
});

test('plans overlay actual evidence without moving or shortening any interval', () => {
  const plans = [span('overlap', 540, 630), span('adjacent', 630, 660)];
  const actual = [span('tracked', 570, 630)];
  const result = F.model(plans, { segments: actual }, [], 600);
  assert.equal(result.planned[0].overlaps, true);
  assert.equal(result.planned[1].overlaps, false);
  assert.deepEqual(result.planned.map(s => [s.startMin, s.endMin]), [[540, 630], [630, 660]]);
  assert.deepEqual(result.actual, actual);
  assert.equal(result.current.id, 'tracked');
  assert.equal(result.trackedMin, 60);
  assert.equal(plans[0].overlaps, undefined, 'input records remain untouched');
});

test('completed plans do not create tracked evidence; missing starts never create midnight activity', () => {
  const result = F.model([span('done', 600, 630, { done: true }), span('untimed', null, 660),
    span('invalid', 600, 600), span('nan', NaN, 700)], { unplacedMin: 90 }, [], null);
  assert.equal(result.actual.length, 0);
  assert.equal(result.trackedMin, 0);
  assert.equal(result.planned.length, 1);
  assert.equal(result.planned[0].overlaps, false);
  assert.equal(result.range.start, 600);
});

test('rulers use real time-block boundaries while clipping names to the activity domain', () => {
  const blocks = [span('morning', 390, 540, { name: 'Morning' }), span('work', 540, 1050, { name: 'Work' }), span('late', 1050, 1140)];
  const result = F.model([span('plan', 480, 900)], {}, blocks, 600);
  assert.deepEqual(result.boundaries, [540]);
  assert.deepEqual(result.blocks.map(b => b.id), ['morning', 'work']);
  assert.deepEqual(result.range, { start: 480, end: 900, total: 420 });
});

test('live work takes focus, historical days never pretend to have a current activity', () => {
  const plan = span('plan', 540, 660);
  const live = span('live', 550, 600, { live: true });
  assert.equal(F.model([plan], { segments: [live] }, [], 600).current.id, 'live');
  assert.equal(F.model([plan], { segments: [live] }, [], null).current, null);
});

test('DST fold portions and unpositioned evidence survive the shared projection unchanged', () => {
  const opts = { date: '2026-11-01', zone: 'America/New_York', projection, policy };
  const actual = P.model([{ id: 'fold', date: opts.date, properties: {
    startedAt: '2026-11-01T05:00:00Z', durSec: 7200, taskTitle: 'Night work'
  } }, { id: 'unplaced', date: opts.date, properties: { durSec: 600 } }], [], opts);
  const result = F.model([], actual, [], null);
  assert.equal(result.actual.length, 2);
  assert.equal(result.trackedMin, 120);
  assert.deepEqual(result.range, { start: 60, end: 120, total: 60 });
  assert.equal(actual.unplacedMin, 10);
  assert.match(result.actual[0].clockLabel, /EDT.*EST/);
});
