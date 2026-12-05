// ======== LIST / CALENDAR + ACTUAL ========
// DCC.nav (tabs.js) owns which view is showing. This applies it to #tab-schedule:
// List or Calendar is the view; Actual adds recorded evidence to that view.
// Nothing here replaces a view.
function _schedViewDate(){return (typeof viewDate!=="undefined"&&viewDate)?viewDate:((typeof __state!=="undefined"&&__state&&__state.date)||null);}
// Rebuild a container unless it holds a draft; then wait for focus to leave it.
function _buildUnlessDraft(container,build){
  if(!container||typeof build!=="function")return;
  const nav=window.DCC&&DCC.nav;
  if(nav&&nav.hasDraftIn(container)){
    if(container._draftDeferred)return;
    container._draftDeferred=true;
    const retry=()=>{
      if(nav.hasDraftIn(container))return;
      document.removeEventListener("focusout",retry,true);document.removeEventListener("click",retry,true);
      container._draftDeferred=false;
      setTimeout(build,0);
    };
    document.addEventListener("focusout",retry,true);document.addEventListener("click",retry,true);
    return;
  }
  build();
}
function applyScheduleView(navState,prev){
  const nav=navState||(window.DCC&&DCC.nav?DCC.nav.get():{view:"list",actual:false});
  if(nav.view!=="list"&&nav.view!=="calendar")return;
  schedView=nav.view;
  const timeline=document.getElementById("timeline");if(timeline)timeline.style.display="none";
  const listView=document.getElementById("list-view");
  const calendarView=document.getElementById("calendar-view");
  if(listView)listView.style.display=schedView==="list"?"flex":"none";
  if(calendarView)calendarView.style.display=schedView==="calendar"?"block":"none";
  const viewChanged=!prev||prev.view!==nav.view||prev.page!==nav.page;
  const actualChanged=!prev||prev.actual!==nav.actual;
  const dismiss=document.getElementById("progress-hide-actual-details");
  if(dismiss)dismiss.hidden=!_actualOn();
  if(viewChanged){
    if(typeof buildScheduleDelegated==="function")buildScheduleDelegated();
    if(typeof buildScheduleTriage==="function")buildScheduleTriage();
  }
  if(schedView==="list"&&(viewChanged||actualChanged))_buildUnlessDraft(listView,buildListView);
  if(schedView==="calendar"&&typeof buildItineraryCalendar==="function"){
    // The Actual toggle repaints the layer only, so an open inspector keeps its fields.
    if(viewChanged)_buildUnlessDraft(calendarView,()=>buildItineraryCalendar());
    else if(actualChanged&&window.ItineraryCalendar&&ItineraryCalendar.paintActual)ItineraryCalendar.paintActual();
  }
}
window.applyScheduleView=applyScheduleView;
document.addEventListener("dcc:actual-time-saved",()=>{
  buildProgress();
  if(!_actualOn())return;
  if(schedView==="list"&&typeof render==="function")render("schedule");
  if(schedView==="calendar"&&window.ItineraryCalendar&&ItineraryCalendar.build)ItineraryCalendar.build({keepScroll:true});
});

// ── Actual evidence for the List view ──
// The planned rows of the viewed day, shaped the way actual-projection.js and
// Day Review's matcher read them.
function _actualEvents(){
  const pool=(typeof scheduled!=="undefined"&&Array.isArray(scheduled))?scheduled:[];
  return pool.filter(ev=>ev&&!(typeof isDeleted==="function"&&isDeleted(ev))).map(ev=>({
    id:ev.id,_blockId:ev._blockId||null,title:ev.title||"",start:ev.start||null,end:ev.end||null,
    meetingBlockId:ev.meetingBlockId||ev.block_id||null,source_id:ev.source_id||null,gcal_event_id:ev.gcal_event_id||null,
    actualTimeUnknown:ev.actualTimeUnknown===true,actualMinutesFrom:ev.actualMinutesFrom||null
  }));
}
function actualDayProjection(){
  const A=window.DCC&&DCC.ActualProjection;
  if(!A)return null;
  const date=_schedViewDate();
  const entries=(window.blockStore&&typeof blockStore.getTimeEntries==="function")?blockStore.getTimeEntries(date):[];
  const sessions=(typeof loadSessions==="function")?(loadSessions()||{}):{};
  // Same application time zone as the Calendar layer, never the device zone.
  return A.projectDay(_actualEvents(),entries,{date,sessions,timeZone:A.appTimeZone()});
}
function _actualOn(){const nav=window.DCC&&DCC.nav&&DCC.nav.get();return !!(nav&&nav.page==="tasks"&&nav.view!=="queue"&&nav.actual);}
window.actualDayProjection=actualDayProjection;
function _actualRowHtml(ev,projection){
  const A=window.DCC&&DCC.ActualProjection;
  if(!A||!projection||!projection.byId.has(ev.id))return "";
  const said=A.describeTask(projection.byId.get(ev.id));
  return '<span class="it-actual it-actual--'+said.tone+'" title="Recorded actual time">'+escHtml(said.text)+'</span>'+
    '<button type="button" class="it-actual-edit" data-actual-edit="'+escHtml(ev.id)+'" aria-label="Add or edit actual time for '+escHtml(ev.title||"task")+'">+ time</button>';
}

// Subtask row helpers (subtaskMoveState / moveSubtaskSibling / startSubtaskTitleEdit /
// subtaskActionsHtml / bindSubtaskActions) were retired: subtasks now render as a
// variant of the normal task row, so they inherit its affordances — rename via the
// title/details modal, add-child via the row "+", delete via the trash button, and
// sibling reorder via drag (drag.js _dropAtTargetLevel + saveSubtaskOrder).

// ── Task-row radial: every task-level action fans out from the row's arrow ──
// The task bar owns completion, details, delete, duration, add and work actions.
// Contextual changes remain in the radial, built fresh when it opens.
// Duration presets use a popover on desktop and a bottom sheet on touch/narrow.
function openDurPopover(ev,anchorEl){
  if(isCoarseOrNarrowViewport()){ openDurationSheet(ev,anchorEl); return; }
  document.querySelectorAll(".dur-popover").forEach(p=>p.remove());
  const curMin=dur(ev);
  const pages=[[15,30,45,60,90,120],[150,180,210,240,300,360]];
  let page=pages.findIndex(pg=>pg.includes(curMin));if(page===-1)page=0;
  const pop=document.createElement("div");pop.className="dur-popover";
  function closePop(){
    pop.remove();
    document.removeEventListener("click",onOutside,true);
  }
  function renderPage(){
    pop.innerHTML="";
    const grid=document.createElement("div");grid.className="dur-presets";
    pages[page].forEach(m=>{
      const btn=document.createElement("button");
      btn.type="button";
      btn.className="dur-preset"+(m===curMin?" dur-current":"");
      btn.textContent=ms(m);
      btn.setAttribute("aria-label","Set duration to "+ms(m));
      btn.addEventListener("click",e2=>{e2.stopPropagation();closePop();setDurAbsolute(ev.id,m);});
      grid.appendChild(btn);
    });
    pop.appendChild(grid);
    const nav=document.createElement("div");nav.className="dur-nav";
    const prev=document.createElement("button");prev.type="button";prev.className="dur-nav-btn";prev.innerHTML="&#8592;";prev.setAttribute("aria-label","Previous duration presets");prev.disabled=page===0;
    prev.addEventListener("click",e2=>{e2.stopPropagation();if(page>0){page--;renderPage();}});
    const dots=document.createElement("div");dots.className="dur-nav-dots";
    pages.forEach((_,i)=>{const d=document.createElement("span");d.className="dur-nav-dot"+(i===page?" active":"");dots.appendChild(d);});
    const next=document.createElement("button");next.type="button";next.className="dur-nav-btn";next.innerHTML="&#8594;";next.setAttribute("aria-label","Next duration presets");next.disabled=page===pages.length-1;
    next.addEventListener("click",e2=>{e2.stopPropagation();if(page<pages.length-1){page++;renderPage();}});
    nav.appendChild(prev);nav.appendChild(dots);nav.appendChild(next);
    pop.appendChild(nav);
    // Custom granular duration: any whole-minute value, not snapped to the 15m presets
    const custom=document.createElement("div");custom.className="dur-custom";
    const cInput=document.createElement("input");cInput.type="number";cInput.className="dur-custom-input";
    cInput.min="1";cInput.step="1";cInput.value=String(curMin);cInput.setAttribute("aria-label","Custom minutes");
    const cBtn=document.createElement("button");cBtn.type="button";cBtn.className="dur-custom-btn";cBtn.textContent="Set";
    const applyCustom=()=>{const v=Math.max(1,Math.round(parseInt(cInput.value,10)||0));if(v){closePop();setDurAbsolute(ev.id,v);}};
    cBtn.addEventListener("click",e2=>{e2.stopPropagation();applyCustom();});
    cInput.addEventListener("click",e2=>e2.stopPropagation());
    cInput.addEventListener("keydown",e2=>{e2.stopPropagation();if(e2.key==="Enter"){e2.preventDefault();applyCustom();}});
    custom.appendChild(cInput);custom.appendChild(cBtn);
    pop.appendChild(custom);
  }
  renderPage();
  // Shared anchored-popover positioning (schedule-popover.js); minWidth 0 keeps
  // the compact duration grid at its natural width.
  _positionPopoverNear(anchorEl,pop,{minWidth:0});
  function onOutside(e2){if(!pop.contains(e2.target)&&e2.target!==anchorEl){closePop();}}
  setTimeout(()=>document.addEventListener("click",onOutside,true),0);
}
// The bounty button lives ON the row (not in the radial): it shows on every
// eligible row while the day's self bounty is unplaced; placing it re-renders,
// every button vanishes, and the chosen task glows gold. placeBounty itself
// toasts the finer denials (locked bounty, partner stacking, done task).
function _canPlaceBounty(ev,isDoneRow){
  if(isMeeting(ev)||isDoneRow)return false;
  if(typeof viewMode!=="undefined"&&viewMode==="archive")return false;
  if(typeof hasSelfBounty==="function"&&hasSelfBounty())return false;
  return true;
}
const _bountyBtnSvg='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>';
// One calendar glyph for the whole app (core.js). It used to be spelled out here
// AND in itinerary-card.js, and the catch-up modals now want it too.
const _calSvg=(window.DCC&&window.DCC.icons&&window.DCC.icons.calendar)||"";
const _boltSvg=(window.DCC&&window.DCC.icons&&window.DCC.icons.bolt)||"";
// Open the prep briefing for a meeting. Used by the Prep chip and the radial
// Prep/Recap spoke. The only surface with an INLINE meeting-auto-panel is the
// retired #timeline (display:none; switchToDate still builds it hidden), so a
// stale hidden panel must never divert us onto the inline path -- always open
// the focused, token-styled prep modal, which fetches + renders itself.
function openMeetingPanel(ev,opts){
  if(typeof openPrepModal==="function"){ openPrepModal(ev,opts); return; }
  if(typeof refreshMeetingAutomationPanels==="function")refreshMeetingAutomationPanels(ev.meetingBlockId||ev.id);
}
function openTaskNotes(ev,options){
  if(typeof openAddModal==="function")openAddModal(options?.anchor?.blockId||ev.id,ev.title,options);
  else if(typeof openNotesDrawer==="function")openNotesDrawer(ev.id,ev.title);
}
function bindQuickCompleteControl(button,onQuick,onWithNotes){
  return window.DCC.bindHoldAction(button,onQuick,onWithNotes);
}
// Task-bar controls own duration, add, details, delete and work-session actions.
// The radial contains only contextual changes; calendar blocks keep Prep/Recap.
function buildMeetingRadialItems(ev,trig){
  const started=(typeof now==="function"&&typeof pt==="function")?now()>=pt(ev.start):false;
  return [{icon:started?"📝":"📋",label:started?"Recap":"Prep",onPick:()=>openMeetingPanel(ev,{defaultTab:started?"recap":"prep"})}];
}
// Every task view uses these definitions. Adapters provide source-aware commands,
// never another list of labels, icons, ordering, or radial geometry.
async function settleTaskMenuAction(run,opts){
  try{return await run();}finally{await opts?.onSettled?.();}
}
function taskMenuItem(ev,trig,opts,key,icon,label,run){
  const override=opts&&opts.actions&&opts.actions[key];
  const reason=!override&&opts&&opts.unavailableReason;
  return {id:key,icon,label,disabled:!!reason,title:reason||"",onPick:()=>{
    if(reason)return;
    return settleTaskMenuAction(()=>override?override(trig,ev):run(),opts);
  }};
}
function buildTaskRadialItems(ev,trig,opts){
  opts=opts||{};
  if(typeof isMeeting==="function"&&isMeeting(ev))return buildMeetingRadialItems(ev,trig);
  const items=buildTaskChangeItems(ev,trig,opts);
  if(ev.repeatMode==="scheduled")items.push(taskMenuItem(ev,trig,opts,"repeat-options","↻","Repeat options…",()=>window.openScheduledOccurrenceActions?.(ev)));
  items.push(taskMenuItem(ev,trig,opts,"lock",ev._locked?"🔓":"🔒",ev._locked?"Unlock":"Lock",()=>toggleLock(ev.id,{task:ev})));
  return items;
}
// Nesting still uses its canonical editor on the task's own day.
async function openTaskHierarchyAction(ev,action){
  const row=window.DCCWorkSessions?.blockFor?.(ev);
  if(row?.date&&row.date!==_schedViewDate()&&typeof switchToDate==="function")await switchToDate(row.date);
  if(row&&!row.date&&!window.blockStore?.get?.(row.id))await window.blockStore?.loadGlobals?.();
  return action();
}
function buildTaskChangeItems(ev,trig,opts){
  opts=opts||{};
  const item=(key,icon,label,run)=>taskMenuItem(ev,trig,opts,key,icon,label,run);
  const items=[
    item("subtask","🪜","Subtask…",()=>openTaskHierarchyAction(ev,()=>openMakeSubtaskOf(ev.id,trig))),
    item("priority","≡","Move to Priority Queue",()=>window.DCCWorkingQueue.addTask(ev).catch(error=>DCC.toast(error.message||"Could not add task to queue","error")))
  ];
  if(typeof DCC!=="undefined"&&DCC.TaskModel?.isPendingSweepTriage?.(ev))items.push(item("dismiss-triage","×","Dismiss from Triage",async()=>{
    try {
      const result=await fetch("/api/triage/tasks/"+encodeURIComponent(ev._blockId)+"/dismiss",{method:"POST"});
      if(!result.ok)throw new Error("Could not dismiss this task");
      window.blockStore.acceptWorkRotation([await result.json()]);
      DCC.toast("Dismissed from Triage. Still in All Tasks.");
    }catch(error){DCC.toast(error.message,"error");}
  }));
  if(typeof isNested==="function"&&isNested(ev))items.push(item("promote","⬆","Promote",()=>openTaskHierarchyAction(ev,()=>promoteToTopLevel(ev.id))));
  items.push(
    item("unscheduled","🕒","Remove time",()=>moveTaskToUnplanned(ev.id,{task:ev})),
    {...item("convert","🔄","Convert…",()=>openConvertToRadial(ev,trig,opts)),children:()=>buildConvertToItems(ev,trig,opts).slice(1)},
    item("delegate","↗","Delegate / block",()=>openTaskHierarchyAction(ev,()=>convertTaskToDelegated(ev.id,{task:ev}))),
    item("dependency","🔒","Blocked by task",()=>openTaskHierarchyAction(ev,()=>window.openTaskDependencyModal(ev._blockId||ev.blockId||ev.id))),
    item("repeat","🔁","Repeat",()=>openRepeatResponsibilityFromTask(ev)),
    item("solo","💡","Move to Someday",()=>moveTaskToBacklog(ev.id,{task:ev})),
    item("whenever","🧺",(window.DCC&&DCC.Whenever&&DCC.Whenever.LABEL)||"Whenever",()=>moveTaskToWhenever(ev.id,{task:ev}))
  );
  return items;
}
// Sub-fan: convert this task to another registry type. Lists every type valid
// for conversion (registry-driven, so new types appear here for free) — i.e. the
// non-fixed types (excludes meeting/oneone/break/ooo, and the current type).
function buildConvertToItems(ev,trig,opts){
  const items=[{icon:"←", label:"Back", onPick:()=>openTaskRadial(ev,trig,opts)}];
  const R=window.TaskTypes;
  if(R&&R.TYPES){
    Object.keys(R.TYPES).forEach(t=>{
      if(t===ev.type)return;                 // already this type
      if(R.isFixed(t))return;                // calendar/fixed blocks aren't conversion targets
      const meta=R.get(t);
      items.push({icon:(meta.emoji||_convertIcon(t)), label:"→ "+meta.label,
        onPick:()=>settleTaskMenuAction(()=>convertTaskType(ev.id,t,{task:ev}),opts)});
    });
  }
  return items;
}
function _convertIcon(t){return {task:"📋",triage:"🗂",focus:"🎯",shell:"🐚",wrap:"🎁",habit:"🔁"}[t]||"•";}
function openConvertToRadial(ev,trig,opts){
  openRadialMenu(trig,buildConvertToItems(ev,trig,opts),_TASK_RADIAL_OPTS);
}
// Convert a scheduled task to another type: set the type, re-derive the wrap flag
// (so shell/wrap carry their subtree on drag, per insertTaskNow), persist, and
// re-render — points re-estimate automatically off the registry. Children are
// deliberately KEPT attached through the conversion (never orphaned); when a
// rollup container (shell) loses its rollup, we flag that its bonus no longer
// applies. The shell bonus idempotency key (<date>:<shellId>) is untouched — the
// task id never changes.
async function convertTaskType(id,newType,opts){
  const ev=opts?.task||((typeof scheduled!=="undefined")?scheduled.find(e=>e.id===id):null);
  const R=window.TaskTypes;
  if(!ev||!newType||ev.type===newType||ev._typeConversionPending)return false;
  if(!R||!R.TYPES[newType]||R.isFixed(newType)||R.isFixed(ev.type))return false;
  const store=window.blockStore;
  const block=window.DCCWorkSessions?.blockFor?.(ev)||store&&((ev._blockId&&store.get(ev._blockId))||store.getByType("block").find(b=>b.id===id||(b.properties||{}).local_id===id));
  if(!block){
    if(typeof showToast==="function")showToast("Save this task before changing its type","error");
    return false;
  }
  const currentType=(block.properties||{}).type||ev.type;
  // The server retains private activity types even before the first log. A
  // generic conversion cannot detach that history or claim it became public.
  if(R.rule(currentType,"recordType")){
    ev.type=currentType;ev.publicVisibility="private";
    if(typeof render==="function")render();
    if(typeof showToast==="function")showToast("This private "+R.get(currentType).label.toLowerCase()+" keeps its activity type. Create a separate Task to keep the log.","info");
    return false;
  }
  const kids=(typeof childrenOf==="function")?childrenOf(id,scheduled):[];
  let wasRollup=R.isRollup(currentType);
  ev._typeConversionPending=true;
  try{
    const saved=await enqueueRowPropsWrite(block.id,current=>{
      const persistedType=current.type||ev.type;
      if(R.rule(persistedType,"recordType"))throw new Error("This private "+R.get(persistedType).label.toLowerCase()+" keeps its activity type. Create a separate Task to keep the log.");
      wasRollup=R.isRollup(persistedType);
      return Object.assign({},current,{type:newType,isWrap:!!R.rule(newType,"dragMovesSubtree")},
        R.rule(newType,"recordType")?{publicVisibility:"private"}:{});
    },{_reportSaveStatus:true},{rejectOnError:true});
    if(!saved||!saved.properties)throw new Error("Could not save the task type");
    const actualType=saved.properties.type||"task";
    ev.type=actualType;ev.isWrap=saved.properties.isWrap||undefined;
    ev.publicVisibility=saved.properties.publicVisibility||ev.publicVisibility;
    if(typeof recalcTimes==="function")recalcTimes();
    if(typeof render==="function")render();
    if(saved._savePending){
      if(typeof showToast==="function")showToast("Type change saved locally; waiting to sync","info");
      return false;
    }
    if(actualType!==newType)throw new Error("Task type was kept as "+R.get(actualType).label);
    const nowRollup=R.isRollup(actualType);
    if(nowRollup&&window.PointPlan&&typeof window.PointPlan.ensure==="function")window.PointPlan.ensure(id);
    if(typeof showToast==="function"){
      let msg="Converted to "+R.get(actualType).label;
      if(wasRollup&&!nowRollup&&kids.length)msg+=" — "+kids.length+" item"+(kids.length>1?"s":"")+" kept, rollup bonus off";
      showToast(msg,"success",2400);
    }
    return true;
  }catch(error){
    if(typeof showToast==="function")showToast(error.message||"Could not save the task type","error");
    return false;
  }finally{delete ev._typeConversionPending;}
}
// Carryovers share the menu; only their existing origin-aware Solo writer differs.
function buildCarryoverRadialItems(ev,trig,acts){
  return buildTaskRadialItems(ev,trig,{actions:{solo:()=>acts.backlog()}});
}
const _TASK_RADIAL_OPTS={fullCircle:true,a0:-90,r:140};
function openTaskRadial(ev,trig,opts){
  opts=opts||{};
  const row=window.DCCWorkSessions?.blockFor?.(ev);
  if(row&&window.DCC?.TaskModel?.isTaskRow(row)){
    const anchor=typeof taskAnchorById==="function"?taskAnchorById(row.id)||taskAnchorById(ev.id):null;
    const task=anchor?.ev||window.DCC.TaskModel.fromBlock(row,{deriveEnd:true});
    if(ev.__unf)task.__unf=ev.__unf;
    if(ev.__taskContext)task.__taskContext=ev.__taskContext;
    task._locked=!!row.properties?.locked;
    ev=task;
  }
  const items=opts.carryover?buildCarryoverRadialItems(ev,trig,opts.carryover):buildTaskRadialItems(ev,trig,opts);
  openRadialMenu(trig,items,_TASK_RADIAL_OPTS);
}
window.openTaskRadial=openTaskRadial;
function openTaskChangeRadial(ev,trig){
  openTaskRadial(ev,trig);
}

