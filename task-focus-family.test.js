const test=require('node:test');
const assert=require('node:assert/strict');
const Model=require('./public/js/task-model');
const row=(id,properties={},date='2026-12-04')=>({id,type:'block',date,properties:{title:id,type:'task',...properties}});
test('focus family resolves legacy aliases within the source date using canonical IDs',()=>{
  const rows=[row('parent',{local_id:'same'}),row('other-date',{local_id:'same'},'2026-12-03'),row('child',{subtaskOf:'same'}),row('sibling',{subtaskOf:'same'}),row('rider',{wrapId:'same'})];
  const family=Model.focusFamily(rows,'child');
  assert.equal(family.owner.id,'parent');
  assert.equal(family.current.id,'child');
  assert.deepEqual(family.children.map(task=>task.id),['child','sibling']);
  assert.equal(family.unavailable,false);
});
test('missing or ambiguous parents never promote a child into an editable parent',()=>{
  for(const rows of [[row('child',{subtaskOf:'missing'})],[row('a',{local_id:'duplicate'}),row('b',{local_id:'duplicate'}),row('child',{subtaskOf:'duplicate'})]]){
    const family=Model.focusFamily(rows,'child');
    assert.equal(family.unavailable,true);assert.deepEqual(family.children,[]);
  }
});
test('completed steps remain visible, deleted steps vanish, and closed tasks cannot focus',()=>{
  const rows=[row('parent'),row('done',{subtaskOf:'parent',status:'done'}),row('open',{subtaskOf:'parent'}),row('archived',{subtaskOf:'parent',status:'archived'}),{...row('deleted',{subtaskOf:'parent'}),deleted_at:'2026-12-04'}];
  const family=Model.focusFamily(rows,'parent');
  assert.deepEqual(family.children.map(task=>task.id),['done','open']);
  assert.equal(family.open(family.children[0]),false);
  assert.equal(family.open(family.children[1]),true);
  for(const status of ['archived','completed','cancelled','deleted'])assert.equal(family.open({status}),false);
});
test('nested and dateless tasks return to their immediate parent without mutating rows',()=>{
  const rows=[row('root',{},null),row('step',{subtaskOf:'root'},null),row('deep',{subtaskOf:'step'},null)];
  const before=structuredClone(rows);
  const family=Model.focusFamily(rows,'deep');
  assert.equal(family.owner.id,'step');assert.deepEqual(family.children.map(t=>t.id),['deep']);
  assert.deepEqual(rows,before);assert.equal(Model.focusFamily(rows,'missing'),null);
});
