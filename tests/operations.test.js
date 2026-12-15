const test=require('node:test');
const assert=require('node:assert/strict');
const {routeStatus}=require('../public/static/operations');
const visits=[
  {kind:'pickup',order:'HUE',priority:'urgent',closes:485},
  {kind:'delivery',order:'HUE',priority:'urgent',closes:520},
  {kind:'delivery',order:'Port',priority:'normal',closes:560},
];
const row={route:{visits,starts_at:480},done:1,last:100,connected:true};
test('GPS age and connection are independent of delivery count',()=>{
  for(const [age,label] of [[30,'Live'],[31,'Stale GPS'],[91,'Offline']]){
    const s=routeStatus(row,490,100+age,'live');
    assert.equal(s.online,age<=30);
    assert.ok(s.signal.startsWith(label));
    assert.equal(s.count,0);
  }
  assert.equal(routeStatus({...row,connected:false},490,105,'live').online,false);
});
test('Unconfirmed urgent window, missed deadline and completion',()=>{
  assert.equal(routeStatus(row,504,110,'live').issues.length,0);
  assert.match(routeStatus(row,505,110,'live').issues[0],/Urgent/);
  assert.match(routeStatus(row,521,110,'live').issues[0],/unconfirmed/);
  const s=routeStatus({...row,done:3},590,550,'live');
  assert.deepEqual([s.urgentDone,s.count,s.complete,s.issues.length],[1,2,true,0]);
});
test('No pre-departure GPS alarm or plan-only delivery claims',()=>{
  assert.equal(routeStatus({...row,last:0},460,500,'live').issues.length,0);
  assert.equal(routeStatus(row,800,500,'plan').issues.length,0);
});