// ── Section sorting (Unscheduled): Manual (drag), A→Z, or time-of-creation ──
// "manual" is the default so a drag-reorder sticks; A-Z/New are explicit
// re-sorts the user opts into. Dragging a row switches the section back to
// manual (see handleUnscheduledDrop) so a drag always wins over a sort choice.
function _sectionSort(key){ try{return localStorage.getItem("pa-sort-"+key)||"manual"}catch(e){return "manual"} }
function _setSectionSort(key,mode){ try{const m=(mode==="alpha"||mode==="created")?mode:"manual";localStorage.setItem("pa-sort-"+key,m)}catch(e){} }
function _sectionSortIsManual(mode){ return mode!=="alpha"&&mode!=="created"; }
function _applySectionSort(items,mode,getTitle,getCreated){
  const arr=items.slice();
  if(mode==="alpha")arr.sort((a,b)=>String(getTitle(a)||"").localeCompare(String(getTitle(b)||"")));
  else arr.sort((a,b)=>String(getCreated(b)||"").localeCompare(String(getCreated(a)||""))); // newest first
  return arr;
}
// Order the Unscheduled section (untimed today tasks + past-day carryovers) by
// the persisted manual (drag) order. Rows with no saved position sink to the
// end — untimed above carryovers, each newest-created first — so a freshly
// surfaced row lands on top until dragged. Applied per section (untimed today /
// carryovers) against ONE persisted order: the two groups share the array, but
// each sorts only its own members and they render as two headers in a fixed
// sequence, so a position that INTERLEAVES the groups is not representable.
// handleUnscheduledDrop therefore reorders within a group only; a carryover
// dragged at the work list is a schedule-into-today gesture, not a reorder.
function _orderUnscheduled(rows){
  const order=(typeof loadUnscheduledOrder==="function")?loadUnscheduledOrder():[];
  return DCC.TaskQueues.orderUnscheduled(rows,order,_unsCreated);
}
// Current row ids of the Unscheduled drag group in DOM (display) order, as ONE
// persisted order. Triage and Unscheduled rows share that order (both are
// day.unscheduled) and both render in the header pill's drawer now
// (renderTriageInto / renderUnscheduledInto), so read them there: scanning
// #list-view for them would save only the moved row and wipe every other row's
// manual position on the first drag in the drawer.
function _unscheduledRowIds(){
  const ids=[];
  document.querySelectorAll('#unscheduled-list .it-list-item[data-id], #triage-queue-list .it-list-item[data-id]').forEach(n=>ids.push(n.dataset.id));
  return ids;
}
// Creation order for the Unscheduled section. Carryovers now carry a real
// createdAt (TaskModel.fromBlock), so the origin date is only the fallback.
function _unsCreated(ev){return (ev&&(ev.createdAt||(ev.__unf&&ev.__unf.sourceDate)))||"";}
// Resolve a past-day carryover ("Unfinished from …") row by its id. Null when the
// id isn't a carryover.
function _unfRecById(id){
  const carryover=window.DCC&&window.DCC.Carryover;
  const current=carryover&&typeof carryover.get==="function"?carryover.get(id):null;
  if(current)return current;
  if(!_unfinishedCache||!Array.isArray(_unfinishedCache.rows))return null;
  return _unfinishedCache.rows.find(ev=>ev.id===id)||null;
}

// ── C4: the anchor for any row-level action, in EITHER pool ──
//
// A row on screen lives in one of two arrays: `scheduled[]` (this day's plan) or the
// carryover lane's rows (past-day unfinished work). Three affordances — the row "+",
// the details modal, and the bounty — each resolved their target with
// `scheduled.find(...)` alone, so on a carryover row they got null and either bailed or,
// worse, wrote against the VIEWED day. That is why C1 gated all three off carryover rows
// rather than shipping dead buttons.
//
// This is the one resolver they share now. It answers the two questions an action needs:
// WHICH ev, and WHICH DAY does a write belong on. For a carryover that day is its ORIGIN
// date, never today — the same rule the lane's complete/reschedule/backlog actions
// already follow, and the reason a subtask added to a carryover parent does not become
// an orphan on today.
//
// `blockId` is handed out because it matters: the carryover ev's row lives in
// _rangeCache, so every `getByType(...)`/`blockStore.get(...)` search misses it and a
// caller that resolves by local_id silently writes nothing. With the row id there is
// nothing to search for.
function taskAnchorById(id){
  const queueAnchor=window.DCCWorkingQueue?.taskAnchor?.(id);
  if(queueAnchor?.blockId===id)return queueAnchor;
  const ev=(typeof scheduled!=="undefined"&&Array.isArray(scheduled))?scheduled.find(e=>e.id===id):null;
  if(ev){
    const day=(typeof viewDate!=="undefined"&&viewDate)?viewDate:((typeof __state!=="undefined"&&__state)?__state.date:null);
    // Undated Library rows are folded into scheduled[] for the Unscheduled view.
    // Their displayed day is not their canonical task pool.
    return {ev:ev,date:ev._dateless?null:day,blockId:ev._blockId||null,carryover:false};
  }
  const poolEv=(typeof backlog!=="undefined"&&Array.isArray(backlog))?backlog.find(task=>task.id===id&&task.stage==="Whenever"):null;
  if(poolEv){
    const row=typeof _findTaskBlockForDate==='function'?_findTaskBlockForDate(id,null,poolEv):null;
    if(row)poolEv._blockId=row.id;
    return {ev:poolEv,date:null,blockId:poolEv._blockId||null,carryover:false,whenever:true};
  }
  const unf=_unfRecById(id);
  if(unf){
    const u=unf.__unf||{};
    return {ev:unf,date:u.sourceDate||null,blockId:u.sourceId||null,carryover:true};
  }
  const row=window.blockStore?.get?.(id);
  if(row&&!row.deleted_at&&window.DCC?.TaskModel?.isTaskRow(row)){
    const task=window.DCC.TaskModel.fromBlock(row,{deriveEnd:true});
    return {ev:task,date:row.date||null,blockId:row.id,carryover:!!row.date&&row.date!==_schedViewDate(),whenever:!row.date&&row.properties?.stage==="Whenever"};
  }
  return window.DCCWorkingQueue?.taskAnchor?.(id)||null;
}
window.taskAnchorById=taskAnchorById;
// Reorder within the Unscheduled section. Works across both id spaces (untimed
// scheduled[] tasks + carryovers) off the rendered DOM order. Persists the
// unified manual order; keeps scheduled[] coherent only when both ends are
// untimed tasks (carryovers aren't in scheduled[], so their reorder is display-only).
function _reorderUnscheduled(movedId,targetId,after,bothUntimed){
  const cur=_unscheduledRowIds();
  const fi=cur.indexOf(movedId);if(fi>=0)cur.splice(fi,1);
  const ti=cur.indexOf(targetId);
  const idx=ti<0?cur.length:(after?ti+1:ti);
  cur.splice(idx,0,movedId);
  if(typeof saveUnscheduledOrder==="function")saveUnscheduledOrder(cur);
  if(bothUntimed&&typeof _reorderActive==="function")_reorderActive(movedId,targetId,after);
  if(typeof _setSectionSort==="function")_setSectionSort("unscheduled","manual");
  if(typeof saveTaskOrder==="function")saveTaskOrder();
  if(typeof render==="function")render();
}
// Schedule a carryover into TODAY at the drop slot: the shared cross-day true-move
// (DCC.Carryover.moveTo — subtree included, amber "Rescheduled away" marker left on
// the origin day), with the slot seeded from the drop target.
async function _unfScheduleIntoToday(rec,targetEv,after){
  const CO=window.DCC&&window.DCC.Carryover;
  if(!rec||!targetEv||!CO)return;
  const today=(typeof _actualTodayStr==="function")?_actualTodayStr():((__state&&__state.date)||new Date().toISOString().slice(0,10));
  const d=Math.max(1,dur(rec)||30);
  let s=after?pt(targetEv.end):Math.max(0,pt(targetEv.start)-d);
  if(!(s>=0))s=pt(targetEv.start);
  const res=await CO.moveTo(rec,today,{slot:{start:fmt(s),end:fmt(s+d)},pool:_unfRows()});
  if(res)_unfDropRows(res.removed);
  if(typeof render==="function")render();
}
// Drop router for the Unscheduled section, called from dDrop before its
// scheduled[]-only logic. Returns "handled" (done) or "passthrough" (not an
// Unscheduled-row drop → let dDrop's normal path run).
function handleUnscheduledDrop(movedId,targetId,e){
  const movedUnf=_unfRecById(movedId);
  const movedEv=(typeof scheduled!=="undefined")?scheduled.find(x=>x.id===movedId):null;
  const movedUntimed=!!(movedEv&&movedEv.untimed);
  if(!movedUnf&&!movedUntimed)return "passthrough";        // moved isn't an Unscheduled row
  const targetUnf=_unfRecById(targetId);
  const targetEv=(typeof scheduled!=="undefined")?scheduled.find(x=>x.id===targetId):null;
  const targetUntimed=!!(targetEv&&targetEv.untimed);
  const rect=e.currentTarget.getBoundingClientRect();
  const after=(e.clientY-rect.top)>=rect.height/2;
  // Drop on another row in the SAME group → reorder within that group.
  // Untimed-today and carryovers render as two sections in a fixed sequence
  // ("Unscheduled" then "Unfinished"), so an order that interleaves them cannot be
  // rendered: persisting one made the row snap straight back and the drag read as a
  // silent no-op. Same-group only, and a cross-group drop falls through to the
  // gesture below that actually means something.
  if((movedUnf&&targetUnf)||(movedUntimed&&targetUntimed)){
    _reorderUnscheduled(movedId,targetId,after,movedUntimed&&targetUntimed);
    return "handled";
  }
  // Carryover dropped on a timed Work-list task → schedule into today at that slot.
  if(movedUnf&&targetEv){
    _unfScheduleIntoToday(movedUnf,targetEv,after);
    return "handled";
  }
  // Untimed task dropped on a timed task → the existing "schedule it" gesture.
  return "passthrough";
}

// ── Unfinished (past-dated, never completed) — inline section state ──
// collectUnfinishedTasks (unfinished-tasks.js) is async; buildListView is sync.
// Cache one collection per rendered today-date and re-render when it lands.
let _unfinishedCache=null;      // {rows,total}
let _unfinishedFetchedFor=null; // the today-date the cache was collected for
let _unfinishedLoading=false;
function invalidateUnfinishedSection(){ _unfinishedCache=null; _unfinishedFetchedFor=null; }
function _ensureUnfinished(today){
  if(_unfinishedFetchedFor===today||_unfinishedLoading)return;
  if(typeof window.collectUnfinishedTasks!=="function")return;
  _unfinishedLoading=true;
  window.collectUnfinishedTasks()
    .then(res=>{ _unfinishedCache=res||{rows:[],total:0}; _unfinishedFetchedFor=today; })
    .catch(()=>{ _unfinishedCache={rows:[],total:0}; _unfinishedFetchedFor=today; })
    .finally(()=>{ _unfinishedLoading=false; buildListView(); });
}
function _unfRows(){return (_unfinishedCache&&Array.isArray(_unfinishedCache.rows))?_unfinishedCache.rows:[];}
// The carryover lane's done predicate: a past-day row's completion lives on its ORIGIN
// day's overlay, stamped by the collector as `__unf.done`. isDone() reads today's
// manualDone registry and knows nothing about it, so a parent carried over with 2 of 5
// steps finished read "0/3".
//
// This used to be a whole line-for-line copy of subtaskProgress (C1 flagged it, and
// deferred the fix because state.js was not Track C's file until C3). It is now just the
// predicate, passed to the shared walk — so a fix to the walk lands once.
function _unfDone(s){return !!(s&&s.__unf&&s.__unf.done);}
// Drop actioned rows (a parent and everything the action carried with it) out of
// the cached lane so the re-render doesn't show them until the next collection.
function _unfDropRows(ids){
  if(!_unfinishedCache||!Array.isArray(ids)||!ids.length)return;
  const gone=new Set(ids);
  // total counts OPEN rows, so only those decrement it (done children ride along).
  const removedOpen=_unfinishedCache.rows.filter(ev=>gone.has(ev.id)&&!(ev.__unf&&ev.__unf.done)).length;
  _unfinishedCache.rows=_unfinishedCache.rows.filter(ev=>!gone.has(ev.id));
  _unfinishedCache.total=Math.max(0,(_unfinishedCache.total||0)-removedOpen);
}
function _unfHandleSettlement(event){
  const ids=event&&event.detail&&event.detail.removed;
  if(!Array.isArray(ids)||!ids.length)return;
  _unfDropRows(ids);
  if(typeof render==="function")render();
  else if(typeof buildListView==="function")buildListView();
}
if(typeof window.addEventListener==="function")window.addEventListener("dcc:carryover-settled",_unfHandleSettlement);
function _unfPrettyDate(iso){
  const d=new Date(iso+"T00:00:00");
  if(isNaN(d.getTime()))return iso;
  return d.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"});
}
// Amber-chip date: "2026-07-13" -> "07/13/2026". The iso string is already a
// local calendar date, so a string split avoids any Date/timezone round-trip.
function _unfSlashDate(iso){
  const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso||""));
  return m?m[2]+"/"+m[3]+"/"+m[1]:String(iso||"");
}
// (_unfToEv is gone: the collector hands out REAL evs now — TaskModel.fromBlock,
// the same projection the work list uses — with an __unf provenance stamp. The old
// 7-field narrowing was the second hop that stripped source_id / tags / prep /
// privacy / the parent edge, which is why a carryover row rendered as a stub.)

// ── Habit streaks (display-only) ───────────────────────────────────────────
// For each habit (keyed by normalized title), how many consecutive days BEFORE
// today it was completed. Reads the durable range cache (same source as Catch
// up / Unfinished) — no schema change. Async-collected once per today-date; the
// row chip renders "" until it lands, then a re-render fills it in.
let _habitDoneByDate=null;        // Map(dateStr -> Set(habitKey))
let _habitStreakFetchedFor=null;  // the today-date the cache was collected for
let _habitStreakLoading=false;
function _habitKey(evOrProps){return String((evOrProps&&(evOrProps.title||evOrProps.label))||"").trim().toLowerCase();}
// Step back one calendar day. Stays entirely in UTC so date-only strings step by
// exactly one day regardless of the local timezone offset (a local-midnight build
// + UTC read-back double-steps in positive-offset zones).
function _prevDate(iso){const d=new Date(iso+"T00:00:00Z");if(isNaN(d.getTime()))return null;d.setUTCDate(d.getUTCDate()-1);return d.toISOString().slice(0,10);}
function invalidateHabitStreaks(){_habitDoneByDate=null;_habitStreakFetchedFor=null;}
async function _ensureHabitStreaks(today){
  if(_habitStreakFetchedFor===today||_habitStreakLoading)return;
  const bs=window.blockStore;
  if(!bs||typeof bs.loadDateRange!=="function"){_habitDoneByDate=new Map();_habitStreakFetchedFor=today;return;}
  _habitStreakLoading=true;
  try{
    // Bounded lookback: 90 days covers any streak chip without loading the full
    // archive. UTC-consistent with _prevDate so the range edge can't drift a day.
    const startD=new Date(today+"T00:00:00Z");startD.setUTCDate(startD.getUTCDate()-90);
    const start=startD.toISOString().slice(0,10);
    const end=_prevDate(today)||today;
    await bs.loadDateRange(start,end<start?start:end);
    const byDate=new Map();
    let cur=end,guard=0;
    while(cur&&cur>=start&&guard++<400){
      const day=bs.getRangeCache(cur);
      if(day&&Array.isArray(day.blocks)){
        const doneIds=new Set();
        const root=day.blocks.find(b=>b.type==="day_root");
        const rd=root&&root.properties&&root.properties._done&&root.properties._done.ids;
        if(Array.isArray(rd))rd.forEach(id=>doneIds.add(id));
        try{const raw=localStorage.getItem("pa-done-"+cur);if(raw){const o=JSON.parse(raw);if(o&&Array.isArray(o.ids))o.ids.forEach(id=>doneIds.add(id));}}catch(e){}
        const set=new Set();
        for(const b of day.blocks){
          const p=b.properties||{};
          if(p.type!=="habit")continue;
          if(!(p.done||doneIds.has(b.id)||(p.local_id&&doneIds.has(p.local_id))))continue;
          const key=_habitKey(p);
          if(key)set.add(key);
        }
        if(set.size)byDate.set(cur,set);
      }
      cur=_prevDate(cur);
    }
    _habitDoneByDate=byDate;_habitStreakFetchedFor=today;
  }catch(e){_habitDoneByDate=new Map();_habitStreakFetchedFor=today;}
  finally{_habitStreakLoading=false;if(typeof render==="function")render();}
}
// Pure: consecutive days BEFORE `today` (a Set per date in byDate) containing key.
// Stops at the first calendar gap. Exposed on window for headless verification.
function _habitStreakCount(byDate,today,key){
  let n=0,cur=_prevDate(today),guard=0;
  while(cur&&guard++<400){
    const set=byDate&&typeof byDate.get==="function"?byDate.get(cur):null;
    if(set&&set.has(key)){n++;cur=_prevDate(cur);}else break;
  }
  return n;
}
function habitStreakChip(ev){
  if(!ev||ev.type!=="habit")return "";
  const today=(typeof __state!=="undefined"&&__state&&__state.date)||new Date().toISOString().slice(0,10);
  if(_habitStreakFetchedFor!==today){_ensureHabitStreaks(today);return "";}
  const key=_habitKey(ev);
  if(!key||!_habitDoneByDate)return "";
  const n=_habitStreakCount(_habitDoneByDate,today,key);
  if(n<=0)return "";
  return '<span class="habit-streak" title="'+n+'-day streak — completed '+n+' day'+(n>1?'s':'')+' running">🔥 '+n+'</span>';
}
window.habitStreakChip=habitStreakChip;
window.invalidateHabitStreaks=invalidateHabitStreaks;
window.__habitStreakCount=_habitStreakCount;

