const test = require('node:test');
const assert = require('node:assert/strict');
const {snapshot, track} = require('../public/static/playback.js');

const route = {
  depot: [0, 0], starts_at: 1430, ends_at: 1480, leg_minutes: [5, 10, 10],
  visits: [
    {kind:'pickup', order:'A', time:1435, point:[0,1]},
    {kind:'delivery', order:'A', time:1465, point:[0,3]},
  ],
};
const paths = [track([[0,0],[0,1]]),track([[0,1],[0,3]]),track([[0,3],[0,0]])];
const at = minute => snapshot(route,paths,minute);

test('midnight, service, waiting and return respect the schedule', () => {
  assert.equal(at(1429).label, 'Scheduled');
  assert.equal(at(1439).picked, 0);
  assert.equal(at(1440).picked, 1);
  assert.deepEqual(at(1445).point, [0,2]);
  assert.equal(at(1450).label, 'Waiting · A');
  assert.equal(at(1465).label, 'Delivering · A');
  assert.equal(at(1469).delivered, 0);
  assert.equal(at(1470).delivered, 1);
  assert.deepEqual(at(1475).point, [0,1.5]);
  assert.equal(at(1480).label, 'Returned');
  assert.deepEqual(at(1480).point, route.depot);
});
test('rewinding is deterministic and never increments deliveries twice', () => {
  const before = JSON.stringify(route);
  assert.deepEqual([1480,1450,1470,1470,1430].map(t=>at(t).delivered), [1,0,1,1,0]);
  assert.equal(JSON.stringify(route),before);
});
test('interpolation follows bends and handles repeated coordinates', () => {
  const curve = track([[0,0],[0,0],[0,1],[1,1]]);
  assert.deepEqual(curve(0.5), [0,1]);
  assert.deepEqual(curve(0.75), [0.5,1]);
  assert.deepEqual(track([[1,1],[1,1]])(0.8),[1,1]);
});
test('legacy plans can interpolate without stored leg timings', () => {
  assert.deepEqual(snapshot({...route, leg_minutes:undefined}, paths,1452.5).point,[0,2]);
});
