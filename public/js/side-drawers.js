// ======== TASK MANAGER MODALS ========
// The right-edge rail remains a set of shortcuts. Each shortcut now opens a
// centered manager scoped to that task type instead of a slide-out drawer.

(function(){
  const PINNED_SECTIONS_KEY = "pa-sidecar-sections";
  const DEFAULT_SECTIONS = ["tm-repeat-responsibilities-section"];
  let modalTrigger = null;
  const FOCUSABLE = 'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

  function visibleFocusable(root){
    return Array.from(root?.querySelectorAll(FOCUSABLE) || []).filter(el => el.offsetParent !== null && !el.closest(".solo-hidden"));
  }

  function trapFocus(event, root){
    if(event.key !== "Tab") return;
    const items = visibleFocusable(root);
    if(!items.length){ event.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if(!root.contains(document.activeElement)){ event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    else if(event.shiftKey && document.activeElement === first){ event.preventDefault(); last.focus(); }
    else if(!event.shiftKey && document.activeElement === last){ event.preventDefault(); first.focus(); }
  }

  function focusInsideTasks(){
    const d = drawer();
    const target = d?.dataset.soloSection ? sectionById(d.dataset.soloSection) : d;
    (visibleFocusable(target)[0] || document.getElementById("tasks-drawer-close"))?.focus();
  }

  function setOpen(drawer, open){
    if(!drawer) return;
    drawer.classList.toggle("open", !!open);
    drawer.setAttribute("aria-hidden", open ? "false" : "true");
  }

  function drawer(){ return document.getElementById("tasks-drawer"); }
  function sectionById(id){ return id ? document.getElementById(id) : null; }

  function sectionLabel(section){
    if(!section) return "";
    if(section.dataset.sidecarLabel) return section.dataset.sidecarLabel;
    const summary = section.querySelector(":scope > summary");
    if(!summary) return section.id || "Section";
    const clone = summary.cloneNode(true);
    clone.querySelectorAll(".badge,.tm-chevron,.tm-section-pin,.tm-section-unpin").forEach(n => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim() || section.id || "Section";
  }

  function sectionBadge(section){
    const badge = section && section.querySelector(":scope > summary .badge, :scope > .tm-section-header .badge");
    if(!badge) return { text: "", show: false };
    const text = (badge.textContent || "").trim();
    return { text, show: badge.style.display !== "none" && !!text && text !== "0" };
  }

  function loadPinnedSections(){
    try {
      const raw = JSON.parse(localStorage.getItem(PINNED_SECTIONS_KEY) || "null");
      if(Array.isArray(raw)) return raw.filter(id => sectionById(id));
    } catch(e){}
    return DEFAULT_SECTIONS.filter(id => sectionById(id));
  }

  function savePinnedSections(ids){
    try { localStorage.setItem(PINNED_SECTIONS_KEY, JSON.stringify(ids)); } catch(e){}
  }

  function currentPinnedSections(){
    return Array.from(document.querySelectorAll("#sidecar-tabs .sidecar-tab[data-section-id]")).map(btn => btn.dataset.sectionId);
  }

  function updateRailActiveState(){
    const d = drawer();
    const open = !!d?.classList.contains("open");
    const soloId = d?.dataset.soloSection || "";
    document.querySelectorAll("#sidecar-tabs .sidecar-tab[data-section-id]").forEach(btn => {
      btn.classList.toggle("active", open && soloId === btn.dataset.sectionId);
    });
    document.getElementById("sidecar-tasks-tab")?.classList.toggle("active", open && !soloId);
  }

  function syncBackdrop(){
    const bd = document.getElementById("side-drawer-backdrop");
    if(!bd) return;
    const tasksOpen = drawer()?.classList.contains("open");
    bd.classList.toggle("show", !!tasksOpen);
  }

  function syncBodyClasses(){
    const tasksOpen = drawer()?.classList.contains("open");
    document.body.classList.toggle("tasks-drawer-open", !!tasksOpen);
  }

  function setSoloSection(sectionId){
    const d = drawer();
    if(!d) return;
    d.classList.remove("queue-focused");
    delete d.dataset.queue;
    document.body.classList.remove("task-queue-open");
    d.querySelectorAll(".queue-hidden").forEach(el => el.classList.remove("queue-hidden"));
    const solo = !!sectionId;
    d.classList.toggle("solo", solo);
    d.dataset.soloSection = sectionId || "";
    document.getElementById("tasks-drawer-title").textContent = solo ? sectionLabel(sectionById(sectionId)) : "Tasks";
    const allBtn = document.getElementById("tasks-drawer-all");
    if(allBtn) allBtn.style.display = solo ? "" : "none";
    document.querySelectorAll("#tasks-drawer .tm-section").forEach(sec => {
      const hidden = solo && sec.id !== sectionId;
      sec.classList.toggle("solo-hidden", hidden);
      if(solo && !hidden && sec.tagName === "DETAILS") sec.open = true;
    });
    document.querySelectorAll("#sidecar-tabs .sidecar-tab[data-section-id]").forEach(btn => {
      btn.classList.toggle("active", solo && btn.dataset.sectionId === sectionId);
    });
    updateRailActiveState();
  }

  // The legacy modals a task row can open. See the observer in init for why opening one
  // replaces this drawer. Waiting's .delegated-modal-overlay is deliberately absent.
  const REPLACES_DRAWER = ".add-modal-overlay,.done-modal-overlay,.del-confirm-overlay,.sched-picker-overlay,.cdc-overlay,.notes-drawer-overlay,.sn-overlay";
  function modalReplacesDrawer(records){
    return (records || []).some(r => {
      const el = r && r.target;
      return !!el && typeof el.matches === "function" && el.matches(REPLACES_DRAWER) &&
        el.classList.contains("open") && !el.closest("#tasks-drawer");
    });
  }

  function openTasks(opts){
    const d = drawer();
    const wasOpen = d?.classList.contains("open");
    if(!wasOpen) modalTrigger = document.activeElement;
    setOpen(d, true);
    if(!(opts && opts.solo)) setSoloSection(null);
    syncBodyClasses(); syncBackdrop();
    updateRailActiveState();
    if(typeof window.DCCTaskLibrary === "object" && typeof window.DCCTaskLibrary.refresh === "function") window.DCCTaskLibrary.refresh();
    if(!wasOpen || !d.querySelector(".side-drawer-body")?.contains(document.activeElement)) setTimeout(focusInsideTasks, 20);
  }

  function closeTasks(opts){
    const d = drawer();
    setOpen(d, false);
    if(!(opts && opts.keepSolo)) setSoloSection(null);
    syncBodyClasses(); syncBackdrop();
    updateRailActiveState();
    // A modal that REPLACES the drawer owns focus now; handing it back to the pill
    // that opened the drawer would pull it out of that modal.
    if(!(opts && opts.keepFocus) && modalTrigger && typeof modalTrigger.focus === "function") modalTrigger.focus();
    modalTrigger = null;
  }

  function toggleTasks(){
    const d = drawer();
    if(d?.classList.contains("open") && !d?.dataset.soloSection) closeTasks();
    else openTasks();
  }

  function openTasksToSection(sectionId, opts){
    openTasks({ solo: opts && opts.solo });
    if(opts && opts.solo) setSoloSection(sectionId);
    setTimeout(focusInsideTasks, 20);
    const sec = sectionById(sectionId);
    if(sec){
      sec.open = true;
      setTimeout(() => sec.scrollIntoView({behavior:"smooth", block:"start"}), 240);
    }
  }

  function openTasksToSideProjects(){ openTaskQueue("all-tasks"); }
  function openTasksToRepeatResponsibilities(){ openTasksToSection("tm-repeat-responsibilities-section", { solo: true }); }

  // Pill entry points use the existing live rows and modal lifecycle, but expose
  // only the selected queue. The Task Manager remains available from its own door.
  function openTaskQueue(kind){
    const labels = { unscheduled: "Off the Clock", triage: "Triage", whenever: "Whenever", waiting: "Waiting", "all-tasks": "All Tasks", someday: "Someday" };
    if(!labels[kind]) return;
    openTasks({ solo: true });
    const collection = kind === "all-tasks" || kind === "someday";
    const section = collection ? "tm-task-collection-section" :
      kind === "waiting" ? "tm-delegated-blocked-section" : "tm-whenever-section";
    setSoloSection(section);
    const d = drawer();
    d.classList.add("queue-focused");
    d.dataset.queue = kind;
    if(collection) window.DCCTaskLibrary.show(kind);
    document.body.classList.add("task-queue-open");
    document.getElementById("tasks-drawer-title").textContent = labels[kind];
    d.querySelectorAll(".untimed-sub").forEach(el => el.classList.toggle("queue-hidden", el.id !== kind + "-sub"));
    setTimeout(() => document.getElementById("tasks-drawer-close")?.focus(), 20);
  }

  function pinSection(sectionId, opts){
    const sec = sectionById(sectionId);
    if(!sec) return;
    const ids = currentPinnedSections().length ? currentPinnedSections() : loadPinnedSections();
    const existing = ids.filter(id => id !== sectionId);
    const next = opts && opts.prepend ? [sectionId, ...existing] : [...existing, sectionId];
    savePinnedSections(next);
    renderSidecarTabs(next);
    if(typeof showToast === "function") showToast(sectionLabel(sec) + " tab added", "success");
  }

  function unpinSection(sectionId){
    const next = currentPinnedSections().filter(id => id !== sectionId);
    savePinnedSections(next);
    renderSidecarTabs(next);
    if(drawer()?.dataset.soloSection === sectionId) setSoloSection(null);
  }

  function renderSidecarTabs(ids){
    const rail = document.getElementById("sidecar-tabs");
    if(!rail) return;
    const clean = (ids || loadPinnedSections()).filter((id, idx, arr) => sectionById(id) && arr.indexOf(id) === idx);
    rail.innerHTML = '<div class="sidecar-drop-hint" id="sidecar-drop-hint">Drop section</div>';
    const tasksBtn = document.createElement("button");
    tasksBtn.className = "sidecar-tab sidecar-tab-permanent";
    tasksBtn.id = "sidecar-tasks-tab";
    tasksBtn.type = "button";
    tasksBtn.innerHTML = '<span>Tasks</span><span class="badge" id="tasks-count" style="display:none">0</span>';
    tasksBtn.addEventListener("click", toggleTasks);
    rail.appendChild(tasksBtn);
    clean.forEach(id => {
      const sec = sectionById(id);
      const badge = sectionBadge(sec);
      const btn = document.createElement("button");
      btn.className = "sidecar-tab";
      btn.type = "button";
      btn.dataset.sectionId = id;
      btn.draggable = true;
      btn.innerHTML =
        '<span>' + escAttr(sectionLabel(sec)) + '</span>' +
        '<span class="badge" style="' + (badge.show ? "" : "display:none") + '">' + escAttr(badge.text) + '</span>' +
        '<span class="sidecar-remove" title="Remove tab" aria-label="Remove tab">&times;</span>';
      btn.addEventListener("click", e => {
        if(e.target.closest(".sidecar-remove")){ unpinSection(id); return; }
        openTasksToSection(id, { solo: true });
      });
      btn.addEventListener("dragstart", e => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", id);
        e.dataTransfer.setData("application/x-dcc-sidecar-tab", id);
      });
      btn.addEventListener("dragover", e => {
        const draggedSectionId = e.dataTransfer.getData("application/x-dcc-section") || e.dataTransfer.getData("application/x-dcc-sidecar-tab");
        if(draggedSectionId || (id === "tm-side-projects-section" && typeof dragId !== "undefined" && dragId)){
          e.preventDefault();
          btn.classList.add("drag-over");
        }
      });
      btn.addEventListener("dragleave", () => btn.classList.remove("drag-over"));
      btn.addEventListener("drop", e => {
        const draggedSectionId = e.dataTransfer.getData("application/x-dcc-section") || e.dataTransfer.getData("application/x-dcc-sidecar-tab");
        if(!draggedSectionId && id === "tm-side-projects-section" && moveDraggedTaskToSideProjects()){
          e.preventDefault();
          btn.classList.remove("drag-over");
          dragId = null;
          document.querySelectorAll(".dragging").forEach(node => node.classList.remove("dragging"));
          if(typeof render === "function") render();
          openTasksToSideProjects();
          return;
        }
        if(!draggedSectionId || !sectionById(draggedSectionId)) return;
        e.preventDefault();
        btn.classList.remove("drag-over");
        const without = currentPinnedSections().filter(x => x !== draggedSectionId);
        const at = without.indexOf(id);
        without.splice(at < 0 ? without.length : at, 0, draggedSectionId);
        savePinnedSections(without);
        renderSidecarTabs(without);
      });
      rail.appendChild(btn);
    });
    setSoloSection(drawer()?.dataset.soloSection || null);
  }

  function escAttr(s){
    return String(s == null ? "" : s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  }

  function refreshSidecarBadges(){
    document.querySelectorAll("#sidecar-tabs .sidecar-tab[data-section-id]").forEach(btn => {
      const badge = sectionBadge(sectionById(btn.dataset.sectionId));
      const el = btn.querySelector(".badge");
      if(el){ el.textContent = badge.text; el.style.display = badge.show ? "" : "none"; }
    });
    const taskBadge = document.getElementById("tasks-count");
    if(taskBadge){
      const count = parseInt(taskBadge.textContent || "0", 10) || 0;
      taskBadge.style.display = count ? "" : "none";
    }
    updateRailActiveState();
  }

  function bindSectionDragging(){
    document.querySelectorAll("#tasks-drawer details.tm-section").forEach(sec => {
      const summary = sec.querySelector(":scope > summary");
      if(!summary || summary.dataset.sidecarDragBound) return;
      summary.dataset.sidecarDragBound = "1";
      summary.draggable = true;
      summary.title = "Drag to the right rail to make this a tab";
      if(!summary.querySelector(".tm-section-pin")){
        const pin = document.createElement("button");
        pin.type = "button";
        pin.className = "tm-section-pin";
        pin.title = "Add this section as a side tab";
        pin.textContent = "Tab";
        pin.addEventListener("click", e => {
          e.preventDefault();
          e.stopPropagation();
          pinSection(sec.id);
        });
        summary.appendChild(pin);
      }
      summary.addEventListener("dragstart", e => {
        e.dataTransfer.effectAllowed = "copyMove";
        e.dataTransfer.setData("text/plain", sec.id);
        e.dataTransfer.setData("application/x-dcc-section", sec.id);
      });
    });
  }

  function bindRailDrop(){
    const rail = document.getElementById("sidecar-tabs");
    if(!rail) return;
    rail.addEventListener("dragover", e => {
      const dragId = e.dataTransfer.getData("application/x-dcc-section") || e.dataTransfer.getData("application/x-dcc-sidecar-tab");
      if(dragId && sectionById(dragId)){
        e.preventDefault();
        rail.classList.add("drag-over");
      }
    });
    rail.addEventListener("dragleave", e => {
      if(!rail.contains(e.relatedTarget)) rail.classList.remove("drag-over");
    });
    rail.addEventListener("drop", e => {
      const dragId = e.dataTransfer.getData("application/x-dcc-section") || e.dataTransfer.getData("application/x-dcc-sidecar-tab");
      if(dragId && sectionById(dragId)){
        e.preventDefault();
        rail.classList.remove("drag-over");
        pinSection(dragId);
      }
    });
  }

  function moveDraggedTaskToSideProjects(){
    if(typeof dragId === "undefined" || !dragId) return false;

    const scheduledTask = (typeof scheduled !== "undefined" ? scheduled : []).find(ev => ev.id === dragId);
    if(scheduledTask && typeof moveScheduledTaskToSideProject === "function"){
      moveScheduledTaskToSideProject(scheduledTask.id);
      return true;
    }

    const backlogTask = (typeof backlog !== "undefined" ? backlog : []).find(t => t.id === dragId);
    if(backlogTask && typeof addSideProjectTask === "function"){
      addSideProjectTask(backlogTask.title, backlogTask.durMin || 30);
      if(typeof deleteTaskBankBacklogTask === "function") deleteTaskBankBacklogTask(backlogTask.id);
      window._dragFromBacklog = false;
      if(typeof showToast === "function") showToast("Moved to Side Projects", "success");
      return true;
    }

    const priorityTask = (typeof consider !== "undefined" ? consider : []).find(t => t.id === dragId);
    if(priorityTask && typeof addSideProjectTask === "function"){
      addSideProjectTask(priorityTask.title, priorityTask.durMin || 30);
      if(typeof showToast === "function") showToast("Added to Side Projects", "success");
      return true;
    }

    return false;
  }

  function bindSideProjectDropTarget(el){
    if(!el) return;
    el.addEventListener("dragover", e => {
      if(typeof dragId !== "undefined" && dragId){
        e.preventDefault();
        el.classList.add("drag-over");
      }
    });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", e => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove("drag-over");
      if(moveDraggedTaskToSideProjects()){
        dragId = null;
        document.querySelectorAll(".dragging").forEach(node => node.classList.remove("dragging"));
        if(typeof render === "function") render();
        openTasksToSideProjects();
      }
    });
  }

  function init(){
    document.getElementById("tasks-drawer-close")?.addEventListener("click", () => closeTasks());
    document.getElementById("tasks-drawer-all")?.addEventListener("click", () => { setSoloSection(null); setTimeout(focusInsideTasks, 0); });
    bindSectionDragging();
    bindRailDrop();
    renderSidecarTabs(loadPinnedSections());
    bindSideProjectDropTarget(document.getElementById("tm-side-projects-section"));

    const bd = document.getElementById("side-drawer-backdrop");
    if(bd){
      bd.addEventListener("click", () => {
        closeTasks();
      });
    }

    document.addEventListener("keydown", e => {
      if(window.DCC?.overlay?.activeBlocking) return;
      if(window.DCC?.overlay?.layerAboveOpen()) return;
      const d = drawer();
      if(e.target.closest?.(".tlb-overlay,.resched-popover")) return;
      const quickAddOpen = document.getElementById("dcc-compose")?.classList.contains("open");
      if(d?.classList.contains("open") && !quickAddOpen) trapFocus(e, d.querySelector(".side-drawer-body"));
      if(e.key === "Escape"){
        if(d?.classList.contains("open") && !quickAddOpen) closeTasks();
      }
    });

    document.addEventListener("pointerdown", e => {
      if(window.DCC?.overlay?.activeBlocking) return;
      if(window.DCC?.overlay?.eventInLayerAbove(e)) return;
      const d = drawer();
      if(!d?.classList.contains("open")) return;
      if(e.target.closest("#tasks-drawer .side-drawer-body")) return;
      if(e.target.closest(".sidecar-tabs,.tlb-overlay,.resched-popover,.toast-container")) return;
      if(e.target.closest("#dcc-launcher,#dcc-scrim")) return;
      closeTasks();
    });

    window.addEventListener("resize", () => { syncBackdrop(); syncBodyClasses(); });

    // One blocking layer at a time (the overlay-controller rule: close or replace the
    // current blocking overlay before another opens). The Unscheduled half of the
    // header pill renders full itinerary rows in here, and those rows open the legacy
    // modals: details, done notes, delete confirm, time placement. That ladder sits at
    // 300-475, UNDER this drawer (1041), so a modal opened from a row would land behind
    // it. Opening one replaces the drawer instead, which is what the pointerdown rule
    // above already does for any tap outside it. The Waiting modal is the deliberate
    // exception: it is styled above the drawer (1050) and edits drawer content in place.
    new MutationObserver(records => {
      const d = drawer();
      if(d?.classList.contains("open") && modalReplacesDrawer(records)) closeTasks({ keepFocus: true });
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["class"] });

  }

  if(document.readyState === "loading"){
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.openTasksDrawer = openTasks;
  window.closeTasksDrawer = closeTasks;
  window.openTasksToSection = openTasksToSection;
  window.openTaskQueue = openTaskQueue;
  window.openTasksToRepeatResponsibilities = openTasksToRepeatResponsibilities;
  window.refreshSidecarTabs = function(){
    bindSectionDragging();
    refreshSidecarBadges();
  };
})();