// Pure decision cores for the List-view idle-gap marker, hoisted to top level so
// they can be sliced into a node:vm test (itinerary-gap.test.js), same pattern as
// _isShellEv / _progressRange.
//   _rowIsTimed: is this a row that sits on the clock and can anchor a gap? A
//     done "Unscheduled" task renders inline yet carries a stored 00:00-based end
//     (see the ev.untimed branch in row()), so untimed rows are excluded.
//   _gapMarkerMins: minutes to show between a previous timed row ending at
//     prevEndMin and the next starting at startMin, or null for no marker --
//     before the first row (prevEndMin==null), back-to-back (0), overlap
//     (negative), or under the 15-minute floor.
function _rowIsTimed(ev){
  return !!(ev&&!ev.untimed&&/^\d{1,2}:\d{2}/.test(ev.start||"")&&/^\d{1,2}:\d{2}/.test(ev.end||""));
}
function _gapMarkerMins(prevEndMin,startMin){
  if(prevEndMin==null)return null;
  const g=startMin-prevEndMin;
  return g>=15?g:null;
}

// Full task presentation and controls, shared by the itinerary and Loose Ends.
function _isSubRow(node){return !!(node&&node.rel==="subtask"&&node.depth>0);}
function createTaskListRowRenderer(context){
  context=context||{};
  const unfPool=context.pool||[];
  const isTodayView=!!context.isTodayView;
  function listPrivacyChip(ev){
    if(!ev||isFixed(ev))return "";
    const visibility=ev.publicVisibility==="private"?"private":"public";
    const label=visibility==="private"?"Private":"Public";
    return '<button class="pet-privacy-toggle it-list-privacy '+visibility+'" type="button" data-pet-privacy-id="'+String(ev.id).replace(/"/g,'&quot;')+'" title="Toggle Pet Home sharing"><span>'+label+'</span></button>';
  }

  // Jump-to-source link for API-inserted tasks whose source_id is a URL (e.g.
  // the Slack-bookmark poller stores the message permalink). Opens in a new tab.
  // A Waiting check-in falls back to its Waiting item's deeplink, which is what
  // gives reminders scheduled before creation forwarded source_id a live link.
  function sourceJumpLink(ev){
    const placeLink=ev&&((/^[a-f0-9-]{36}$/i.test(ev.placeTripId||'')&&'/places?trip='+encodeURIComponent(ev.placeTripId))||
      (/^[a-f0-9-]{36}$/i.test(ev.placeId||'')&&'/places?place='+encodeURIComponent(ev.placeId)));
    if(placeLink)return '<a class="src-jump" href="'+escHtml(placeLink)+'" onclick="event.stopPropagation()">Places ↗</a>';
    let url=DCC.taskSourceUrl(ev&&ev.source_id);
    if(!url&&typeof window.waitingCheckInSourceUrl==="function")url=window.waitingCheckInSourceUrl(ev);
    if(!url)return "";
    const label=DCC.taskSourceLabel(url);
    return '<a class="src-jump" href="'+escHtml(url)+'" target="_blank" rel="noopener" title="Open source ('+label+')" onclick="event.stopPropagation()">'+label+' ↗</a>';
  }

  // No origin chip on the row any more. The Check-in pill beside it now opens the
  // delegated work itself (delegated.js checkInPillTarget), and it resolves a superset
  // of what the chip did -- the item's linkedBlockId and its unblock row as well as the
  // row's own -- so the chip could only ever point where the pill already goes. Two
  // controls, one destination, on the row that already carries the most chips on the
  // itinerary. The details modal still renders it: there is no pill in there.
  // A node is a SUB row when it is actually NESTED in the rendered tree, not merely
  // when it carries a parent edge. selectTree returns a subtask whose parent
  // isn't in this pool as a ROOT (depth 0) — a genuine orphan, and deliberately
  // still visible, because standalone work must never disappear. It has to READ
  // like standalone work too: a rank number and its own type tag, not "·" plus a
  // "Subtask" label with nothing above it to belong to. Common in the carryover
  // lane, where a done parent is excluded and its open child is not.
  // Ride-alongs are unaffected (their rel is "ride-along", never "subtask").

  function row(ev,idx,mode,node){
    const isDoneRow=mode==="done"||(mode==="unfinished"&&!!ev._contextOnly);
    // Unfinished: a past-day carryover ev (TaskModel.fromBlock + an __unf origin
    // stamp) rendered through this same builder with the same affordances. Its
    // complete/move/drop route to the origin day (see the _unf* bindings below).
    // Draggable like an Unscheduled task: reorder among them, or drag onto a timed
    // row to schedule into today.
    const isUnfRow=mode==="unfinished";
    const r=isUnfRow?ev.__unf:null;
    // userMovable already excludes meetings/ooo/break (registry-aware). Carryover
    // rows are always draggable (their drops route through handleUnscheduledDrop).
    const movable=!isDoneRow&&(isUnfRow||(userMovable(ev)&&!ev._locked));
    const c=cfg(ev.type);
    const original=origDur(ev.id);
    const changed=original&&dur(ev)!==original;
    // Tree lookups run against the row's OWN pool: today's plan for a work-list
    // row, the carryover pool for a carryover. Both helpers already take a pool,
    // so "2/5 subtasks" and the ride-along band work on the lane for free.
    const pool=isUnfRow?unfPool:scheduled;
    const bw=(typeof wrapBandwidth==="function")?wrapBandwidth(ev,pool):null;
    const prog=(typeof subtaskProgress==="function")?subtaskProgress(ev.id,pool,isUnfRow?_unfDone:null):null;
    // Subtask variant: same list row, lighter, with a point-pie slice chip in place
    // of the duration/clock while timeless. Shares every affordance below.
    const subRow=_isSubRow(node);
    const subTimeless=subRow&&dur(ev)<=0;
    const subSlice=(subRow&&ev.subtaskOf&&window.PointPlan&&typeof window.PointPlan.shareFor==="function")?window.PointPlan.shareFor(ev.subtaskOf,ev.id):null;
    const subSliceHtml=(typeof subShareChipHtml==="function")?subShareChipHtml(ev,subSlice):'';
    // Always emit a leading cell (button when expandable, else a spacer) so every
    // Expand and reorder controls share one compact navigation cell. Rows without
    // children do not need an empty chevron column.
    const chev=(!context.expandAll&&node&&node.hasKids)?'<button class="wrap-collapse'+(node.collapsed?' collapsed':'')+'" title="Collapse / expand">'+(node.collapsed?'▸':'▾')+'</button>':'';
    const tt=window.TaskTypes?window.TaskTypes.get(ev):null;
    // Delegated look (delegated.js waitingChipHtml): a check-in reminder and the
    // original task it chases share the --waiting hue and each carry a labelled pill,
    // so deleting the reminder is never mistaken for deleting the task itself.
    const triageSource=typeof triageTaskSourceItem==="function"?triageTaskSourceItem(ev):null;
    const sourceWaitingChip=triageSource&&typeof waitingCheckInPillHtml==="function"?waitingCheckInPillHtml(triageSource):"";
    const waitChip=sourceWaitingChip||((typeof window.waitingRowChipHtml==="function")?window.waitingRowChipHtml(ev):'');
    const chkBlocked=(typeof shellCompleteBlocked==="function")&&shellCompleteBlocked(ev);
    const inProgress=!!(window.DCC&&window.DCC.TaskModel&&typeof window.DCC.TaskModel.isInProgress==="function"&&window.DCC.TaskModel.isInProgress(ev,isDoneRow));
    let progressTime="";
    if(inProgress&&ev.startedAt){const parsedStart=new Date(ev.startedAt);if(!isNaN(parsedStart.getTime()))progressTime=parsedStart.toLocaleTimeString("en-US",{hour:"numeric",minute:"2-digit"});}
    const inProgressChip=inProgress?'<span class="task-progress-pill" title="Started'+(progressTime?' at '+progressTime:'')+'">In progress</span>':'';
    // ── Info parity with the (retired) rich card: surface points, progress, and
    // status the desktop card showed. Gated to open rows so done and carryover rows
    // stay quiet. New chips are null-safe, non-interactive spans, so the row's
    // open-space tap still falls through to open details.
    const openRow=!isDoneRow&&!isUnfRow;
    const chipSlot=(openRow&&typeof window.itineraryChipSlotHtml==="function")
      ? window.itineraryChipSlotHtml(ev,{sub:subRow})
      : ((subRow?subSliceHtml:'')+((tt&&tt.rollupMode&&typeof shellRollupChip==="function")?shellRollupChip(ev):''));
    const bcCount=(typeof getBountyCountForTask==="function")?getBountyCountForTask(ev.id):((typeof isBountyTask==="function"&&isBountyTask(ev.id))?1:0);
    const bcMeta=(typeof getBountyMetaForTask==="function")?getBountyMetaForTask(ev.id):{hasSponsor:false,sponsorName:""};
    const bountyChip=(openRow&&bcCount>0)?'<span class="bounty-chip'+(bcMeta.hasSponsor?' bounty-chip-sponsor':'')+'"'+(bcMeta.hasSponsor?' title="'+("Bounty from "+(bcMeta.sponsorName||"a visitor")).replace(/"/g,'&quot;')+'"':'')+'>Bounty x'+Math.pow(2,Math.max(1,bcCount))+'</span>':'';
    const nowChip=(openRow&&isTodayView&&isActive(ev))?'<span class="it-list-now">&#9654; Now</span>':'';
    const recQueued=(openRow&&isMeeting(ev)&&ev.recordingReview&&!ev.dashboardRef)?'<span class="prep-flag rec-queued" title="Queued for recording review">&#128252; Review</span>':'';
    const recFlag=(openRow&&isMeeting(ev)&&ev.dashboardRef)?'<a class="prep-flag rec-flag" href="/meetings/'+encodeURIComponent(ev.id)+'/dashboard" target="_blank" rel="noopener" title="Open the recording review dashboard" onclick="event.stopPropagation()" style="text-decoration:none">&#9654; Recording</a>':'';
    const streakChip=openRow?habitStreakChip(ev):'';
    const workButton=(window.DCCWorkSessions&&typeof window.DCCWorkSessions.itineraryActionButtonsHtml==="function")?window.DCCWorkSessions.itineraryActionButtonsHtml(ev,isDoneRow):'';
    const dependencyChip=(typeof window.taskDependencyChipHtml==="function")
      ? window.taskDependencyChipHtml({id:ev._blockId||ev.blockId||ev.id,properties:{local_id:ev.local_id||ev.id}})
      : '';
    // C4 opened the row "+" and the row's open-space click on carryover rows. Both used
    // to resolve their target with scheduled.find() alone, which a past-day row is not
    // in; they now go through taskAnchorById, which looks in both pools and returns the
    // ORIGIN day for a write. See addSubtask (tabs.js) and openAddModal (features.js).
    //
    // The BOUNTY stays off a carryover row, and this is a product question rather than
    // the plumbing one the other two were — the plumbing is done and placeBounty could
    // be wired in a line. A bounty doubles the points a task earns ON THE DAY it is set,
    // and a carryover completes on its ORIGIN day, so there is no day for the multiplier
    // to attach to. The three answers all mean something different to scoring: credit the
    // origin day (a past day's total changes after the fact), force a move to today
    // first (one click silently does two things), or leave it off. Drake's call,
    // 2026-08-03: leave it off until the semantics are chosen. Not a missing feature.
    const gripTitle=movable?('Drag to reorder'+(subRow?'':', position '+(idx+1))):'Fixed item';
    const completeNow=()=>{
      // Unfinished completes on its ORIGIN day, not today. _unfComplete carries
      // the subtree so a carryover parent's children do not stay unfinished.
      if(isUnfRow){_unfComplete(ev,el);return;}
      toggleDone(ev.id);
    };
    const metaHtml=inProgressChip+nowChip+
      '<span class="tag '+c.cls+'">'+(subRow?'Subtask':c.tag)+'</span>'+chipSlot+streakChip+
      (subTimeless?'':(ev.untimed?(isDoneRow?'<span class="it-list-untimed">'+(_completionMinute(ev)!=null?'Done at '+f12(fmt(_completionMinute(ev))):'Done')+'</span>':ev.triageBlock?'<span class="it-list-duration" title="Estimated completion time">'+ms(dur(ev))+'</span>':'<span class="it-list-untimed">'+((window.DCC&&DCC.Whenever&&DCC.Whenever.UNSCHEDULED_LABEL)||"Unscheduled")+'</span>'):(!isDoneRow?'<span class="start-time'+(ev._userSetStart?' pinned':'')+'" data-start-id="'+ev.id+'" title="Click to adjust start time">'+f12(ev.start)+' - '+f12(ev.end)+'</span>':'<span>'+f12(ev.start)+' - '+f12(ev.end)+'</span>')))+
      (isUnfRow?'<span class="it-list-unfinished">Unfinished from '+escHtml(_unfSlashDate(r.sourceDate))+'</span>':'')+
      (ev._locked||isMeeting(ev)?'<span class="it-list-lock" title="'+(isMeeting(ev)?'Calendar time — holds during reflow; drag or click the time to move it':'Locked — holds its time when tasks reflow')+'"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span>':'')+
      (ev.prepStatus==='ready'?'<span class="prep-flag prep-ready" style="cursor:pointer" title="View prep briefing">&#9679; Prep</span>':ev.prepStatus==='pending'?'<span class="prep-flag prep-pending" style="cursor:pointer" title="Prep pending — open to view or generate">&#9675; Prep</span>':'')+
      (ev.recapStatus==='ready'?'<span class="recap-flag" style="cursor:pointer" title="View recap & action items">&#9670; Recap</span>':'')+
      recQueued+recFlag+
      (typeof triageTaskSourceActionsHtml==="function"?triageTaskSourceActionsHtml(ev):"")+
      (changed?'<span class="it-list-changed">Duration adjusted</span>':'')+
      (bw?'<span class="wrap-bw">'+bw.count+' ride-along'+(bw.count>1?'s':'')+' · ~'+ms(bw.mins)+' inside</span>':'')+
      (prog?'<span class="subtask-prog">'+prog.done+'/'+prog.total+' subtasks</span>':'')+
      // Actual toggle: evidence only, from the List view's day projection.
      (context.actual&&!isUnfRow?_actualRowHtml(ev,context.actual):'');
    const openDetails=()=>{if(context.onOpen){context.onOpen(ev);return;}if(typeof openAddModal==="function")openAddModal(ev.id,ev.title);};
    const el=renderItineraryListRow(ev,{
      done:isDoneRow,
      draggable:movable,
      inProgress:inProgress,
      completionBlocked:chkBlocked,
      depth:node&&node.depth,
      extraClass:(isUnfRow?"unfinished-row ":"")+(subRow?"sub ":"")+(isActive(ev)&&!isUnfRow?"active ":"")+(isRideAlong(ev)?"ride-along ":"")+(isWrap(ev)?"wrap-parent ":"")+(tt&&tt.cardClass?tt.cardClass+" ":"")+(typeof isBountyTask==="function"&&isBountyTask(ev.id)?"row-bounty ":"")+(waitChip?"waiting-row":""),
      gripTitle:gripTitle,
      collapseHtml:chev,
      titleExtrasHtml:(ev.type==='guided'?'<a href="/guided?task='+encodeURIComponent(ev._blockId||ev.id)+'" onclick="event.stopPropagation()" class="prep-flag">Open guided conversation</a>':'')+dependencyChip+waitChip+srcTag(ev.source)+sourceJumpLink(ev)+listPrivacyChip(ev)+taskTagChipsHtml(ev)+bountyChip,
      metaHtml:metaHtml,
      barColor:isUnfRow?'var(--amber,#f59e0b)':(waitChip?'var(--waiting,#7c3aed)':undefined),
      actionsBeforeHtml:(!isUnfRow&&_canPlaceBounty(ev,isDoneRow)?'<button class="btn-bounty" data-bounty-id="'+ev.id+'" data-tooltip="Set bounty - 2x points" aria-label="Set bounty">'+_bountyBtnSvg+'</button>':'')+workButton,
      onComplete:ev._contextOnly?null:completeNow,
      onCompleteWithNotes:chkBlocked?completeNow:()=>openDoneModal(ev.id,ev.title,completeNow,ev),
      onSchedule:(!subTimeless&&!isDoneRow&&!isMeeting(ev))?(sb)=>{if(isUnfRow){_unfSchedulePopover(ev,el,sb);return;}if(typeof openSchedulePopover==="function")openSchedulePopover({mode:"reschedule",id:ev.id,anchorEl:sb,view:"date"});}:null,
      durationLabel:ms(dur(ev)),
      onDuration:!isDoneRow&&!isUnfRow?(button)=>openDurPopover(ev,button):null,
      onRadial:!isDoneRow?(pb)=>openTaskRadial(ev,pb,isUnfRow?{carryover:{move:(trig)=>_unfSchedulePopover(ev,el,trig),backlog:()=>_unfToBacklog(ev,el),drop:()=>_unfDrop(ev,el),details:()=>context.onOpen?context.onOpen(ev):openTaskNotes(ev)}}:undefined):null,
      onDelete:!isDoneRow?()=>{if(isUnfRow){_unfDrop(ev,el);return;}openDeleteConfirm(ev.id);}:null,
      onAdd:!isDoneRow?(am)=>{if(typeof openSubtaskAdd==="function")openSubtaskAdd(ev.id,am);else if(typeof openAddModal==="function")openAddModal(ev.id,ev.title);}:null,
      onCollapse:()=>{if(typeof toggleCollapsed==="function"){toggleCollapsed(ev.id);render("schedule");}},
      onOpen:()=>openDetails(),
      onDragStart:(e)=>dStart(e,ev.id),onDragEnd:dEnd,
      onDragOver:!isDoneRow?(e)=>dOver(e,ev.id):null,onDragLeave:!isDoneRow?dLeave:null,onDrop:!isDoneRow?(e)=>dDrop(e,ev.id):null,
      afterRender:(rowEl)=>{
        if(window.DCC&&window.DCC.Workout)window.DCC.Workout.attach(rowEl,ev);
        if(typeof wireTriageTaskSourceActions==="function")wireTriageTaskSourceActions(rowEl);
        const stSpan=rowEl.querySelector(".start-time");if(stSpan)stSpan.addEventListener("click",e=>{e.stopPropagation();if(isUnfRow){_unfSchedulePopover(ev,rowEl,stSpan);return;}if(typeof openSchedulePopover==="function")openSchedulePopover({mode:"reschedule",id:ev.id,anchorEl:stSpan,view:"time"});});
        const pf=rowEl.querySelector(".prep-flag");if(pf)pf.addEventListener("click",e=>{e.stopPropagation();openMeetingPanel(ev,{defaultTab:"prep"});});
        const rf=rowEl.querySelector(".recap-flag");if(rf)rf.addEventListener("click",e=>{e.stopPropagation();openMeetingPanel(ev,{defaultTab:"recap"});});
        const bb=rowEl.querySelector(".btn-bounty");if(bb)bb.addEventListener("click",e=>{e.stopPropagation();if(typeof placeBounty==="function")placeBounty(bb.dataset.bountyId);});
        const ae=rowEl.querySelector("[data-actual-edit]");if(ae)ae.addEventListener("click",e=>{e.stopPropagation();if(typeof window.editTimeEntries==="function")window.editTimeEntries(ev.id,ev.title,_schedViewDate(),ae);});
      }
    });
    if(context.showCommute){
      window.mountItineraryLocation?.(el,ev,openDetails);
      window.mountItineraryCosts?.(el,ev);
    }
    if(context.showCommute&&!node?.depth&&_rowIsTimed(ev))window.mountItineraryCommute?.(el,ev);
    return el;
  }

  // ── Carryover row actions ───────────────────────────────────────────────────
  // A carryover writes to its ORIGIN day, so it can't ride toggleDone /
  // moveTaskViaPlacement / openDeleteConfirm — each resolves its id against today's
  // scheduled[], which a past-day row isn't in, and would silently no-op. These are
  // thin bindings over DCC.Carryover (unfinished-tasks.js), the ONE implementation
  // the Catch up modal and the morning prompt use too, so completion/move/drop can't
  // drift between the three surfaces. Every one carries the subtree.
  function _unfBusy(el,on){el.querySelectorAll("button,input").forEach(x=>{x.disabled=!!on;});}
  function _unfSettle(el,res){
    if(!res)_unfBusy(el,false);
    if(typeof context.onSettle==="function")context.onSettle(el,res);
    return res;
  }
  function _CO(){return window.DCC&&window.DCC.Carryover;}
  async function _unfComplete(ev,el){const C=_CO();if(!C)return;_unfBusy(el,true);_unfSettle(el,await C.complete(ev,unfPool));}
  async function _unfDrop(ev,el){const C=_CO();if(!C)return;_unfBusy(el,true);_unfSettle(el,await C.drop(ev,unfPool));}
  async function _unfToBacklog(ev,el){const C=_CO();if(!C)return;_unfBusy(el,true);_unfSettle(el,await C.toBacklog(ev,unfPool));}
  async function _unfMoveTo(ev,el,targetDate,slot){
    const C=_CO();if(!C)return;
    _unfBusy(el,true);
    return _unfSettle(el,await C.moveTo(ev,targetDate,{pool:unfPool,slot:slot}));
  }
  // Every task uses the same day picker and placement step. Only the origin
  // writer changes for a carryover; the UI never falls back to a date-only form.
  function _unfSchedulePopover(ev,el,anchorEl){
    openSchedulePopover({
      mode:"reschedule",id:ev.id,task:ev,anchorEl,view:"date",
      onMove:(dateStr,timeStr)=>{
        const d=Math.max(1,dur(ev)||30);
        return _unfMoveTo(ev,el,dateStr,timeStr?{start:timeStr,end:fmt(pt(timeStr)+d)}:null);
      }
    });
  }
  return row;
}
window.createTaskListRowRenderer=createTaskListRowRenderer;

// The itinerary's grouped tree, derived ONCE for two surfaces: the work list below
// and the header pill's Unscheduled panel (renderUnscheduledInto). The pill took over
// the old "Unplanned" group, so both must agree exactly on which rows that group is;
// one function is how they cannot drift.
//
// C6a: `day.visible` is the universe (not deleted, not side-project-flagged),
// `day.unscheduled` is the Unscheduled SUBTREE, `day.timed` is the work list with done
// rows inline, `day.folded` are the done rows that render inside a still-visible
// parent, and `day.carryover` is yesterday's leftovers — empty unless this IS today.
function suggestedCommuteOrigin(blockId){
  const stops=_itineraryListModel().groups.flatMap(group=>group.nodes)
    .filter(node=>!node.depth&&_rowIsTimed(node.ev)&&!node.ev.allDay)
    .sort((a,b)=>pt(a.ev.start)-pt(b.ev.start));
  let previous="";
  for(const {ev} of stops){
    if(ev._blockId===blockId)return previous;
    const location=ev._blockId && window.blockStore.get(ev._blockId)?.properties?.taskLocation;
    if(location)previous=location.address||location.label||previous;
  }
  return "";
}

// Pending sweep tasks are date-free and do not contribute to the day's plan,
// progress, or Unscheduled group.
function _datelessTriageNodes(items,waitingRows,options){
  return DCC.TaskModel.selectSweepTriage(items,{waitingRows,...(options.expandAll?{isCollapsed:()=>false}:{})});
}

function _itineraryListModel(options={}){
  const viewDate=(__state&&__state.date)||new Date().toISOString().split("T")[0];
  // isActive() is time-of-day only (no date), so the "Now" chip must be gated to
  // today or it would light up on a past/future day whose times overlap the clock.
  const isTodayView=viewDate===((window.DCC&&DCC.dates&&DCC.dates.todayKey)?DCC.dates.todayKey():new Date().toISOString().split("T")[0]);
  const actualToday=(typeof _actualTodayStr==="function")?_actualTodayStr():viewDate;
  // Loose Ends owns past-day unfinished work now. Keep carryovers out of the task
  // list derivation entirely, including the old hidden fetch and second render.
  const unfPool=[];
  const waitingRows=window.blockStore ? window.blockStore.getByType("block") : [];
  const day=DCC.TaskModel.selectDay(DCC.TaskModel.selectDayScoped(scheduled),viewDate,{today:actualToday,carryoverPool:unfPool,waitingRows});
  const visible=day.visible;
  const timeBlocks=DCC.TimeBlocks.forDate((__state&&__state.schedule&&(__state.schedule.timeBlocks||__state.schedule.blocks))||[],viewDate);
  const groups=DCC.TimeBlocks.groupItineraryTree(DCC.TaskModel.selectTree(day.timed.concat(_orderUnscheduled(day.unscheduled)),{pool:visible,...(options.expandAll?{isCollapsed:()=>false}:{})}),timeBlocks,{sourceReviewIntoTriage:false});
  const unscheduledGroup=groups.find(g=>g.block.id===DCC.TimeBlocks.UNPLANNED_BLOCK.id)||{nodes:[]};
  const triageGroup=groups.find(g=>g.block.id===DCC.TimeBlocks.TRIAGE_BLOCK.id)||{nodes:[]};
  _fileDoneUntimedOnTheDay(groups,triageGroup,timeBlocks);
  _fileDoneUntimedOnTheDay(groups,unscheduledGroup,timeBlocks);
  triageGroup.nodes=triageGroup.nodes.concat(_datelessTriageNodes(scheduled,waitingRows,options));
  return {viewDate,isTodayView,unfPool,day,timeBlocks,groups,unscheduledGroup,triageGroup};
}
// Finished work is recorded on the day it was finished, never in a pill: the drawer's
// Triage and Unscheduled halves list OPEN work only. A done untimed root (with its
// subtree) moves into the work list's time block that contains its completion time,
// or into Outside Time Blocks when that time falls between blocks or is unknown.
// Null unless the task was finished ON the viewed day: Loose Ends checks off a past-day
// task on its own day but stamps it with today's clock, and that time means nothing
// in the old day's blocks. Those rows land in Outside Time Blocks as a plain "Done".
function _completionMinute(ev){
  const raw=(typeof doneAt!=="undefined"&&doneAt&&doneAt[ev.id])||ev.completedAt||null;
  if(!raw)return null;
  const d=raw instanceof Date?raw:new Date(raw);
  if(isNaN(d.getTime()))return null;
  const day=typeof __state!=="undefined"&&__state&&__state.date;
  const pad=n=>String(n).padStart(2,"0");
  if(day&&d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate())!==day)return null;
  return d.getHours()*60+d.getMinutes();
}
function _fileDoneUntimedOnTheDay(groups,sourceGroup,timeBlocks){
  DCC.TimeBlocks.fileDoneUntimed(groups,sourceGroup,timeBlocks,{isDone,completionMinute:_completionMinute});
}
// Apply the Unscheduled sort mode (Manual / A–Z / New) to a group's nodes, keeping
// each root's subtree attached to it.
function _orderUnscheduledNodes(nodes){
  const chunks=[];(nodes||[]).forEach(node=>{if(!node.depth||!chunks.length)chunks.push([]);chunks[chunks.length-1].push(node);});
  const roots=chunks.map(chunk=>chunk[0].ev),mode=_sectionSort("unscheduled");
  const ordered=_sectionSortIsManual(mode)?_orderUnscheduled(roots):_applySectionSort(roots,mode,ev=>ev.title,_unsCreated);
  const byId=new Map(chunks.map(chunk=>[chunk[0].ev.id,chunk]));
  return ordered.flatMap(ev=>byId.get(ev.id));
}
// The header pill's Triage and Unscheduled panels (whenever.js calls these on every
// render). Same derivation and the same row renderer as the work list, so every row
// keeps its full controls: check off, Schedule, task actions, delete. Each returns the
// open root count its pill segment shows.
function _renderQueueInto(listEl,nodes,model,lead){
  const row=createTaskListRowRenderer({pool:model.unfPool,isTodayView:model.isTodayView});
  const frag=document.createDocumentFragment();
  if(lead)frag.appendChild(lead);
  let rank=0;
  nodes.forEach(node=>frag.appendChild(row(node.ev,_isSubRow(node)?0:rank++,isDone(node.ev)?"done":"open",node)));
  listEl.innerHTML="";
  listEl.appendChild(frag);
  return {open:nodes.filter(node=>!node.depth&&!isDone(node.ev)).length,total:nodes.length};
}
// Each takes the caller's model when it has one: whenever.js derives once per build
// and hands the same model to both halves.
function renderUnscheduledInto(listEl,model){
  if(!listEl||!window.DCC||!DCC.TaskModel||!DCC.TimeBlocks)return {open:0,total:0};
  model=model||_itineraryListModel();
  return _renderQueueInto(listEl,_orderUnscheduledNodes(model.unscheduledGroup.nodes),model);
}
window.renderUnscheduledInto=renderUnscheduledInto;
window.itineraryListModel=_itineraryListModel;
window.glassesItineraryTasks=function(){
  const model=_itineraryListModel({expandAll:true});
  return [model.unscheduledGroup,...model.groups.filter(group=>group!==model.unscheduledGroup&&group!==model.triageGroup)]
    .flatMap(group=>group.nodes.filter(node=>!isDone(node.ev)).map(node=>node.ev));
};
// Durable sweep tasks come from the canonical block collection, not the legacy
// day-state inbox/repeat loader.
function renderTriageInto(listEl,model){
  if(!listEl||!window.DCC||!DCC.TaskModel||!DCC.TimeBlocks)return {open:0,total:0,status:false};
  model=model||_itineraryListModel();
  return Object.assign(_renderQueueInto(listEl,model.triageGroup.nodes,model,null),{status:false});
}
window.renderTriageInto=renderTriageInto;

function buildListView(){
  const wrap=document.getElementById("list-view");
  if(!wrap)return;
  const restoreDrafts=window.DCC?.ItineraryCosts?.captureDrafts(wrap);
  wrap.innerHTML="";
  const model=_itineraryListModel();
  const {viewDate,isTodayView,unfPool,day}=model;
  const visible=day.visible;
  // The old `doneItems` here was DEAD -- computed and never read; buildListView
  // renders done rows inline in the work list, it has no Done section. Deleted
  // rather than routed, so the fold predicate lives in exactly one surface
  // (buildSchedule's compact Done section) instead of two, one of them unused.
  //
  // The "Work list" badge deliberately counts every open point-eligible row in
  // `visible`, INCLUDING the Unscheduled ones -- that is what it has always counted,
  // and `day.open` would silently narrow it to the timed section. Behaviour
  // preserved; the mismatch between the badge's name and its population is noted in
  // the phase handoff rather than fixed here.
  const activeIds=new Set(DCC.TaskModel.selectOpen(visible).filter(ev=>pointEligible(ev)).map(ev=>ev.id));
  const ckSvg='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M5 13l4 4L19 7"/></svg>';
  const gripSvg='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>';

  // groupClass tags a section as part of the Unscheduled drag group so
  // _unscheduledRowIds can span the split Unscheduled / Unfinished headers.
  function section(title,count,sortKey,groupClass){
    const el=document.createElement("div");
    el.className="it-list-section"+(groupClass?" "+groupClass:"");
    if(sortKey)el.dataset.section=sortKey;   // drag reorder reads rows under [data-section]
    let html='<span>'+title+'</span>'+(count?'<b>'+count+'</b>':'');
    if(sortKey){
      const mode=_sectionSort(sortKey);
      html+='<span class="it-sort-toggle">'+
        '<button class="it-sort-btn'+(_sectionSortIsManual(mode)?' on':'')+'" data-mode="manual" title="Manual order — drag rows to arrange">⇅ Manual</button>'+
        '<button class="it-sort-btn'+(mode==="alpha"?' on':'')+'" data-mode="alpha" title="Sort A to Z">A–Z</button>'+
        '<button class="it-sort-btn'+(mode==="created"?' on':'')+'" data-mode="created" title="Sort by time of creation (newest first)">New</button>'+
      '</span>';
    }
    el.innerHTML=html;
    if(sortKey)el.querySelectorAll(".it-sort-btn").forEach(b=>b.addEventListener("click",e=>{
      e.stopPropagation();_setSectionSort(sortKey,b.dataset.mode);buildListView();
    }));
    wrap.appendChild(el);
    return el;
  }

  const row=createTaskListRowRenderer({pool:unfPool,isTodayView,showCommute:true,actual:_actualOn()?actualDayProjection():null});
  function emitNode(node,idx,mode){return row(node.ev,_isSubRow(node)?0:idx,mode,node);}
  // Idle-gap marker between two spaced-out timed rows (fixed tiny height; see
  // .it-list-gap CSS). Label via ms() -> "45m" / "1h 30m".
  function gapEl(mins){
    const g=document.createElement("div");
    g.className="it-list-gap";
    g.innerHTML='<span>'+ms(mins)+'</span>';
    return g;
  }
  function timeBlockCollapseKey(block){return DCC.TimeBlocks.collapseKey(viewDate,block);}
  function timeBlockDividerEl(block,isCurrent){
    const key=timeBlockCollapseKey(block);
    return DCC.TimeBlockView.header(block,{key,collapsed:isCollapsed(key),current:isCurrent,
      onToggle:()=>{toggleCollapsed(key);buildListView();Array.from(wrap.querySelectorAll("[data-time-block-toggle]")).find(button=>button.dataset.timeBlockToggle===key)?.focus({preventScroll:true});},
      onEdit:()=>openBlockEditor(block.id)});
  }
  // The Triage and Unscheduled groups live in the header pill's drawer now
  // (whenever.js), so the work list skips them: no header, no drop zone, no rows,
  // and no share of the badge. The badge excludes day.unscheduled, the open untimed
  // roots WITH every descendant: the groups' nodes omit a collapsed parent's
  // subtasks, which would otherwise count here while rendering in the drawer.
  const queued=[model.triageGroup,model.unscheduledGroup];
  const queuedIds=new Set(day.unscheduled.map(ev=>ev.id));
  const groups=model.groups.filter(g=>!queued.includes(g));

  // Task-container collapse state is independent from time-block collapse state.
  // Collapse-all / expand-all intentionally operates only on nested task trees;
  // the time-block headers retain their own manual collapse state.
  const parentIds=visible.filter(ev=>childrenOf(ev.id,visible).length>0).map(ev=>ev.id);

  // On the first visit to a day, start with every nested task/subtask container
  // collapsed. After that first render, individual expand/collapse choices persist.
  const collapseInitKey="pa-collapse-init-v2:"+viewDate;
  try{
    if(localStorage.getItem(collapseInitKey)!=="1"){
      setCollapsedAll(parentIds,true);
      localStorage.setItem(collapseInitKey,"1");
    }
  }catch(e){}

  // Expand/Collapse, the Work list count, Journal and Share sit on the Day Progress
  // line (#it-toolbar-list in index.html), rebuilt with the list on every render.
  const toolbar=document.getElementById("it-toolbar-list");
  if(toolbar)toolbar.replaceChildren();
  if(parentIds.length){
    const controls=document.createElement("span");
    controls.className="it-list-controls";
    // One toggle: expand everything if anything is collapsed, otherwise collapse all.
    const anyCollapsed=parentIds.some(id=>isCollapsed(id));
    const action=anyCollapsed?"expand":"collapse",label=anyCollapsed?"Expand all":"Collapse all";
    controls.innerHTML=
      '<button class="it-list-ctrl-btn it-list-ctrl-icon" data-collapse-action="'+action+'" title="'+label+'" aria-label="'+label+'">'+
        '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'+
        (anyCollapsed?'<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>':'<path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/>')+'</svg></button>';
    controls.querySelector(".it-list-ctrl-btn").addEventListener("click",e=>{
      e.stopPropagation();
      if(typeof setCollapsedAll==="function"){setCollapsedAll(parentIds,!anyCollapsed);render("schedule");}
    });
    (toolbar||wrap).appendChild(controls);
  }

  // One unified list in schedule order: open AND done inline (done rows shrink
  // + grey in place, staying in their time slot -- not yanked to a bottom
  // "Done" section). Pushed stays its own section. Numbering counts only
  // top-level rows (subtasks render under their parent and take no number), so
  // the ranks read 1,2,3,4 with no gaps.
  // Untimed tasks (no start -- e.g. API/Slack inserts with no scheduled time)
  // get their own section at the bottom instead of being dropped or forced to
  // 00:00 in the timeline.
  //
  // C6a: `day.timed` replaces the hand-rolled `mainItems`. Same population, with the
  // fold widened from `subtaskOf` to either parent edge (so a done RIDE-ALONG folds
  // too) and gated on the subtree being finished (so a done step with open steps under
  // it stays visible with its children nested, instead of hiding live work).
  const workListCount=[...activeIds].filter(id=>!queuedIds.has(id)).length;
  const workListHeader=toolbar?document.createElement("span"):section("Work list",workListCount);
  if(toolbar){
    workListHeader.className="it-list-section it-toolbar-worklist";
    workListHeader.innerHTML='<span>Work list</span>'+(workListCount?'<b>'+workListCount+'</b>':'');
    workListHeader.firstChild.title=matchMedia("(hover: none)").matches
      ?"Press & hold to reorder · left to nest · right for subtask · tap a row for details"
      :"Drag to reorder · left to nest · right for subtask · +/- to adjust time · Check to complete";
    toolbar.appendChild(workListHeader);
  }
  const journalButton=document.createElement("button");
  journalButton.type="button";
  journalButton.className="it-list-ctrl-btn";
  if(toolbar){
    journalButton.classList.add("it-list-ctrl-icon");
    journalButton.title="Journal";
    journalButton.setAttribute("aria-label","Journal");
    journalButton.innerHTML='<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5V5a2 2 0 0 1 2-2h14v16H6.5A2.5 2.5 0 0 0 4 21.5 2.5 2.5 0 0 0 6.5 24H20"/><path d="M8 7h8"/></svg>';
  }else journalButton.textContent="Journal";
  journalButton.addEventListener("click",async()=>{
    journalButton.disabled=true;
    try{await DCC.openDayJournal(viewDate);}
    finally{journalButton.disabled=false;}
  });
  // The other half of the pair: the same day's sketchbook, full screen.
  const sketchButton=document.createElement("button");
  sketchButton.type="button";
  sketchButton.className="it-list-ctrl-btn";
  if(toolbar&&window.JournalSurface?.sketchIcon){
    sketchButton.classList.add("it-list-ctrl-icon");
    sketchButton.title="Sketchbook (full screen)";
    sketchButton.setAttribute("aria-label","Sketchbook");
    sketchButton.innerHTML=JournalSurface.sketchIcon(14);
  }else sketchButton.textContent="Sketchbook";
  sketchButton.addEventListener("click",async()=>{
    sketchButton.disabled=true;
    try{await DCC.openDaySketchbook(viewDate);}
    finally{sketchButton.disabled=false;}
  });
  const dayBook=document.createElement("span");
  dayBook.className="it-daybook";
  dayBook.setAttribute("role","group");
  dayBook.setAttribute("aria-label","Day journal");
  dayBook.append(journalButton,sketchButton);
  workListHeader.appendChild(dayBook);
  if (DCC.ItineraryShare) {
    const shareButton = document.createElement("button");
    shareButton.type = "button";
    shareButton.className = "it-list-ctrl-btn";
    shareButton.textContent = "Share Itinerary";
    shareButton.title = "Share Itinerary: copy a link to the public tasks on this day";
    if (toolbar) {
      // Icon-only on the one-line bar; the "Link copied" feedback still shows as text.
      shareButton.classList.add("it-list-ctrl-icon", "it-toolbar-share");
      shareButton.setAttribute("aria-label", "Share Itinerary");
      shareButton.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>';
    }
    shareButton.addEventListener("click", () => DCC.ItineraryShare.copy(viewDate,shareButton));
    workListHeader.appendChild(shareButton);
    DCC.ItineraryShare.openDay(viewDate);
  }
  let rank=0;
  const now=new Date(),nowMin=now.getHours()*60+now.getMinutes();
  groups.forEach(({block,nodes})=>{
    const current=block.timed&&block.start&&isTodayView&&nowMin>=DCC.TimeBlocks.minutes(block.start,false)&&nowMin<DCC.TimeBlocks.minutes(block.end,true);
    const header=timeBlockDividerEl(block,current);
    wrap.appendChild(header);
    if(block.dropTarget)wrap.appendChild(timeBlockDropZoneEl(block));
    if(isCollapsed(timeBlockCollapseKey(block)))return;
    // Triage (and its loading / Retry status) renders in the header pill's drawer
    // now: renderTriageInto.
    // The sortable Unscheduled group (and its Manual / A-Z / New header) renders in the
    // header pill's drawer now: renderUnscheduledInto. No group left here is sortable.
    let prevEnd=null;
    nodes.forEach(node=>{
      if(block.timed&&!node.depth&&_rowIsTimed(node.ev)){const gap=_gapMarkerMins(prevEnd,pt(node.ev.start));if(gap!=null)wrap.appendChild(gapEl(gap));prevEnd=pt(node.ev.end);}
      wrap.appendChild(emitNode(node,_isSubRow(node)?0:rank++,isDone(node.ev)?"done":"open"));
    });
  });
  // Past-day unfinished work belongs in Loose Ends. Do not duplicate that queue
  // below today's task list; the header pill is its single visible entry point.

  // The "Pushed" section is DELETED (C3). A pushed task no longer sits on this day in a
  // greyed limbo with a copy of itself on tomorrow — it moved, so it is on tomorrow and
  // this day shows the amber "Rescheduled away" entry below, which is the same story
  // told once instead of twice.

  // Rescheduled away (amber) — parity with the timeline view's bottom section.
  const rescheduledAwayItems=(window.blockStore&&typeof window.blockStore.getByType==="function")
    ? window.blockStore.getByType("block")
        .filter(b=>b&&!b.deleted_at&&(b.properties||{}).kind==="reschedule_tombstone"&&!(b.properties||{}).poolOrigin&&(b.date===viewDate||!b.date))
        .sort((a,b)=>String((a.properties||{}).title||"").localeCompare(String((b.properties||{}).title||"")))
    : [];
  if(rescheduledAwayItems.length){
    section("Rescheduled away",rescheduledAwayItems.length);
    rescheduledAwayItems.forEach(b=>{
      const p=b.properties||{};
      const el=document.createElement("div");
      el.className="it-list-item resched-away-row";
      el.innerHTML=
        '<div class="it-list-utility">'+
          '<div class="it-list-nav"><div class="grip it-list-grip" title="Fixed item">'+gripSvg+'</div></div>'+
          '<div class="it-list-check-col"><button class="chk it-list-check" title="Restore to this day">'+ckSvg+'</button></div>'+
        '</div>'+
        '<div class="bar" style="background:var(--amber,#f59e0b)"></div>'+
        '<div class="it-list-main">'+
          '<div class="it-list-title-row"><span class="ttl" title="'+escHtml(p.title||"Task")+'">'+escHtml(p.title||"Task")+'</span></div>'+
          '<div class="it-list-meta"><span class="it-list-resched-away">Rescheduled to '+escHtml(p.rescheduledTo||"another day")+'</span></div>'+
        '</div>'+
        '<div class="it-list-actions"></div>';
      el.querySelector(".it-list-check").addEventListener("click",e=>{
        e.stopPropagation();
        if(typeof restoreRescheduledAway==="function")restoreRescheduledAway(b.id);
      });
      wrap.appendChild(el);
    });
  }


  restoreDrafts?.();
}

// ======== SCHEDULE TAB ========
function buildSchedule(){
  const tl=document.getElementById("timeline");
  // One-time: accept drops of a preset task group onto empty timeline space.
  if(!tl._groupDropWired){
    tl._groupDropWired=true;
    tl.addEventListener("dragover",e=>{ if(window._dragFromTaskGroup){e.preventDefault();if(e.dataTransfer)e.dataTransfer.dropEffect="copy";} });
    tl.addEventListener("drop",e=>{ const gid=window._dragFromTaskGroup; if(!gid)return; e.preventDefault(); window._dragFromTaskGroup=null; if(typeof window.addTaskGroupToDay==="function")window.addTaskGroupToDay(gid); });
  }
  tl.innerHTML="";
  // (Phase 7) The list view is its own render surface now; it clears + rebuilds
  // #list-view itself. buildSchedule no longer clears it here nor tail-calls
  // buildListView below, so the list view builds exactly once per render.
  if(typeof buildScheduleDelegated==="function")buildScheduleDelegated();
  if(typeof buildScheduleTriage==="function")buildScheduleTriage();
  const viewDate=(__state&&__state.date)||new Date().toISOString().split("T")[0];
  // Separate done vs active vs deleted vs side-project-marked.
  // C6a: one derivation, same as buildListView. `day.done` is the compact Done
  // section with the fold widened to either parent edge, so a done RIDE-ALONG now
  // folds under its parent instead of listing as its own one-liner. Orphaned done
  // rows (parent deleted or side-project-flagged) stay listed so they aren't lost.
  const day=DCC.TaskModel.selectDay(scheduled,viewDate,{waitingRows:window.blockStore ? window.blockStore.getByType("block") : []});
  const vis=day.visible;                 // Hide side-project-marked items from the schedule
  // day.done PLUS day.nestedDone. Unlike the list view, this surface renders two flat
  // populations (compact Done one-liners + open cards) and never nests anything, so a done row
  // that the list view shows nested under its parent has no home here at all -- it would
  // render on no row. Base listed it, so it is listed. The fold (day.folded) is still excluded,
  // because those rows genuinely do live in the parent's detail panel.
  const doneItems=day.done.concat(day.nestedDone);
  const triageDoneItems=typeof completedTriageTasksForDate==="function"?completedTriageTasksForDate(viewDate):[];
  // Every open visible row, INCLUDING untimed ones — this retired "plan" timeline has
  // always rendered them (at 00:00), unlike the list view. `day.open` would drop them,
  // so this stays the wider selector on purpose.
  const activeItems=DCC.TaskModel.selectOpen(vis);
  // Tasks originally on this day that were rescheduled AWAY to another date. The
  // move leaves a "reschedule_tombstone" block on this day carrying the
  // destination; we render it amber at the bottom.
  const rescheduledAwayItems=(window.blockStore&&typeof window.blockStore.getByType==="function")
    ? window.blockStore.getByType("block")
        .filter(b=>b&&!b.deleted_at&&(b.properties||{}).kind==="reschedule_tombstone"&&!(b.properties||{}).poolOrigin&&(b.date===viewDate||!b.date))
        .sort((a,b)=>String((a.properties||{}).title||"").localeCompare(String((b.properties||{}).title||"")))
    : [];

  // Schedule block section headers
  const schedBlocks=(DCC.TimeBlocks&&DCC.TimeBlocks.forDate)
    ? DCC.TimeBlocks.forDate((__state&&__state.schedule&&(__state.schedule.timeBlocks||__state.schedule.blocks))||[],viewDate)
    : [];
  let blockPtr=0;
  function parseHHMM(t){const[h,m]=t.split(':').map(Number);return h*60+m;}
  function injectBlockHeaders(beforeMin){
    while(blockPtr<schedBlocks.length&&parseHHMM(schedBlocks[blockPtr].start)<=beforeMin){
      const blk=schedBlocks[blockPtr];
      const hdr=document.createElement('button');hdr.type='button';hdr.className='time-block-divider variant-'+DCC.TimeBlocks.DIVIDER_VARIANT;hdr.dataset.blockId=blk.id||'';
      hdr.innerHTML='<strong>'+escHtml(blk.name)+'</strong><small>'+escHtml(DCC.TimeBlocks.rangeLabel(blk))+'</small>';
      hdr.addEventListener('click',()=>openBlockEditor(blk.id||null));
      tl.appendChild(hdr);tl.appendChild(timeBlockDropZoneEl(blk));blockPtr++;
    }
  }

  const petPrivacyChip=ev=>{
    if(!ev||isFixed(ev))return "";
    const visibility=ev.publicVisibility==="private"?"private":"public";
    const label=visibility==="private"?"Private":"Public";
    return '<button class="pet-privacy-toggle '+visibility+'" type="button" data-pet-privacy-id="'+String(ev.id).replace(/"/g,'&quot;')+'" title="Toggle Pet Home sharing">'+label+'</button>';
  };

  // Render done items as compact one-liners
  const completionsData = (__state && __state.completions && __state.completions.tasks) || [];
  const reviewedState = loadReviewed();
  doneItems.forEach(ev=>{
    const c=cfg(ev.type);const evSrcTag=srcTag(ev.source);
    const bountyDoneCount=typeof getBountyCountForTask==="function"?getBountyCountForTask(ev.id):((typeof isBountyTask==="function"&&isBountyTask(ev.id))?1:0);
    const bountyDoneMeta=typeof getBountyMetaForTask==="function"?getBountyMetaForTask(ev.id):{hasSponsor:false,sponsorName:""};
    // Check if this task was auto-completed and needs review
    const comp = completionsData.find(t => t.task_id === ev.id);
    const needsReview = comp && comp.needs_review && !reviewedState[ev.id];
    const reviewBadgeHtml = needsReview ?
      '<span class="review-badge" data-review-id="'+ev.id+'" data-review-type="task" data-evidence="'+(comp.evidence_summary||'Auto-detected by sweep').replace(/"/g,'&quot;')+'" data-evidence-link="'+(comp.evidence_link||'').replace(/"/g,'&quot;')+'" title="Auto-completed -- click to review">Needs Review</span>' : '';
    const el=renderCompactRow({task:ev,
      dataset:{id:ev.id},
      timeStr:f12(ev.start).replace(/ (AM|PM)/,""),
      checkTitle:"Uncheck",
      barColor:taskTagColor(ev)||c.color,
      title:ev.title,
      chipsHtml:
        (bountyDoneCount?'<span class="bounty-chip done'+(bountyDoneMeta.hasSponsor?' bounty-chip-sponsor':'')+'"'+(bountyDoneMeta.hasSponsor?' title="'+("Bounty from "+(bountyDoneMeta.sponsorName||"a visitor")).replace(/"/g,'&quot;')+'"':'')+'>Bounty x'+Math.pow(2,bountyDoneCount)+'</span>':'')+
        reviewBadgeHtml+
        evSrcTag+
        petPrivacyChip(ev),
      timeRange:f12(ev.start)+' - '+f12(ev.end),
      onCheck:()=>toggleDone(ev.id),
      afterRender:el=>{const rb=el.querySelector(".review-badge");if(rb)rb.addEventListener("click",e=>{e.stopPropagation();openReviewPopover(rb)});}
    });
    tl.appendChild(el);
  });

  // Render triage items completed on the viewed date as compact rows
  triageDoneItems.forEach(ev=>{
    const dt=new Date(ev.completedAt);
    const hhmm=!isNaN(dt)?String(dt.getHours()).padStart(2,"0")+":"+String(dt.getMinutes()).padStart(2,"0"):"";
    const timeStr=hhmm?f12(hhmm):"Done";
    const el=renderCompactRow({
      dataset:{triageDoneId:ev.triageId},
      timeStr:timeStr.replace(/ (AM|PM)/,""),
      checkTitle:"Completed triage",
      barColor:"var(--purple,#a78bfa)",
      // renderCompactRow's contract is "caller decides escaping" (itinerary-card.js),
      // and a triage title is third-party text (swept Gmail subjects, Slack message bodies) and a handled one now PERSISTS server-side, so it replays here on every device on every load.
      title:DCC.esc(ev.title),
      chipsHtml:'<span class="tag tag-task" style="background:var(--purple-bg,rgba(168,85,247,0.1));color:var(--purple,#a78bfa)">Triage</span>',
      timeRange:timeStr
    });
    tl.appendChild(el);
  });

  // Render side projects completed on the viewed date as compact rows
  const doneTrivials=(typeof loadTrivialTasks==='function'?loadTrivialTasks():[])
    .filter(t=>t.done&&t.doneAt&&new Date(t.doneAt).toISOString().split("T")[0]===viewDate);
  doneTrivials.forEach(t=>{
    const dt=new Date(t.doneAt);
    const hhmm=String(dt.getHours()).padStart(2,"0")+":"+String(dt.getMinutes()).padStart(2,"0");
    const timeStr=f12(hhmm);
    const el=renderCompactRow({
      dataset:{trivId:t.id},
      timeStr:timeStr.replace(/ (AM|PM)/,""),
      checkTitle:"Uncheck",
      barColor:"var(--cyan,#22d3ee)",
      title:t.text,
      chipsHtml:'<span class="tag tag-task" style="background:rgba(34,211,238,0.15);color:var(--cyan,#22d3ee)">Side Project</span>',
      timeRange:timeStr,
      onCheck:()=>toggleTrivialTask(t.id)
    });
    tl.appendChild(el);
  });

  // Divider between done and active
  if((doneItems.length||triageDoneItems.length||doneTrivials.length)&&activeItems.length){
    const d=document.createElement("div");d.className="divider";d.innerHTML='<span>Up Next</span>';tl.appendChild(d);
  }


  // The timeline pill is a focus marker. Prefer an explicitly pinned task, then
  // an actively tracked task, then the first open itinerary item.
  const isToday = __state && __state.date === new Date().toISOString().split("T")[0];
  const _pinnedActiveId = (typeof getPinnedActiveId === "function") ? getPinnedActiveId() : null;
  const _pinnedActiveExists = !!(_pinnedActiveId && activeItems.some(ev => ev.id === _pinnedActiveId));
  const _trackedFocus = activeItems.find(ev => !!ev.startedAt);
  // C6a: `!isNested`, not `!ev.subtaskOf`. Pinning a ride-along as the day's focus is
  // as meaningless as pinning a subtask, and the subtaskOf-only test let one through.
  const _defaultFocusId = (activeItems.find(ev => !DCC.TaskModel.isNested(ev) && pointEligible(ev)) || activeItems[0] || {}).id;
  const _focusActiveId = _pinnedActiveExists ? String(_pinnedActiveId) : (_trackedFocus ? String(_trackedFocus.id) : (_defaultFocusId ? String(_defaultFocusId) : null));

  // Subtasks render through the SAME renderItineraryCard as normal tasks, tagged
  // variant:"sub" (lighter card, pie-slice chip, no clock while timeless). All the
  // wiring below — open-space click, radial, drag, checkbox — therefore applies to
  // subtasks for free, so future normal-task changes reach subtasks automatically.
  // Delegated collapse toggle: one listener handles every wrap/subtask chevron.
  if(!tl._collapseWired){tl._collapseWired=true;tl.addEventListener("click",e=>{const b=e.target.closest&&e.target.closest(".wrap-collapse");if(!b)return;e.stopPropagation();const item=b.closest("[data-id]");if(item&&typeof toggleCollapsed==="function"){toggleCollapsed(item.dataset.id);render("schedule");}});}

  // Render active/upcoming items as full cards; nested subtasks as a lighter card variant.
  // pool:activeItems, NOT vis. This surface renders OPEN rows only and a done parent shows
  // as a childless compact row in the Done section -- so a row whose parent is done has no
  // parent rendering anywhere here and must still be promoted, or the open work renders
  // NOWHERE. (The list view is the surface that shows a done parent inline with its open
  // children nested beneath it, and that one pools on `visible`.)
  DCC.TaskModel.selectTree(activeItems,{pool:activeItems}).forEach(node=>{
    const ev=node.ev;
    const isSubNode = node.rel==="subtask";
    // Nested rows sit under their parent — they must not flush a block-time header.
    if(node.depth===0)injectBlockHeaders(pt(ev.start));
    const isFocusActive = isToday && _focusActiveId && String(ev.id) === _focusActiveId;
    const isPinnedActive = isToday && _pinnedActiveExists && String(_pinnedActiveId) === String(ev.id);
    const pinnedStyle = isPinnedActive && typeof getPinnedOverdueStyle === "function" ? getPinnedOverdueStyle(ev) : null;
    const active=!!isFocusActive;
    const el=renderItineraryCard(ev,{
      node:node,active:active,isPinnedActive:isPinnedActive,pinnedStyle:pinnedStyle,isToday:isToday,
      variant:isSubNode?"sub":undefined,
      canEditBounty:(typeof viewMode==="undefined"||viewMode!=="archive"),
      bw:(typeof wrapBandwidth==="function")?wrapBandwidth(ev,scheduled):null
    });
    // Placeholder task (from a preset group): distinct look + click opens the swap menu.
    if(ev.isPlaceholder){
      el.classList.add("placeholder-task");
      el.addEventListener("click",e=>{
        if(e.target.closest("button,input,.chk,.chk-quick,.dbtn,.dbadge,.start-time,.btn-add-menu,.card-tags-toggle"))return;
        e.stopPropagation();
        if(typeof window.openPlaceholderSwap==="function")window.openPlaceholderSwap(ev);
      });
    }
    // Reflow-fixed but not user-movable (ooo/break) and locked tasks can't be
    // dragged; they stay valid drop targets so tasks position around them.
    // Meetings ARE user-movable (drag re-times them manually — see drag.js dDrop).
    if(userMovable(ev)&&!ev._locked){el.draggable=true;el.addEventListener("dragstart",e=>dStart(e,ev.id));el.addEventListener("dragend",dEnd);}
    el.addEventListener("dragover",e=>dOver(e,ev.id));el.addEventListener("dragleave",dLeave);el.addEventListener("drop",e=>dDrop(e,ev.id));

    // Event listeners
    const _q=el.querySelector(".quick-complete-control");
    const completeNow=()=>toggleDone(ev.id);
    const completeBlocked=(typeof shellCompleteBlocked==="function")&&shellCompleteBlocked(ev);
    bindQuickCompleteControl(_q,completeNow,completeBlocked?completeNow:()=>openDoneModal(ev.id,ev.title,completeNow,ev));
    const tagToggle=el.querySelector(".card-tags-toggle");
    if(tagToggle)tagToggle.addEventListener("click",e=>{e.stopPropagation();toggleTagsExpanded(ev.id);if(typeof render==='function')render();});
    el.querySelectorAll(".dbtn").forEach(b=>b.addEventListener("click",e=>{e.stopPropagation();adjustDur(b.dataset.id,parseInt(b.dataset.d))}));
    const stSpan=el.querySelector(".start-time");if(stSpan){stSpan.addEventListener("click",e=>{e.stopPropagation();if(typeof openSchedulePopover==="function")openSchedulePopover({mode:"reschedule",id:ev.id,anchorEl:stSpan,view:"time"});});}
    // All task-bar duration badges use the existing presets.
    const dbadge=el.querySelector(".dbadge");
    if(dbadge)dbadge.addEventListener("click",e=>{e.stopPropagation();openDurPopover(ev,dbadge);});
    const sb=el.querySelector(".btn-schedule");if(sb)sb.addEventListener("click",e=>{e.stopPropagation();if(typeof openSchedulePopover==="function")openSchedulePopover({mode:"reschedule",id:ev.id,anchorEl:sb,view:"date"});});
    const pb=el.querySelector(".btn-task-radial");if(pb)pb.addEventListener("click",e=>{e.stopPropagation();openTaskRadial(ev,pb)});
    // Row-level quick add opens the existing universal placement popover.
    const am=el.querySelector(".row-add-menu");
    if(am)am.addEventListener("click",e=>{e.stopPropagation();if(typeof openSubtaskAdd==="function")openSubtaskAdd(ev.id,am);else if(typeof openAddModal==="function")openAddModal(ev.id,ev.title);});
    const bb=el.querySelector(".btn-bounty");if(bb)bb.addEventListener("click",e=>{e.stopPropagation();if(typeof placeBounty==="function")placeBounty(bb.dataset.bountyId)});
    // PIN 1: click the timeline dot to pin this task as "active" (top-level only —
    // pinning a nested subtask as the day's focus is meaningless).
    const tnode=el.querySelector(".tl-node");
    if(tnode&&!isMeeting(ev)&&!isNested(ev)){
      tnode.style.cursor="pointer";
      tnode.title="Click to pin as your active task";
      tnode.addEventListener("click",e=>{e.stopPropagation();if(typeof togglePinnedActiveId==="function")togglePinnedActiveId(ev.id);});
    }
    // Drag the live now-pill onto any task to make that task your pinned-active
    // one. The pill is the .tl-node.active that carries the time text; dragging
    // it sets _dragNowPill so dDrop pins instead of reordering (see drag.js).
    const nowPill=el.querySelector(".tl-node.active");
    if(nowPill&&nowPill.querySelector(".tl-now-time")&&isToday){
      nowPill.draggable=true;
      nowPill.style.cursor="grab";
      nowPill.title="Drag onto the task you're working on, or click to pin/unpin";
      nowPill.addEventListener("dragstart",e=>{
        e.stopPropagation();
        window._dragNowPill=true;
        e.dataTransfer.effectAllowed="move";
        try{e.dataTransfer.setData("text/plain","__nowpill__");}catch(_){}
      });
      nowPill.addEventListener("dragend",e=>{
        window._dragNowPill=false;
        document.querySelectorAll(".pin-drop-target").forEach(x=>x.classList.remove("pin-drop-target"));
      });
    }
    const db=el.querySelector(".btn-del-task");if(db)db.addEventListener("click",e=>{e.stopPropagation();openDeleteConfirm(db.dataset.delId)});
    // Subtask and trivial task management moved to Add Items modal (openAddModal)
    el.querySelector(".card").addEventListener("click",e=>{if(e.target.closest(".chk")||e.target.closest(".chk-quick")||e.target.closest(".dbtn")||e.target.closest(".dbadge")||e.target.closest(".dur-popover")||e.target.closest(".grip")||e.target.closest(".work-action-btn")||e.target.closest(".btn-repeat-resp")||e.target.closest(".btn-move-menu")||e.target.closest(".move-menu-popup")||e.target.closest(".btn-del-task")||e.target.closest(".btn-lock")||e.target.closest(".btn-bounty")||e.target.closest(".btn-schedule")||e.target.closest(".btn-add-menu")||e.target.closest(".add-menu-popup")||e.target.closest(".wrap-collapse")||e.target.closest(".itinerary-reactions")||e.target.closest(".card-triv-section")||e.target.closest(".start-time")||e.target.closest(".waiting-pill")||e.target.closest(".ttl"))return;if(typeof openAddModal==="function")openAddModal(ev.id,ev.title);});

    // Inline title edit — click title to rename, blur/Enter to save
    if(!isMeeting(ev)){
      const ttlSpan=el.querySelector(".ttl");
      if(ttlSpan){
        ttlSpan.style.cursor="text";
        ttlSpan.setAttribute("title",ev.type==='workout'?"Open workout plan and tracking":"Click to rename");
        ttlSpan.addEventListener("click",e=>{
          e.stopPropagation();
          if(ev.type==='workout'&&window.DCC?.Workout){openTaskNotes(ev);return;}
          const inp=document.createElement("input");
          inp.type="text";
          inp.className="ttl-edit";
          inp.value=ev.title;
          inp.style.cssText="background:transparent;border:none;border-bottom:1px solid var(--accent);color:inherit;font:inherit;font-size:inherit;outline:none;padding:0 2px;min-width:60px;max-width:260px;width:"+(Math.max(60,ttlSpan.offsetWidth+20))+"px";
          ttlSpan.replaceWith(inp);
          inp.focus();inp.select();
          let saved=false;
          function save(){
            if(saved)return;saved=true;
            const newTitle=inp.value.trim();
            if(newTitle&&newTitle!==ev.title){
              const task=scheduled.find(s=>s.id===ev.id);
              if(task){
                task.title=newTitle;
                if(typeof _persistTaskTitle==="function")_persistTaskTitle(ev.id,newTitle);
                if(typeof isBountyTask==="function"&&isBountyTask(ev.id)&&typeof saveBountyState==="function")saveBountyState();
                if(typeof showToast==="function")showToast("Title updated","success");
              }
            }
            render();
          }
          inp.addEventListener("keydown",e2=>{
            if(e2.key==="Enter"){e2.preventDefault();save();}
            if(e2.key==="Escape"){saved=true;render();}
          });
          inp.addEventListener("blur",save);
        });
      }
    }

    // Edge tab toggle listeners
    el.querySelectorAll(".edge-tab").forEach(tab=>{
      tab.addEventListener("click",e=>{
        e.stopPropagation();
        const edgeType=tab.dataset.edge;
        const panel=el.querySelector('.edge-panel[data-panel="'+edgeType+'"]');
        if(!panel)return;
        tab.classList.toggle("open");panel.classList.toggle("open");
      });
    });

    // Schedule buttons on followup items
    el.querySelectorAll(".ei-sched").forEach(btn=>{
      btn.addEventListener("click",e=>{
        e.stopPropagation();
        const fuId=btn.dataset.fuid;
        const fu=ev.followups.find(f=>f.id===fuId);
        if(!fu)return;
        addFollowupToSchedule(fu,ev.id);
      });
    });

    // Floating prep tooltip on hover
    const tlTime=el.querySelector(".tl-time.has-prep");
    if(tlTime){
      const phIcons={task:'<svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',doc:'<svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',dash:'<svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>'};
      let floatHtml='<div class="prep-hover-label">Prep work</div>';
      ev.prep.forEach(p=>{
        const pCls=p.type==="task"?"phi-task":p.type==="dash"?"phi-dash":"phi-doc";
        const isLocal=p.href&&!p.href.startsWith("http");
        if(isLocal){
          floatHtml+='<div class="prep-hover-item" style="cursor:pointer" onclick="openPrepViewer(\''+p.href.replace(/'/g,"\\'")+'\',\''+p.title.replace(/'/g,"\\'")+'\')"><div class="phi '+pCls+'">'+(phIcons[p.type]||phIcons.doc)+'</div><span>'+p.title+'</span></div>';
        } else {
          floatHtml+='<div class="prep-hover-item"><div class="phi '+pCls+'">'+(phIcons[p.type]||phIcons.doc)+'</div><a href="'+p.href+'" target="_blank">'+p.title+'</a></div>';
        }
      });
      tlTime.addEventListener("mouseenter",()=>{
        const fl=document.getElementById("prep-float");
        fl.innerHTML=floatHtml;
        fl.style.display="block";
        fl.style.pointerEvents="auto";
        const r=tlTime.getBoundingClientRect();
        fl.style.left=r.left+"px";
        fl.style.top=(r.bottom+6)+"px";
      });
      tlTime.addEventListener("mouseleave",()=>{
        const fl=document.getElementById("prep-float");
        fl.style.display="none";
      });
    }

    tl.appendChild(el);
  });

  // Flush any remaining block headers after last active item
  injectBlockHeaders(24*60);

  // The "Pushed to Tomorrow" divider is DELETED (C3) along with the state behind it.
  // Its replacement is the amber section immediately below: same place, same shape, but
  // it lists tasks that actually LEFT this day rather than tasks pretending to.

  // Rescheduled-away items at the bottom, in amber (`.pushed` is now purely a CSS class
  // name for this compact-row treatment; there is no pushed state left).
  if(rescheduledAwayItems.length){
    const rd=document.createElement("div");rd.className="pushed-divider";rd.innerHTML='<span>Rescheduled away</span>';tl.appendChild(rd);
    const restoreArrowSvg='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M19 12H5M11 6l-6 6 6 6"/></svg>';
    rescheduledAwayItems.forEach(b=>{
      const p=b.properties||{};
      const dest=p.rescheduledTo?_prettyDateLabel(p.rescheduledTo):"another day";
      const el=renderCompactRow({
        extraClass:"pushed",
        dataset:{id:b.id},
        timeStr:"",
        checkIcon:restoreArrowSvg,
        checkTitle:"Restore to this day",
        barColor:"var(--amber,#f59e0b)",
        title:p.title||"Task",
        timeRange:'→ '+dest,
        onCheck:()=>{if(typeof restoreRescheduledAway==="function")restoreRescheduledAway(b.id);}
      });
      tl.appendChild(el);
    });
  }
  // (Phase 7) tail buildListView() removed — the list view is its own render
  // surface, built once per render by the registry. Keeping it here double-built.
  if(typeof refreshMeetingAutomationPanels==="function")refreshMeetingAutomationPanels();
}

// ======== MOVE-TO POPOVER ========
function openMoveMenu(id, anchorEl){
  document.querySelectorAll(".move-menu-popup").forEach(p=>p.remove());
  // Day moves route through the shared placement picker (moveTaskViaPlacement)
  // so the drop time is chosen the same way everywhere.
  const _mv=(dateStr,fallback)=>typeof moveTaskViaPlacement==="function"?moveTaskViaPlacement(id,dateStr):fallback(id);
  const items=[
    {label:"Tomorrow",  action:()=>_mv(_resolvedTomorrowDate(),moveTaskToTomorrow)},
    {label:"Today",     action:()=>_mv(_resolvedTodayDate(),moveTaskToToday)},
    {label:"Next week", action:()=>_mv(_nextSundayDate(),moveTaskToNextWeek)},
    {label:"Trivial",   action:()=>moveTaskToTrivial(id)},
    {label:"Move to Someday", action:()=>moveTaskToBacklog(id)}
  ];
  const pop=document.createElement("div");
  pop.className="move-menu-popup";
  items.forEach(it=>{
    const b=document.createElement("button");
    b.type="button";
    b.className="move-menu-item";
    b.textContent=it.label;
    b.addEventListener("click",e=>{e.stopPropagation();closePop();it.action();});
    pop.appendChild(b);
  });
  function closePop(){
    pop.remove();
    document.removeEventListener("click",onOutside,true);
    document.removeEventListener("keydown",onEsc,true);
  }
  function onOutside(e){if(!pop.contains(e.target)&&e.target!==anchorEl)closePop();}
  function onEsc(e){if(e.key==="Escape")closePop();}
  const rect=anchorEl.getBoundingClientRect();
  pop.style.top=(rect.bottom+6)+"px";
  pop.style.right=(window.innerWidth-rect.right)+"px";
  document.body.appendChild(pop);
  setTimeout(()=>{
    document.addEventListener("click",onOutside,true);
    document.addEventListener("keydown",onEsc,true);
  },0);
}

// ======== CONSIDER FOR TODAY TAB ========
function buildUnscheduledSuggestions(){
  const board=document.getElementById("suggestions-board");board.innerHTML="";
  const merged=consider;
  const ccBadge=document.getElementById("consider-count");if(ccBadge)ccBadge.textContent=merged.length;
  if(!merged.length){board.innerHTML='<div class="board-empty">No unscheduled suggestions.</div>';return}
  const sorted=typeof taskBankSort==="function"?taskBankSort(merged):merged;
  const nodes=DCC.TaskModel.selectTree(DCC.TaskModel.normalizeCollection(sorted),{isCollapsed:()=>false});
  nodes.forEach(node=>{const t=node.ev;
    const c=cfg(t.type);
    const stageClass=t.stage==="Backlog"?"stage-backlog":t.stage==="Next Sprint"?"stage-next":t.stage==="Tasks for Today"?"stage-today":"stage-scheduled";
    const tSrcTag=srcTag(t.source);
    const dParts=[];
    if(t.detail)dParts.push('<div class="detail-summary">'+escHtml(t.detail).replace(/\n/g,'<br>')+'</div>');
    const dLinks=[];
    if(t.notionUrl)dLinks.push('<a href="'+t.notionUrl+'" target="_blank" onclick="event.stopPropagation()"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h6v6H4z"/><path d="M14 4h6v6h-6z"/><path d="M4 14h6v6H4z"/><path d="M14 14h6v6h-6z"/></svg>Open in Notion</a>');
    if(dLinks.length)dParts.push('<div class="detail-links">'+dLinks.join('')+'</div>');
    const dMeta=[];
    if(t.stage&&t.stage!=="Priority")dMeta.push('<span>Stage: '+t.stage+'</span>');
    dMeta.push('<span>Est: '+ms(t.durMin)+'</span>');
    if(dMeta.length)dParts.push('<div class="detail-meta">'+dMeta.join('')+'</div>');
    const hasD=dParts.length>0;
    const chev='<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="transition:transform 0.2s;flex-shrink:0;opacity:0.4"><path d="M6 9l6 6 6-6"/></svg>';

    const el=document.createElement("div");el.className="board-card";el.style.cssText="flex-wrap:wrap;cursor:pointer";
    el.innerHTML=
      '<div class="bar" style="background:'+c.color+'"></div>'+
      '<div class="body">'+
        '<div class="title-row"><span class="ttl">'+escHtml(t.title)+'</span>'+tSrcTag+'</div>'+
        '<div class="meta">'+
          '<span class="tag '+c.cls+'">'+c.tag+'</span>'+
          (t.stage&&t.stage!=="Priority"?'<span class="stage-badge '+stageClass+'">'+t.stage+'</span>':'')+
          '<span>'+ms(t.durMin)+'</span>'+
        '</div>'+
      '</div>'+
      (hasD?chev:'')+
      notesButton({id: t.id, title: t.title})+
      ((window.DCCWorkSessions&&window.DCCWorkSessions.actionButtonHtml)?window.DCCWorkSessions.actionButtonHtml(t,false):'')+
      '<button class="add-btn" data-id="'+t.id+'"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M12 5v14M5 12h14"/></svg> Schedule</button>'+
      '<button class="add-btn repeat-resp-btn" data-id="'+t.id+'" title="Turn into a repeat responsibility">Repeat</button>'+
      (hasD?'<div class="detail-panel" style="width:100%;padding-left:14px"><div class="detail-inner">'+dParts.join('')+'</div></div>':'');
    const cnb=el.querySelector(".notes-btn");if(cnb)cnb.addEventListener("click",e=>{e.stopPropagation();openNotesDrawer(cnb.dataset.notesId,cnb.dataset.notesTitle)});
    el.querySelector(".add-btn").addEventListener("click",e=>{e.stopPropagation();addToSchedule(t.id)});
    const repeatBtn=el.querySelector(".repeat-resp-btn");
    if(repeatBtn)repeatBtn.addEventListener("click",e=>{e.stopPropagation();if(typeof openRepeatResponsibilityFromTask==="function")openRepeatResponsibilityFromTask(t)});
    el.addEventListener("click",e=>{if(e.target.closest(".add-btn")||e.target.closest(".work-action-btn")||e.target.closest(".notes-btn"))return;const panel=el.querySelector(".detail-panel");if(panel){panel.classList.toggle("open");const cv=el.querySelector(":scope > svg");if(cv)cv.style.transform=panel.classList.contains("open")?"rotate(180deg)":""}});
    DCC.TaskRows?.bind(el,t,{depth:node.depth,metaSelector:'.meta'});
    board.appendChild(el);
  });
}

// ======== BACKLOG TAB ========
function buildBacklog(){
  const board=document.getElementById("backlog-board");board.innerHTML="";
  // Legacy Priority-stage rows remain ordinary backlog tasks.
  const items=backlog;
  document.getElementById("backlog-count").textContent=items.length;
  if(!items.length){board.innerHTML='<div class="board-empty">No unscheduled tasks.</div>';return}
  const sorted=typeof taskBankSort==="function"?taskBankSort(items):items;
  const nodes=DCC.TaskModel.selectTree(DCC.TaskModel.normalizeCollection(sorted),{isCollapsed:()=>false});
  nodes.forEach(node=>{const t=node.ev;
    const c=cfg(t.type);
    const stageClass=t.stage==="Backlog"?"stage-backlog":t.stage==="Next Sprint"?"stage-next":t.stage==="Tasks for Today"?"stage-today":"stage-scheduled";
    const tSrcTag=srcTag(t.source);

    // Expandable detail content (description + links + meta line) + delegate state for the chip below.
    const detailParts=[];
    if(t.detail)detailParts.push('<div class="detail-summary">'+escHtml(t.detail).replace(/\n/g,'<br>')+'</div>');
    const links=[];
    if(t.notionUrl)links.push('<a href="'+t.notionUrl+'" target="_blank" onclick="event.stopPropagation()"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h6v6H4z"/><path d="M14 4h6v6h-6z"/><path d="M4 14h6v6H4z"/><path d="M14 14h6v6h-6z"/></svg>Open in Notion</a>');
    if(links.length)detailParts.push('<div class="detail-links">'+links.join('')+'</div>');
    const metaParts=[];
    metaParts.push('<span class="tag '+c.cls+'">'+c.tag+'</span>');
    if(t.stage&&t.stage!=="Priority")metaParts.push('<span class="stage-badge '+stageClass+'">'+t.stage+'</span>');
    if(tSrcTag)metaParts.push(tSrcTag);
    detailParts.push('<div class="detail-meta">'+metaParts.join('')+'</div>');

    const isDelegated=_scheduleTaskHasDelegate(t.id);
    const dependencyChip=(typeof window.taskDependencyChipHtml==="function")
      ? window.taskDependencyChipHtml({id:t._blockId||t.blockId||t.id,properties:{local_id:t.local_id||t.id}})
      : '';

    const el=document.createElement("div");el.className="board-card bc-card";el.draggable=true;
    el.addEventListener("dragstart",e=>{
      dragId=t.id;
      window._dragFromBacklog=true;
      try{e.dataTransfer.setData("text/plain",t.id);e.dataTransfer.effectAllowed="move"}catch(_){}
      el.classList.add("dragging");
    });
    el.addEventListener("dragend",()=>{
      window._dragFromBacklog=false;
      el.classList.remove("dragging");
    });

    el.innerHTML=
      '<div class="bc-row">'+
        '<div class="bar" style="background:'+c.color+'"></div>'+
        '<div class="bc-title" title="'+escHtml(t.title)+'">'+escHtml(t.title)+dependencyChip+'</div>'+
        '<span class="bc-dur">'+ms(t.durMin)+'</span>'+
        '<svg class="bc-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>'+
      '</div>'+
      '<div class="bc-expand">'+
        '<div class="detail-inner">'+detailParts.join('')+'</div>'+
        '<div class="bc-actions">'+
          '<button class="add-btn bc-act bc-act-today" data-id="'+t.id+'" title="Add to today\u2019s schedule"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M12 5v14M5 12h14"/></svg> Today</button>'+
          '<button class="bc-act bc-act-side" data-id="'+t.id+'" title="Move to side projects">Side Project</button>'+
          '<button class="bc-act bc-act-later" data-id="'+t.id+'" title="Schedule for a later date">Later\u2026</button>'+
          '<button class="bc-act bc-act-repeat" data-id="'+t.id+'" title="Turn into a repeat responsibility">Repeat</button>'+
          '<button class="bc-act bc-act-blocked" data-id="'+t.id+'" title="Choose the task that must finish first">Blocked by task</button>'+
          notesButton({id: t.id, title: t.title})+
          ((window.DCCWorkSessions&&window.DCCWorkSessions.actionButtonHtml)?window.DCCWorkSessions.actionButtonHtml(t,false):'')+
          '<button class="delegate-btn bc-act-icon" data-id="'+t.id+'" data-title="'+escHtml(t.title)+'" title="'+(isDelegated?'Edit delegated item linked to this task':'Delegate this task')+'">'+(isDelegated?'\u2713':'\u2191')+'</button>'+
          '<button class="task-bank-icon-btn bank-edit-btn" data-id="'+t.id+'" title="Edit task"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg></button>'+
          '<button class="task-bank-icon-btn danger bank-delete-btn" data-id="'+t.id+'" title="Delete task"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg></button>'+
        '</div>'+
        (typeof renderTaskBankBacklogEditForm==="function"?renderTaskBankBacklogEditForm(t):"")+
      '</div>';

    if(el.querySelector("[data-bank-edit-id]"))el.classList.add("expanded");
    const bnb=el.querySelector(".notes-btn");if(bnb)bnb.addEventListener("click",e=>{e.stopPropagation();openNotesDrawer(bnb.dataset.notesId,bnb.dataset.notesTitle)});
    el.querySelector(".delegate-btn").addEventListener("click",e=>{
      e.stopPropagation();
      const btn=e.currentTarget;
      const taskId=btn.dataset.id;
      const taskTitle=btn.dataset.title;
      const existing=window.blockStore
        ? window.blockStore.getByType("block").find(b=>(b.properties||{}).kind==="delegated_item"&&(b.properties||{}).linkedBlockId===taskId)
        : null;
      if(existing && typeof openDelegatedModal==="function"){
        openDelegatedModal(existing.id);
      } else if(typeof openDelegatedModal==="function"){
        openDelegatedModal(null,{title:"Follow up: "+taskTitle,linkedBlockId:taskId});
      }
    });
    el.querySelector(".bc-act-today").addEventListener("click",e=>{e.stopPropagation();addToSchedule(t.id)});
    el.querySelector(".bc-act-side").addEventListener("click",e=>{
      e.stopPropagation();
      if(typeof addSideProjectTask==="function")addSideProjectTask(t.title,t.durMin||30);
      if(typeof deleteTaskBankBacklogTask==="function")deleteTaskBankBacklogTask(t.id);
      if(typeof showToast==="function")showToast("Moved to Side Projects","success");
    });
    el.querySelector(".bc-act-later").addEventListener("click",e=>{
      e.stopPropagation();
      if(typeof openSchedulePicker==="function") openSchedulePicker(t.title, t.durMin);
    });
    const repeatBtn=el.querySelector(".bc-act-repeat");
    if(repeatBtn)repeatBtn.addEventListener("click",e=>{
      e.stopPropagation();
      if(typeof openRepeatResponsibilityFromTask==="function")openRepeatResponsibilityFromTask(t);
    });
    const blockedBtn=el.querySelector(".bc-act-blocked");
    if(blockedBtn)blockedBtn.addEventListener("click",e=>{
      e.stopPropagation();
      if(typeof window.openTaskDependencyModal==="function")window.openTaskDependencyModal(t._blockId||t.blockId||t.id);
    });
    const editBtn=el.querySelector(".bank-edit-btn");
    if(editBtn)editBtn.addEventListener("click",e=>{e.stopPropagation();if(typeof startTaskBankBacklogEdit==="function")startTaskBankBacklogEdit(t.id)});
    const deleteBtn=el.querySelector(".bank-delete-btn");
    if(deleteBtn)deleteBtn.addEventListener("click",e=>{
      e.stopPropagation();
      if(confirm("Delete this task from this account's bank?")&&typeof deleteTaskBankBacklogTask==="function")deleteTaskBankBacklogTask(t.id);
    });
    if(typeof bindTaskBankBacklogEditForm==="function")bindTaskBankBacklogEditForm(el,t);
    // Click anywhere on the title row toggles the expanded panel.
    el.querySelector(".bc-row").addEventListener("click",e=>{
      if(e.target.closest("button")||e.target.closest("a"))return;
      el.classList.toggle("expanded");
    });
    DCC.TaskRows?.bind(el,t,{depth:node.depth,metaSelector:'.bc-body'});
    board.appendChild(el);
  });
}

// PIN 10.A: returns true if any delegated_item is linked to this backlog task id.
function _scheduleTaskHasDelegate(taskId){
  if(!window.blockStore) return false;
  return window.blockStore.getByType("block")
    .some(b=>(b.properties||{}).kind==="delegated_item" && (b.properties||{}).linkedBlockId===taskId);
}

// The shared header has its own lifecycle: Working Queue can be usable before
// the day snapshot arrives, and scoped view renders must not strand the header.
let _dayProgressStatus="loading";
function refreshDayProgress(status){
  if(status)_dayProgressStatus=status;
  buildProgress();
}
window.addEventListener("dcc:day-data-ready",event=>refreshDayProgress(event.detail?.available===false?"error":"ready"));
window.addEventListener("dcc:view-date-changed",event=>refreshDayProgress(event.detail?.blocksLoaded===false?"error":"ready"));

function progressActualModel(){
  const P=window.DCC&&DCC.ProgressActual,A=window.DCC&&DCC.ActualProjection;
  if(!P||!A)return null;
  const date=_schedViewDate(),bs=window.blockStore;
  const entries=bs&&bs.getTimeEntries?bs.getTimeEntries(date):[];
  const active=window.DCCWorkSessions?DCCWorkSessions.activeTasks():[];
  const model=P.model(entries,active,{date,zone:A.appTimeZone(),projection:A,policy:window.DCCWorkCheckInPolicy});
  const day=actualDayProjection();
  model.knownMin=day?.knownMin||0;
  model.unplannedMin=day?.unmatchedMin||0;
  // Legacy sessions are minutes only. They never acquire a made-up clock slot.
  if(day)for(const task of day.byId.values())for(const seg of task.unpositioned)if(seg.source==="legacy")model.unplacedMin+=seg.durMin;
  return model;
}
function buildProgressActual(model,start,total){
  const track=document.getElementById("pactual"),note=document.getElementById("pactual-note");
  if(!track||!note)return;
  track.replaceChildren();
  if(!model){note.textContent="Activity is loading…";return;}
  const A=DCC.ActualProjection;
  const laneCount=Math.max(1,model.lanes);
  model.segments.forEach(seg=>{
    const task=(typeof scheduled!=="undefined"?scheduled:[]).find(t=>t.id===seg.taskId||t._blockId===seg.taskId);
    const block=window.blockStore&&blockStore.get(seg.taskId);
    const p=block&&block.properties||{};
    const ev=task||{id:seg.taskId,title:seg.title,type:p.type||"task",tags:p.tags||[]};
    const button=document.createElement("button");
    button.type="button";button.className="progress-actual-segment"+(seg.live?" live":"");
    button.dataset.entryId=seg.id;
    const color=typeof taskTagColor==="function"&&taskTagColor(ev)||cfg(ev.type).color;
    button.style.cssText="left:"+((seg.startMin-start)/total*100)+"%;width:"+((seg.endMin-seg.startMin)/total*100)+"%;--lane-top:"+(seg.lane/laneCount*100)+"%;--lane-height:"+(100/laneCount)+"%;background:"+color;
    const timing=(seg.clockLabel||A.clock(seg.startMin)+" – "+A.clock(seg.endMin))+" · "+A.minutes(seg.endMin-seg.startMin)+(seg.live?" · Ongoing":" · Recorded");
    button.setAttribute("aria-label",seg.title+" · "+timing);
    _bindProgressTooltip(button,{title:seg.title},timing);
    if(block&&typeof openAddModal==="function")button.addEventListener("click",()=>openAddModal(p.local_id||block.id,seg.title));
    track.appendChild(button);
  });
  const notes=[A.minutes(model.knownMin||0)+" recorded actual."];
  if(model.unplannedMin)notes.push(A.minutes(model.unplannedMin)+" unplanned activity.");
  if(!model.segments.length)notes.push("No timed activity recorded for this day.");
  if(model.segments.some(s=>s.live))notes.push("Dashed segments are ongoing work.");
  if(model.unplacedMin)notes.push(A.minutes(model.unplacedMin)+" recorded without a reliable clock time.");
  if(model.clockChange)notes.push("Clock changes: segments split at the offset change; repeated clock times use separate lanes. Tooltips include the time zone. Clock-only entries on this day remain unpositioned.");
  if(model.unknownMin)notes.push(A.minutes(model.unknownMin)+" unknown time (not focused work).");
  const message=notes.join(" ");
  if(note.textContent!==message)note.textContent=message;
  note.hidden=!notes.length;
}
document.getElementById("progress-hide-actual-details")?.addEventListener("click",()=>DCC.nav.setActual(false));
document.getElementById("day-progress-title")?.addEventListener("click",event=>{
  const toggle=event.currentTarget,bars=document.getElementById("day-progress-bars");
  const expanded=bars.hidden;
  bars.hidden=!expanded;
  toggle.setAttribute("aria-expanded",String(expanded));
});
window.addEventListener("dcc:work-session-changed",()=>buildProgress());

// The compact itinerary view consumes the same evidence as the detailed view.
function buildFocusProgress(dayItems,activity){
  const F=window.DCC?.FocusProgress,A=window.DCC?.ActualProjection;
  if(!F||!A)return;
  const date=_schedViewDate(),zone=A.appTimeZone();
  const now=DCC.ProgressActual.parts(new Date(),zone);
  const planned=dayItems.filter(ev=>!ev.untimed&&!_isShellEv(ev)).map(ev=>({...ev,
    startMin:DCC.TimeBlocks.minutes(ev.start,false),endMin:DCC.TimeBlocks.minutes(ev.end,true)}));
  const timeBlocks=DCC.TimeBlocks.forDate((typeof __state!=="undefined"&&__state?.schedule?.timeBlocks)||
    (typeof __state!=="undefined"&&__state?.schedule?.blocks)||[],date)
    .map(block=>({...block,startMin:DCC.TimeBlocks.minutes(block.start,false),endMin:DCC.TimeBlocks.minutes(block.end,true)}));
  const taskFor=span=>span.taskId?(scheduled.find(t=>t.id===span.taskId||t._blockId===span.taskId)||null):span;
  const blockFor=span=>span.taskId&&window.blockStore?blockStore.get(span.taskId):null;
  F.render({document,status:"ready",planned,activity,timeBlocks,nowMinute:now.date===date?now.minute:null,
    clock:A.clock,minutes:A.minutes,bindTooltip:_bindProgressTooltip,
    color:span=>{
      const task=taskFor(span),p=blockFor(span)?.properties||{};
      const ev=task||{type:p.type||"task",tags:p.tags||[]};
      return (typeof taskTagColor==="function"&&taskTagColor(ev))||cfg(ev.type||"task").color;
    },
    openTask:span=>{
      const task=taskFor(span),block=blockFor(span);
      if(task&&typeof openAddModal==="function")return openAddModal(task.id,task.title);
      if(block&&!block.deleted_at&&typeof openAddModal==="function")return openAddModal(block.properties?.local_id||block.id,span.title);
      // Historical evidence survives a removed task and still has readable details.
      const body=document.createElement("p");
      body.textContent=(span.clockLabel||A.clock(span.startMin)+" to "+A.clock(span.endMin))+" · Tracked activity. The original task is unavailable.";
      DCC.modal({title:span.title,body});
    }});
}


// ======== PROGRESS ========
const DAY_PROGRESS_VARIANT="quiet-axis";

function _progressRange(dayItems,state){
  const schedule=(state&&state.schedule)||{};
  const workingHours=schedule.working_hours||{};
  let start=pt(workingHours.start||schedule.day_start||"07:00");
  let end=pt(workingHours.end||schedule.end_time||"17:30");
  (dayItems||[]).forEach(ev=>{
    const itemStart=pt(ev&&ev.start),itemEnd=pt(ev&&ev.end);
    if(itemEnd<=itemStart)return;
    start=Math.min(start,itemStart);
    end=Math.max(end,itemEnd);
  });
  if(end<=start)end=start+60;
  return {start,end,total:end-start};
}

function _progressLocalDateKey(value){
  const date=value instanceof Date?value:new Date(value);
  if(Number.isNaN(date.getTime()))return "";
  if(typeof window!=="undefined"&&window.DCC?.ProgressActual)return DCC.ProgressActual.parts(date,DCC.ActualProjection.appTimeZone()).date;
  return date.getFullYear()+"-"+String(date.getMonth()+1).padStart(2,"0")+"-"+String(date.getDate()).padStart(2,"0");
}

function _progressNowPercent(dateKey,nowValue,start,end){
  const nowDate=nowValue instanceof Date?nowValue:new Date(nowValue);
  if(Number.isNaN(nowDate.getTime())||dateKey!==_progressLocalDateKey(nowDate)||end<=start)return null;
  const nowMinutes=typeof window!=="undefined"&&window.DCC?.ProgressActual?DCC.ProgressActual.parts(nowDate,DCC.ActualProjection.appTimeZone()).minute:nowDate.getHours()*60+nowDate.getMinutes();
  if(nowMinutes<start||nowMinutes>end)return null;
  return Math.max(0,Math.min(100,((nowMinutes-start)/(end-start))*100));
}

function updateProgressNow(nowValue){
  const marker=document.getElementById("pnow"),track=document.getElementById("ptrack");
  if(!marker||!track)return;
  const start=Number(track.dataset.startMin),end=Number(track.dataset.endMin);
  const nowDate=nowValue instanceof Date?nowValue:new Date();
  const pct=_progressNowPercent(track.dataset.date||"",nowDate,start,end);
  marker.hidden=pct===null;
  if(pct===null)return;
  marker.style.left=pct+"%";
  const label="Current time "+f12(fmt(DCC.ProgressActual.parts(nowDate,DCC.ActualProjection.appTimeZone()).minute));
  marker.title=label;
  marker.setAttribute("aria-label",label);
}

function buildProgress(){
  const track=document.getElementById("ptrack");
  if(!track)return;
  const ready=_dayProgressStatus==="ready";
  const actualTrack=document.getElementById("pactual");
  track.setAttribute("aria-busy",String(_dayProgressStatus==="loading"));
  if(actualTrack)actualTrack.setAttribute("aria-busy",String(_dayProgressStatus==="loading"));
  if(!ready){
    if(window.DCC?.FocusProgress)DCC.FocusProgress.render({document,status:_dayProgressStatus});
    if(_progressTooltipClose)_progressTooltipClose();
    track.replaceChildren();if(actualTrack)actualTrack.replaceChildren();
    delete track.dataset.date;delete track.dataset.startMin;delete track.dataset.endMin;
    track.setAttribute("aria-label",_dayProgressStatus==="error"?"Day plan unavailable":"Day plan loading");
    const rails=document.getElementById("prails");if(rails){rails.replaceChildren();rails.style.display="none";}
    const marker=document.getElementById("pnow");if(marker)marker.hidden=true;
    for(const id of ["pstart","pend"]){const label=document.getElementById(id);if(label){label.textContent="";label.removeAttribute("datetime");}}
    document.getElementById("ppct").textContent=_dayProgressStatus==="error"?"Unavailable":"Loading…";
    const note=document.getElementById("pactual-note");
    if(note){const message=_dayProgressStatus==="error"?"Day activity unavailable. Reload to try again.":"Loading day activity…";if(note.textContent!==message)note.textContent=message;note.hidden=false;}
    return;
  }
  const focused=document.activeElement;
  const focusTrack=focused?.closest?.("#ptrack, #pactual");
  const focusKey=focusTrack?(focused.dataset.progressKey||focused.dataset.entryId):null;
  if(_progressTooltipClose)_progressTooltipClose();
  const dayItems=DCC.TaskModel.selectDayScoped(scheduled); // Unscheduled-everywhere rows aren't today's plan
  const activity=progressActualModel();
  buildFocusProgress(dayItems,activity);
  const rangeItems=dayItems.concat(activity?activity.segments.map(s=>({start:s.startMin,end:s.endMin})):[]);
  const range=_progressRange(rangeItems,typeof __state!=="undefined"?__state:null);
  const ds=range.start,de=range.end,tot=range.total;
  const stateDate=(typeof __state!=="undefined"&&__state&&__state.date)||"";
  const viewKey=(typeof viewDate!=="undefined"&&viewDate)||stateDate;
  const box=track.closest(".progress-box");
  if(box)box.dataset.variant=DAY_PROGRESS_VARIANT;
  track.dataset.startMin=String(ds);
  track.dataset.endMin=String(de);
  track.dataset.date=viewKey;
  track.setAttribute("aria-label","Schedule from "+f12(fmt(ds))+" to "+f12(fmt(de))+". Select a task segment for details.");
  const startLabel=document.getElementById("pstart"),endLabel=document.getElementById("pend");
  if(startLabel){startLabel.textContent=f12(fmt(ds));startLabel.dateTime=fmt(ds);}
  if(endLabel){endLabel.textContent=de===1440?"12:00 AM (+1 day)":f12(fmt(de));endLabel.dateTime=fmt(de%1440);}
  track.innerHTML="";
  let cursor=ds;
  dayItems.slice().sort((a,b)=>pt(a.start)-pt(b.start)||pt(a.end)-pt(b.end)).forEach(ev=>{
    const rawStart=pt(ev.start),rawEnd=pt(ev.end);
    if(rawEnd<=rawStart||rawEnd<=ds||rawStart>=de)return;
    const s=Math.max(ds,rawStart),e=Math.min(de,rawEnd);
    if(s>cursor)addPS(track,cursor,s,"Free","rgba(255,255,255,0.08)",false,tot);
    const visibleStart=Math.max(s,cursor);
    if(e<=visibleStart)return;
    // Shells are wrappers, not work: their own slot stays near-empty in the
    // main row; the rail underneath (buildShellRails) marks the whole span.
    if(_isShellEv(ev))addPS(track,visibleStart,e,"⟦ "+ev.title+" ⟧","rgba(226,232,240,0.10)",isDone(ev),tot,ev);
    else addPS(track,visibleStart,e,ev.title,cfg(ev.type).color,isDone(ev),tot,ev);
    cursor=Math.max(cursor,e);
  });
  if(cursor<de)addPS(track,cursor,de,"Free","rgba(255,255,255,0.08)",false,tot);
  buildShellRails(dayItems,ds,tot);
  buildProgressActual(activity,ds,tot);
  // Shells are wrappers, not tasks — they don't count toward the day's done tally.
  const counted=dayItems.filter(ev=>!_isShellEv(ev));
  const dc=DCC.TaskModel.selectDone(counted).length;
  // "done" is a span so the one-line itinerary bar can drop it on narrow screens.
  const ppct=document.getElementById("ppct"),pct=Math.round(dc/(counted.length||1)*100);
  ppct.innerHTML=dc+"/"+counted.length+'<span class="ppct-done"> done</span> · '+pct+"%";
  ppct.title=dc+" of "+counted.length+" done · "+pct+"%";
  updateProgressNow();
  if(focusTrack&&focusKey){
    const replacement=Array.from(document.getElementById(focusTrack.id).querySelectorAll("button")).find(b=>(b.dataset.progressKey||b.dataset.entryId)===focusKey);
    (replacement||document.getElementById("day-progress-title"))?.focus({preventScroll:true});
  }
}
function _isShellEv(ev){
  return (window.TaskTypes&&window.TaskTypes.isRollup(ev))||String(ev.type||"").toLowerCase()==="shell";
}
// One silver rail per shell under the track, spanning the shell's slot plus
// every ride-along child (wrapId), so the wrapper reads as a grouping, not a task.
function buildShellRails(dayItems,ds,tot){
  const rails=document.getElementById("prails");if(!rails)return;
  rails.innerHTML="";
  const shells=dayItems.filter(_isShellEv);
  rails.style.display=shells.length?"":"none";
  shells.forEach(sh=>{
    let s=pt(sh.start),e=pt(sh.end);
    dayItems.filter(c=>c.wrapId===sh.id).forEach(c=>{s=Math.min(s,pt(c.start));e=Math.max(e,pt(c.end));});
    s=Math.max(ds,s);e=Math.min(ds+tot,e);
    if(e<=s)return;
    const seg=document.createElement("div");seg.className="prail-seg"+(isDone(sh)?" done":"");
    seg.style.cssText="left:"+(((s-ds)/tot)*100)+"%;width:"+(((e-s)/tot)*100)+"%";
    const tip=document.createElement("div");tip.className="tip";
    tip.textContent="⟦ "+sh.title+" ⟧ ("+ms(e-s)+")"+(isDone(sh)?" ✓":"");
    seg.appendChild(tip);
    rails.appendChild(seg);
  });
}
let _progressTooltipClose=null;
function _progressSummary(ev){
  const value=[ev.detail,ev.description,ev.notes].find(value=>typeof value==="string"&&value.trim());
  const text=(value||"").replace(/\s+/g," ").trim();
  return text.length>240?text.slice(0,237).trimEnd()+"…":text;
}
function _bindProgressTooltip(seg,ev,time){
  let tip=null,leaveTimer=null,anchorRect=null;
  function close(){
    clearTimeout(leaveTimer);
    if(!tip)return;
    tip.remove();tip=null;
    seg.removeAttribute("aria-describedby");
    document.removeEventListener("keydown",onKey,true);
    document.removeEventListener("pointerdown",onOutside,true);
    window.removeEventListener("scroll",onScroll,true);
    window.removeEventListener("resize",close);
    if(_progressTooltipClose===close)_progressTooltipClose=null;
  }
  function onKey(event){if(event.key==="Escape")close();}
  function onOutside(event){if(!seg.contains(event.target)&&!tip.contains(event.target))close();}
  function onScroll(event){
    if(!tip||tip.contains(event.target))return;
    const rect=seg.getBoundingClientRect();
    // Ignore unrelated/pending scroll events that did not move the anchor.
    if(rect.top!==anchorRect.top||rect.left!==anchorRect.left)close();
  }
  function cancelLeave(){clearTimeout(leaveTimer);}
  function leave(){
    cancelLeave();
    leaveTimer=setTimeout(()=>{
      if(tip&&document.activeElement!==seg&&!seg.matches(":hover")&&!tip.matches(":hover"))close();
    },150);
  }
  function show(){
    cancelLeave();
    if(tip)return;
    if(_progressTooltipClose)_progressTooltipClose();
    tip=document.createElement("div");
    tip.id="day-progress-tooltip";
    tip.className="progress-task-tooltip";
    tip.setAttribute("role","tooltip");
    // Task content is always text, never HTML (including imported descriptions).
    const title=document.createElement("strong");
    title.textContent=ev.title||"Untitled task";
    const timing=document.createElement("div");
    timing.className="progress-task-tooltip-time";
    timing.textContent=time;
    tip.append(title,timing);
    const summary=_progressSummary(ev);
    if(summary){
      const description=document.createElement("div");
      description.className="progress-task-tooltip-summary";
      description.textContent=summary;
      tip.appendChild(description);
    }
    document.body.appendChild(tip);
    seg.setAttribute("aria-describedby",tip.id);
    const anchor=seg.getBoundingClientRect(),box=tip.getBoundingClientRect(),gap=8;
    anchorRect=anchor;
    tip.style.left=Math.max(gap,Math.min(anchor.left+anchor.width/2-box.width/2,window.innerWidth-box.width-gap))+"px";
    const below=anchor.bottom+gap;
    tip.style.top=Math.max(gap,Math.min(below+box.height<=window.innerHeight-gap?below:anchor.top-box.height-gap,window.innerHeight-box.height-gap))+"px";
    tip.addEventListener("mouseenter",cancelLeave);
    tip.addEventListener("mouseleave",leave);
    document.addEventListener("keydown",onKey,true);
    document.addEventListener("pointerdown",onOutside,true);
    window.addEventListener("scroll",onScroll,true);
    window.addEventListener("resize",close);
    _progressTooltipClose=close;
  }
  seg.addEventListener("mouseenter",show);
  seg.addEventListener("mouseleave",leave);
  seg.addEventListener("focus",show);
  seg.addEventListener("blur",leave);
  seg.addEventListener("click",close);
}
function addPS(track,s,e,title,color,done,tot,ev){
  const w=((e-s)/tot)*100;
  if(w<=0)return;
  const seg=document.createElement(ev?"button":"span");
  seg.className="pseg";
  if(ev){seg.type="button";seg.dataset.progressKey=String(ev.id);}
  // Both rows share exact coordinates; borders separate adjacent tasks.
  seg.style.cssText="position:absolute;left:"+((s-Number(track.dataset?.startMin||0))/tot*100)+"%;width:"+w+"%;background:"+color+";opacity:"+(done?0.45:1);
  const time=(ev?f12(ev.start)+" - "+f12(ev.end)+" · "+ms(pt(ev.end)-pt(ev.start)):ms(e-s))+(done?" · Done":"");
  const detail=title+" · "+time;
  if(ev){
    seg.setAttribute("aria-label","Open details for "+detail);
    _bindProgressTooltip(seg,ev,time);
    seg.addEventListener("click",()=>{if(typeof openAddModal==="function")openAddModal(ev.id,ev.title);});
  }else{
    seg.title=detail;
    seg.setAttribute("aria-hidden","true");
  }
  track.appendChild(seg);
}
// ======== BLOCK EDITOR ========
// Time Block editor v2. This deliberately replaces the former planning-block
// controls. A Time Block has only name, range, order, and active days.
const TIME_BLOCK_EDITOR_VIEW_VARIANT="stacked-days";
let _beBlocks=[];
let _beOriginal=[];
let _beDragIdx=null;
let _beView="blocks";
function closeBlockEditor(){
  document.getElementById("block-editor-overlay").classList.remove("open");
  _beBlocks=[];_beOriginal=[];_beView="blocks";
}
function beUpdate(idx,field,value){if(_beBlocks[idx])_beBlocks[idx][field]=value;}
function _beBlocksEqual(a,b){
  const clean=list=>list.map(x=>({id:x.id,name:x.name,start:x.start,end:x.end,activeDays:DCC.TimeBlocks.activeDays(x.activeDays),sort_order:x.sort_order}));
  return JSON.stringify(clean(a))===JSON.stringify(clean(b));
}
function beDragStart(e,idx){_beDragIdx=idx;if(e.dataTransfer)e.dataTransfer.effectAllowed="move";e.currentTarget?.classList.add("be-dragging");}
function beDragOver(e,idx){if(_beDragIdx===null||_beDragIdx===idx)return;e.preventDefault();e.currentTarget?.classList.add("be-drag-over");}
function beDragLeave(e){e.currentTarget?.classList.remove("be-drag-over");}
function beDragEnd(){_beDragIdx=null;document.querySelectorAll(".be-dragging,.be-drag-over").forEach(el=>el.classList.remove("be-dragging","be-drag-over"));}
function openBlockEditor(blockId){
  const raw=(window.blockStore&&window.blockStore.getByType("schedule_block"))||[];
  if(raw.length){
    _beBlocks=raw.slice().sort((a,b)=>(Number(a.sort_order)||0)-(Number(b.sort_order)||0))
      .map((b,i)=>({...DCC.TimeBlocks.normalize(b.properties||{},i),id:b.id,sort_order:b.sort_order||((i+1)*1000),_isNew:false}));
  }else{
    const src=(__state&&__state.schedule&&(__state.schedule.timeBlocks||__state.schedule.blocks))||[];
    _beBlocks=src.map((b,i)=>({...DCC.TimeBlocks.normalize(b,i),sort_order:b.sort_order||((i+1)*1000),_isNew:false}));
  }
  _beOriginal=JSON.parse(JSON.stringify(_beBlocks));
  _beView="blocks";
  renderBlockEditor();
  document.getElementById("block-editor-overlay").classList.add("open");
  if(blockId)setTimeout(()=>document.querySelector('.be-card[data-block-id="'+CSS.escape(blockId)+'"]')?.scrollIntoView({behavior:"smooth",block:"center"}),50);
}

function renderBlockEditor(){
  const body=document.getElementById("block-editor-body");
  document.querySelectorAll("[data-be-view]").forEach(button=>{
    const selected=button.dataset.beView===_beView;
    button.classList.toggle("active",selected);
    button.setAttribute("aria-selected",String(selected));
    button.tabIndex=selected?0:-1;
  });
  body.setAttribute("aria-labelledby",_beView==="week"?"block-editor-tab-week":"block-editor-tab-blocks");
  if(_beView==="week"){
    body.innerHTML=renderBlockWeekView();
    return;
  }
  body.innerHTML=_beBlocks.map((b,idx)=>renderBlockRow(b,idx)).join("")+
    '<div class="be-add-root"><button onclick="beAddBlock()">+ Add Time Block</button></div>';
}

function renderBlockWeekView(){
  const groups=DCC.TimeBlocks.groupByDay(_beBlocks);
  return '<div class="be-week-view variant-'+TIME_BLOCK_EDITOR_VIEW_VARIANT+'">'+groups.map(group=>
    '<section class="be-week-day" data-day="'+group.day+'"><h4>'+group.name+'</h4>'+
      (group.blocks.length?group.blocks.map(block=>
        '<button class="be-week-block" type="button" onclick="beEditFromWeek(&apos;'+escHtml(block.id)+'&apos;)"><strong>'+escHtml(block.name)+'</strong><small>'+escHtml(DCC.TimeBlocks.rangeLabel(block))+'</small></button>'
      ).join(''):'<div class="be-week-empty">No Time Blocks</div>')+
    '</section>'
  ).join('')+'</div>';
}

function setBlockEditorView(view){
  _beView=view==="week"?"week":"blocks";
  renderBlockEditor();
}

function beEditFromWeek(blockId){
  setBlockEditorView("blocks");
  setTimeout(()=>document.querySelector('.be-card[data-block-id="'+CSS.escape(blockId)+'"]')?.scrollIntoView({behavior:"smooth",block:"center"}),0);
}

function renderBlockRow(b,idx){
  const dayLabels={mon:"M",tue:"T",wed:"W",thu:"T",fri:"F",sat:"S",sun:"S"};
  const days=DCC.TimeBlocks.activeDays(b.activeDays);
  const checks=DCC.TimeBlocks.DAYS.map(day=>
    '<label class="be-day'+(days.includes(day)?' active':'')+'" title="'+DCC.TimeBlocks.DAY_NAMES[day]+'"><input type="checkbox" '+(days.includes(day)?'checked ':'')+'onchange="beToggleDay('+idx+',&apos;'+day+'&apos;,this.checked)"><span>'+dayLabels[day]+'</span></label>'
  ).join('');
  return '<div class="be-card time-block-card" data-idx="'+idx+'" data-block-id="'+escHtml(b.id||'')+'" draggable="true" ondragstart="beDragStart(event,'+idx+')" ondragover="beDragOver(event,'+idx+')" ondragleave="beDragLeave(event)" ondrop="beDragDrop(event,'+idx+')" ondragend="beDragEnd(event)">'
    +'<div class="be-card-inner"><div class="be-drag-handle" title="Drag to reorder">⠿</div><div class="be-card-content">'
    +'<div class="be-row-name"><input class="be-card-name" value="'+escHtml(b.name||'')+'" placeholder="Time Block name" onchange="beUpdate('+idx+',&apos;name&apos;,this.value)"><button class="be-card-delete" onclick="beDelete('+idx+')" title="Delete Time Block">×</button></div>'
    +'<div class="be-row-time simple"><label>Start<input class="be-time-input" value="'+escHtml(b.start||'09:00')+'" inputmode="numeric" placeholder="09:00" onchange="beUpdate('+idx+',&apos;start&apos;,this.value)"></label><span>to</span><label>End<input class="be-time-input" value="'+escHtml(b.end||'17:00')+'" inputmode="numeric" placeholder="17:00 or 24:00" onchange="beUpdate('+idx+',&apos;end&apos;,this.value)"></label></div>'
    +'<div class="be-row-days"><span>Active days</span><div class="be-days">'+checks+'</div></div>'
    +'</div></div></div>';
}

function beToggleDay(idx,day,checked){
  if(!_beBlocks[idx])return;
  const days=new Set(DCC.TimeBlocks.activeDays(_beBlocks[idx].activeDays));
  if(checked)days.add(day);else days.delete(day);
  _beBlocks[idx].activeDays=DCC.TimeBlocks.DAYS.filter(d=>days.has(d));
  renderBlockEditor();
}

function beAddBlock(){
  _beBlocks.push({id:"_new_"+Date.now(),name:"",start:"09:00",end:"17:00",activeDays:DCC.TimeBlocks.WEEKDAYS.slice(),sort_order:(_beBlocks.length+1)*1000,_isNew:true});
  renderBlockEditor();
}
function beDelete(idx){_beBlocks.splice(idx,1);renderBlockEditor();}

function beDragDrop(e,targetIdx){
  e.preventDefault();
  if(_beDragIdx===null||_beDragIdx===targetIdx)return;
  const moved=_beBlocks.splice(_beDragIdx,1)[0];
  _beBlocks.splice(targetIdx,0,moved);
  _beDragIdx=null;
  renderBlockEditor();
}

async function _applyBlocksToday(){
  const originalIds=new Set(_beOriginal.filter(b=>!String(b.id).startsWith("_new_")).map(b=>b.id));
  const currentIds=new Set(_beBlocks.filter(b=>!String(b.id).startsWith("_new_")).map(b=>b.id));
  for(const id of originalIds){if(!currentIds.has(id))await blockStore.deleteBlock(id);}
  for(let i=0;i<_beBlocks.length;i++){
    const b=_beBlocks[i];
    const props={name:b.name.trim(),start:b.start,end:b.end,activeDays:DCC.TimeBlocks.activeDays(b.activeDays)};
    if(b._isNew||String(b.id).startsWith("_new_"))await blockStore.createBlock("schedule_block",props,{date:null,sortOrder:(i+1)*1000});
    else await blockStore.updateBlock(b.id,props,{sort_order:(i+1)*1000});
  }
  const resp=await fetch('/api/state/day');
  const state=await resp.json();
  if(state.schedule)__state.schedule=state.schedule;
  if(window.__DCC_TOMORROW__){
    const tomorrow=await fetch('/api/state/tomorrow').then(r=>r.json());
    if(tomorrow&&tomorrow.schedule)window.__DCC_TOMORROW__=tomorrow;
  }
}

async function saveBlockEditor(){
  if(!_beBlocks.length){showToast("Keep at least one Time Block","error");return;}
  for(const b of _beBlocks){
    if(!String(b.name||"").trim()){showToast("Time Block name is required","error");return;}
    const start=DCC.TimeBlocks.minutes(b.start,false),end=DCC.TimeBlocks.minutes(b.end,true);
    if(start===null){showToast(b.name+": use a start from 00:00 to 23:59","error");return;}
    if(end===null){showToast(b.name+": use an end from 00:00 to 24:00","error");return;}
    if(start>=end){showToast(b.name+": start must be before end","error");return;}
    if(!DCC.TimeBlocks.activeDays(b.activeDays).length){showToast(b.name+": select at least one day","error");return;}
  }
  for(let i=0;i<_beBlocks.length;i++)for(let j=i+1;j<_beBlocks.length;j++){
    const shared=DCC.TimeBlocks.activeDays(_beBlocks[i].activeDays).some(d=>DCC.TimeBlocks.activeDays(_beBlocks[j].activeDays).includes(d));
    if(shared&&DCC.TimeBlocks.minutes(_beBlocks[i].start,false)<DCC.TimeBlocks.minutes(_beBlocks[j].end,true)&&DCC.TimeBlocks.minutes(_beBlocks[j].start,false)<DCC.TimeBlocks.minutes(_beBlocks[i].end,true)){
      showToast(_beBlocks[i].name+" overlaps "+_beBlocks[j].name,"error");return;
    }
  }
  if(_beBlocksEqual(_beBlocks,_beOriginal)){closeBlockEditor();showToast("No changes","success");return;}
  try{await _applyBlocksToday();closeBlockEditor();render();showToast("Time Blocks saved","success");}
  catch(e){showToast("Save failed: "+(e&&e.message||e),"error");}
}

// Wire editor modal controls
document.getElementById("block-editor-close").addEventListener("click",closeBlockEditor);
document.getElementById("block-editor-cancel").addEventListener("click",closeBlockEditor);
document.getElementById("block-editor-save").addEventListener("click",saveBlockEditor);
document.querySelectorAll("[data-be-view]").forEach(button=>button.addEventListener("click",()=>setBlockEditorView(button.dataset.beView)));
document.getElementById("block-editor-overlay").addEventListener("click",e=>{if(e.target===e.currentTarget)closeBlockEditor()});
document.addEventListener("keydown",e=>{
  if(e.key!=="Escape"||!document.getElementById("block-editor-overlay").classList.contains("open"))return;
  if(window.DCC&&window.DCC.overlay&&typeof window.DCC.overlay.layerAboveOpen==="function"
    &&window.DCC.overlay.layerAboveOpen())return;
  closeBlockEditor();
});

// ======== MOBILE DURATION BOTTOM SHEET ========
// Touch / narrow viewports get a slide-up sheet instead of the fixed duration
// popover (which was easy to mis-place and hard to tap on a phone). Composes a
// local value via big steppers / preset chips / a number field, then commits
// once via setDurAbsolute. Desktop is unchanged.
function isCoarseOrNarrowViewport(){
  try{
    return window.matchMedia("(hover: none) and (pointer: coarse)").matches || window.innerWidth <= 540;
  }catch(_){ return window.innerWidth <= 540; }
}

function openDurationSheet(ev,returnFocusEl){
  document.querySelectorAll(".dur-sheet-backdrop").forEach(s=>s.remove());
  const DUR_PRESETS=[15,30,45,60,90,120,150,180,210,240,300,360];
  let val=Math.max(1,dur(ev)||30);

  const backdrop=document.createElement("div");
  backdrop.className="dur-sheet-backdrop";
  const sheet=document.createElement("div");
  sheet.className="dur-sheet";
  sheet.setAttribute("role","dialog");
  sheet.setAttribute("aria-modal","true");
  sheet.setAttribute("aria-labelledby","dur-sheet-title");
  sheet.innerHTML=
    '<div class="dur-sheet-handle"></div>'+
    '<div class="dur-sheet-head" id="dur-sheet-title">Duration<span class="dur-sheet-task"></span></div>'+
    '<div class="dur-sheet-stepper">'+
      '<button class="dur-sheet-step" data-d="-15" type="button" aria-label="Decrease duration">&minus;</button>'+
      '<div class="dur-sheet-val" id="dur-sheet-val" role="status" aria-live="polite"></div>'+
      '<button class="dur-sheet-step" data-d="15" type="button" aria-label="Increase duration">+</button>'+
    '</div>'+
    '<div class="dur-sheet-presets"></div>'+
    '<div class="dur-sheet-custom"><input type="number" min="1" step="1" inputmode="numeric" class="dur-sheet-input" aria-label="Custom minutes"><span class="dur-sheet-unit">min</span></div>'+
    '<div class="dur-sheet-actions"><button class="dur-sheet-cancel" type="button">Cancel</button><button class="dur-sheet-done" type="button">Done</button></div>';
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);

  sheet.querySelector(".dur-sheet-task").textContent=ev.title||"";
  const valEl=sheet.querySelector("#dur-sheet-val");
  const input=sheet.querySelector(".dur-sheet-input");
  const presetWrap=sheet.querySelector(".dur-sheet-presets");
  DUR_PRESETS.forEach(m=>{
    const b=document.createElement("button");
    b.type="button";b.className="dur-sheet-preset";b.dataset.m=String(m);b.textContent=ms(m);
    b.addEventListener("click",e=>{e.stopPropagation();setVal(m);});
    presetWrap.appendChild(b);
  });

  function setVal(n){
    val=Math.max(1,Math.round(n||0));
    valEl.textContent=ms(val);
    if(document.activeElement!==input)input.value=String(val);
    presetWrap.querySelectorAll(".dur-sheet-preset").forEach(p=>{
      p.classList.toggle("active",parseInt(p.dataset.m,10)===val);
    });
  }
  function close(){
    backdrop.classList.remove("open");
    setTimeout(()=>backdrop.remove(),200);
    document.removeEventListener("keydown",onKey,true);
    if(returnFocusEl&&returnFocusEl.isConnected)returnFocusEl.focus();
  }
  function commit(){ const v=val; close(); setDurAbsolute(ev.id,v); }
  function onKey(e){ if(e.key==="Escape"){e.preventDefault();close();} }

  sheet.querySelectorAll(".dur-sheet-step").forEach(s=>s.addEventListener("click",e=>{e.stopPropagation();setVal(stepDuration(val,parseInt(s.dataset.d,10)));}));
  input.addEventListener("input",e=>{e.stopPropagation();const v=parseInt(input.value,10);if(v>0)setVal(v);});
  input.addEventListener("keydown",e=>{e.stopPropagation();if(e.key==="Enter"){e.preventDefault();commit();}});
  input.addEventListener("click",e=>e.stopPropagation());
  sheet.querySelector(".dur-sheet-done").addEventListener("click",e=>{e.stopPropagation();commit();});
  sheet.querySelector(".dur-sheet-cancel").addEventListener("click",e=>{e.stopPropagation();close();});
  sheet.addEventListener("click",e=>e.stopPropagation());
  backdrop.addEventListener("click",()=>close());
  document.addEventListener("keydown",onKey,true);

  setVal(val);
  // next frame: trigger slide-up transition
  requestAnimationFrame(()=>{
    backdrop.classList.add("open");
    input.focus();
    input.select();
  });
}
