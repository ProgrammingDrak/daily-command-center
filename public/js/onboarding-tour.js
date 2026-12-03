(function(){
  var TOUR_KEY = "dailyCommandCenterTour";
  // Bumped to 2 for the optional-power-ups step: shouldAutoStart() re-triggers on a
  // version change, so people who already finished the v1 tour see the new step once.
  var TOUR_VERSION = 2;
  var hasAutoChecked = false;
  var settingsBound = false;
  var active = false;
  var currentIndex = 0;
  var els = {};

  var steps = [
    {
      title: "Welcome to Daily Command Center",
      body: "This dashboard keeps the day visible: what is scheduled, what is waiting, what is done, and what needs your attention next."
    },
    {
      title: "Move Through The Day",
      body: "Use the date controls to move between today, tomorrow, and prior days without losing your place.",
      selector: "#date-nav"
    },
    {
      title: "Read The Day",
      body: "The timeline shows your workday, current time, and completed tasks at a glance.",
      selector: ".progress-wrap"
    },
    {
      title: "Work Your Tasks",
      body: "Tasks has three views: Working Queue for what you are doing now, Itinerary for the day in order, and Calendar for the week. Turn on Actual in Itinerary or Calendar to see recorded time.",
      selector: "#task-view-bar"
    },
    {
      title: "Add And Organize Tasks",
      body: "The task rail opens your queues for backlog, urgent work, side projects, and repeat responsibilities.",
      selector: "#sidecar-tabs"
    },
    {
      title: "Capture Notes And Actions",
      body: "Use sticky notes and task notes to capture context, then turn follow-ups into action items or scheduled work.",
      selector: "#sn-open-btn"
    },
    {
      title: "Track Active Work",
      body: "Start work from any task, then pause or complete it from the active work area.",
      selector: "#active-work-dock"
    },
    {
      title: "Move Between Pages",
      body: "Tasks, Budget, and Workouts & meals live at the top. The dot beside the settings cog shows sync status; select it for details and the Daily Brief.",
      selector: "#tab-bar"
    },
    {
      title: "Two Optional Power-ups",
      body: "Neither is required and both can wait. Open one when you want it; they are independent.",
      render: renderSetupLaunchers
    },
    {
      title: "Replay This Anytime",
      body: "Open Settings and choose Replay tutorial whenever you want to walk through the basics again.",
      selector: "#dcc-settings-button"
    }
  ];

  // The tour only LAUNCHES the flows. Everything about them lives in
  // setup-wizards.js so Settings can open the same thing later, and so a person
  // who skips the tour is never cut off from either one.
  function renderSetupLaunchers(host){
    if (!(window.DCCSetup && typeof DCCSetup.openSlack === "function")) {
      host.innerHTML = '<div class="dcc-int-note">Setup is available from Settings.</div>';
      return;
    }
    host.innerHTML =
      '<button class="dcc-tour-launch" type="button" data-flow="slack">'
        + '<span class="dcc-tour-launch-ico">\uD83D\uDCAC</span>'
        + '<span class="dcc-tour-launch-main">'
          + '<span class="dcc-tour-launch-title">Slack task reactions</span>'
          + '<span class="dcc-tour-launch-note">React \uD83D\uDD16 on a message, it becomes a task on your day.</span>'
        + '</span><span class="dcc-tour-launch-cta">Set up</span>'
      + '</button>'
      + '<button class="dcc-tour-launch" type="button" data-flow="triage">'
        + '<span class="dcc-tour-launch-ico">\uD83E\uDD16</span>'
        + '<span class="dcc-tour-launch-main">'
          + '<span class="dcc-tour-launch-title">AI-based triage</span>'
          + '<span class="dcc-tour-launch-note">Your Claude sweeps email, Slack and calendar onto your itinerary.</span>'
        + '</span><span class="dcc-tour-launch-cta">Walk me through it</span>'
      + '</button>'
      + '<div class="dcc-int-note">You can open either of these any time from Settings.</div>';
    host.querySelectorAll("[data-flow]").forEach(function(btn){
      btn.addEventListener("click", function(){
        var flow = btn.getAttribute("data-flow");
        // Close the tour first: one overlay at a time, and the wizard is the
        // thing they now care about. The tour is replayable from Settings.
        dismissTour("dismissedAt");
        if (flow === "slack") DCCSetup.openSlack(); else DCCSetup.openTriage();
      });
    });
  }

  function $(id){ return document.getElementById(id); }

  function closeSettingsMenu(){
    var wrap = $("dcc-settings-wrap");
    var btn = $("dcc-settings-button");
    var menu = $("dcc-settings-menu");
    if (wrap) wrap.classList.remove("open");
    if (btn) btn.setAttribute("aria-expanded", "false");
    if (menu) menu.setAttribute("aria-hidden", "true");
  }

  function toggleSettingsMenu(){
    var wrap = $("dcc-settings-wrap");
    var btn = $("dcc-settings-button");
    var menu = $("dcc-settings-menu");
    if (!wrap || !btn || !menu) return;
    var open = !wrap.classList.contains("open");
    wrap.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
    menu.setAttribute("aria-hidden", String(!open));
  }

  function ensureElements(){
    if (els.root) return;
    var root = document.createElement("div");
    root.className = "dcc-tour-root";
    root.innerHTML =
      '<div class="dcc-tour-scrim"></div>' +
      '<div class="dcc-tour-highlight" aria-hidden="true"></div>' +
      '<section class="dcc-tour-card" role="dialog" aria-modal="true" aria-live="polite">' +
        '<button class="dcc-tour-close" type="button" aria-label="Dismiss tutorial">&times;</button>' +
        '<div class="dcc-tour-kicker"></div>' +
        '<h2 class="dcc-tour-title"></h2>' +
        '<p class="dcc-tour-body"></p>' +
        '<div class="dcc-tour-extra"></div>' +
        '<div class="dcc-tour-progress"></div>' +
        '<div class="dcc-tour-actions">' +
          '<button class="dcc-tour-skip" type="button">Skip</button>' +
          '<div class="dcc-tour-step-actions">' +
            '<button class="dcc-tour-back" type="button">Back</button>' +
            '<button class="dcc-tour-next" type="button">Next</button>' +
          '</div>' +
        '</div>' +
      '</section>';
    document.body.appendChild(root);
    els = {
      root: root,
      highlight: root.querySelector(".dcc-tour-highlight"),
      card: root.querySelector(".dcc-tour-card"),
      close: root.querySelector(".dcc-tour-close"),
      kicker: root.querySelector(".dcc-tour-kicker"),
      title: root.querySelector(".dcc-tour-title"),
      body: root.querySelector(".dcc-tour-body"),
      extra: root.querySelector(".dcc-tour-extra"),
      progress: root.querySelector(".dcc-tour-progress"),
      skip: root.querySelector(".dcc-tour-skip"),
      back: root.querySelector(".dcc-tour-back"),
      next: root.querySelector(".dcc-tour-next")
    };
    els.close.addEventListener("click", function(){ dismissTour("dismissedAt"); });
    els.skip.addEventListener("click", function(){ dismissTour("dismissedAt"); });
    els.back.addEventListener("click", previousStep);
    els.next.addEventListener("click", nextStep);
  }

  function targetForStep(step){
    if (!step.selector) return null;
    var target = document.querySelector(step.selector);
    if (!target) return null;
    var rect = target.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return null;
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      try { target.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" }); } catch(e) {}
    }
    rect = target.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4 || rect.bottom < 0 || rect.top > window.innerHeight) return null;
    return { el: target, rect: rect };
  }

  function clamp(value, min, max){
    return Math.max(min, Math.min(max, value));
  }

  function placeCard(target){
    var card = els.card;
    var margin = 14;
    card.classList.toggle("dcc-tour-card-centered", !target);
    if (!target) {
      els.highlight.style.display = "none";
      card.style.left = "50%";
      card.style.top = "50%";
      card.style.transform = "translate(-50%, -50%)";
      return;
    }

    var rect = target.rect;
    var pad = 8;
    els.highlight.style.display = "block";
    els.highlight.style.left = clamp(rect.left - pad, margin, window.innerWidth - margin) + "px";
    els.highlight.style.top = clamp(rect.top - pad, margin, window.innerHeight - margin) + "px";
    els.highlight.style.width = Math.max(0, Math.min(rect.width + pad * 2, window.innerWidth - margin * 2)) + "px";
    els.highlight.style.height = Math.max(0, Math.min(rect.height + pad * 2, window.innerHeight - margin * 2)) + "px";

    card.style.transform = "none";
    var cardRect = card.getBoundingClientRect();
    var width = cardRect.width || 340;
    var height = cardRect.height || 220;
    var left = rect.left;
    var top = rect.bottom + margin;
    if (top + height > window.innerHeight - margin) top = rect.top - height - margin;
    if (top < margin) top = margin;
    if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;
    if (left < margin) left = margin;
    card.style.left = left + "px";
    card.style.top = top + "px";
  }

  function renderStep(){
    if (!active) return;
    ensureElements();
    var step = steps[currentIndex];
    els.kicker.textContent = "Step " + (currentIndex + 1) + " of " + steps.length;
    els.title.textContent = step.title;
    els.body.textContent = step.body;
    // A step may contribute its own body content. Cleared on every render so a
    // previous step's rows never bleed into the next one, and re-placed after an
    // async render settles because the card's height changes.
    els.extra.innerHTML = "";
    if (typeof step.render === "function") {
      var renderIndex = currentIndex;
      Promise.resolve(step.render(els.extra)).then(function(){
        if (active && currentIndex === renderIndex) placeCard(targetForStep(step));
      }).catch(function(){});
    }
    els.progress.textContent = "";
    for (var i = 0; i < steps.length; i++) {
      var dot = document.createElement("span");
      dot.className = "dcc-tour-dot" + (i === currentIndex ? " active" : "");
      els.progress.appendChild(dot);
    }
    els.back.disabled = currentIndex === 0;
    els.next.textContent = currentIndex === steps.length - 1 ? "Done" : "Next";
    var target = targetForStep(step);
    setTimeout(function(){ placeCard(targetForStep(step) || target); }, target ? 180 : 0);
  }

  function startTour(options){
    options = options || {};
    closeSettingsMenu();
    ensureElements();
    active = true;
    currentIndex = 0;
    els.root.classList.add("open");
    document.body.classList.add("dcc-tour-active");
    renderStep();
    if (options.replay && typeof showToast === "function") showToast("Tutorial restarted");
  }

  function stopTour(){
    active = false;
    if (els.root) els.root.classList.remove("open");
    document.body.classList.remove("dcc-tour-active");
  }

  function previousStep(){
    if (currentIndex <= 0) return;
    currentIndex -= 1;
    renderStep();
  }

  function nextStep(){
    if (currentIndex >= steps.length - 1) {
      dismissTour("completedAt");
      return;
    }
    currentIndex += 1;
    renderStep();
  }

  async function saveTourState(field){
    var stamp = new Date().toISOString();
    var tourState = { version: TOUR_VERSION };
    tourState[field] = stamp;
    var payload = {};
    payload[TOUR_KEY] = tourState;
    var res = await fetch("/api/me/onboarding", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      var data = await res.json().catch(function(){ return {}; });
      throw new Error(data.error || "Could not save tutorial preference");
    }
  }

  async function dismissTour(field){
    stopTour();
    try {
      await saveTourState(field);
    } catch (err) {
      if (typeof showToast === "function") showToast(err.message || "Could not save tutorial preference", "error");
    }
  }

  function shouldAutoStart(me){
    var state = (me && me.onboardingState && me.onboardingState[TOUR_KEY]) || {};
    if (state.version && state.version !== TOUR_VERSION) return true;
    return !state.completedAt && !state.dismissedAt;
  }

  async function maybeAutoStart(){
    if (hasAutoChecked) return;
    hasAutoChecked = true;
    try {
      var res = await fetch("/api/me");
      if (!res.ok) return;
      var me = await res.json();
      if (shouldAutoStart(me)) setTimeout(function(){ startTour(); }, 650);
    } catch(e) {}
  }

  function bindSettings(){
    if (settingsBound) return;
    settingsBound = true;
    var btn = $("dcc-settings-button");
    var replay = $("dcc-replay-tutorial");
    var signOut = $("dcc-sign-out");
    if (btn) btn.addEventListener("click", function(e){ e.stopPropagation(); toggleSettingsMenu(); });
    if (replay) replay.addEventListener("click", function(){ startTour({ replay: true }); });
    if (signOut) signOut.addEventListener("click", async function(){
      closeSettingsMenu();
      // DCC and Clerk own separate sessions. Clear both before the login page
      // loads, or Clerk immediately recreates the DCC session.
      window.__DCC_SIGNING_OUT__ = true;
      try { localStorage.removeItem("dcc-today-snapshot"); } catch (_error) {}
      var shellCleared = window.DCCOfflineShell ? window.DCCOfflineShell.clear() : Promise.resolve();
      var dccLogout = fetch("/api/auth/logout", { method: "POST" });
      var clerkLogout = import("/vendor/drake-auth/browser.js")
        .then(function(auth){ return auth.clerkSignOut(); });
      await Promise.allSettled([dccLogout, clerkLogout, shellCleared]);
      window.location.href = "/login";
    });
    document.addEventListener("click", function(e){
      var wrap = $("dcc-settings-wrap");
      if (wrap && !wrap.contains(e.target)) closeSettingsMenu();
    });
  }

  document.addEventListener("keydown", function(e){
    if (e.key === "Escape") {
      if (active) dismissTour("dismissedAt");
      else closeSettingsMenu();
    }
  });
  window.addEventListener("resize", function(){ if (active) renderStep(); });
  window.addEventListener("scroll", function(){ if (active) renderStep(); }, true);
  window.addEventListener("dcc:data-ready", maybeAutoStart);
  document.addEventListener("DOMContentLoaded", bindSettings);
  if (document.readyState !== "loading") bindSettings();

  window.DCCOnboardingTour = { start: startTour };
})();
