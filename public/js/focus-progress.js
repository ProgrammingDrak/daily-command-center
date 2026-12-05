// A compact view of the existing plan and ProgressActual evidence. No writes.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) { root.DCC = root.DCC || {}; root.DCC.FocusProgress = api; }
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";
  const PLAN_OVERLAP_OPACITY = 0.42;

  function validSpan(span) {
    return Number.isFinite(span.startMin) && Number.isFinite(span.endMin) &&
      span.startMin >= 0 && span.endMin <= 1440 && span.endMin > span.startMin;
  }

  function model(planned, activity, timeBlocks, nowMinute) {
    const actual = (activity?.segments || []).filter(validSpan);
    const plan = (planned || []).filter(validSpan).map(span => ({ ...span,
      overlaps: actual.some(a => span.startMin < a.endMin && a.startMin < span.endMin) }));
    const spans = plan.concat(actual);
    if (!spans.length) return { range: null, planned: [], actual: [], blocks: [], boundaries: [], current: null, trackedMin: 0 };
    const start = Math.min(...spans.map(s => s.startMin));
    const end = Math.max(...spans.map(s => s.endMin));
    const blocks = (timeBlocks || []).filter(validSpan)
      .filter(b => b.startMin < end && b.endMin > start);
    const boundaries = [...new Set(blocks.flatMap(b => [b.startMin, b.endMin]))]
      .filter(minute => minute > start && minute < end).sort((a, b) => a - b);
    const current = Number.isFinite(nowMinute) ?
      actual.find(s => s.live && s.startMin <= nowMinute && s.endMin >= nowMinute) ||
      actual.find(s => s.startMin <= nowMinute && s.endMin > nowMinute) ||
      plan.find(s => s.startMin <= nowMinute && s.endMin > nowMinute) || null : null;
    return { range: { start, end, total: end - start }, planned: plan, actual, blocks, boundaries, current,
      trackedMin: actual.reduce((sum, s) => sum + s.endMin - s.startMin, 0) };
  }

  function render(options) {
    const { document: doc, status, clock, minutes, color, openTask, bindTooltip } = options;
    const root = doc.getElementById("day-focus");
    if (!root) return;
    const find = name => root.querySelector("[data-focus-" + name + "]");
    const track = find("track"), ruler = find("ruler"), rows = find("rows"), axis = find("axis"), blockRows = find("block-rows");
    const note = find("note"), empty = find("empty"), header = find("title"), total = find("total"), now = find("now");
    const focused = doc.activeElement;
    const focusedKey = root.contains(focused) ? focused.dataset.focusKey : null;
    const nodes = [track, ruler, rows, axis, blockRows];
    nodes.forEach(node => node.replaceChildren());
    blockRows.closest("table").hidden = true;
    now.hidden = true;
    root.setAttribute("aria-busy", String(status === "loading"));
    if (status !== "ready") {
      header.textContent = status === "error" ? "Day activity unavailable" : "Loading day activity…";
      total.textContent = "";
      note.textContent = status === "error" ? "Reload to try again." : "";
      empty.textContent = note.textContent;
      root.classList.add("is-empty");
      return;
    }
    const data = model(options.planned, options.activity, options.timeBlocks, options.nowMinute);
    root.classList.toggle("is-empty", !data.range);
    header.textContent = data.current?.title || "Day activity";
    header.title = data.current ? data.current.title + " · " + clock(data.current.startMin) + " to " + clock(data.current.endMin) : "";
    total.textContent = minutes(data.trackedMin + (options.activity?.unplacedMin || 0)) + " tracked";
    const notes = [];
    if (!data.range) notes.push(options.activity?.unplacedMin ? "No activity with a reliable clock position." : "No tracked or planned activity for this day.");
    if (options.activity?.unplacedMin) notes.push(minutes(options.activity.unplacedMin) + " recorded without a reliable clock time.");
    if (options.activity?.unknownMin) notes.push(minutes(options.activity.unknownMin) + " unknown time.");
    if (options.activity?.clockChange) notes.push("Clock changes: repeated clock times overlap here. Details preserve each session's time zone.");
    note.textContent = notes.join(" ");
    empty.textContent = data.range ? "" : notes.join(" ");
    if (!data.range) return;
    const { start, end, total: span } = data.range;
    const position = minute => (minute - start) / span * 100;
    const create = (tag, className, text) => {
      const node = doc.createElement(tag); node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    data.blocks.forEach(block => {
      const node = create("span", "focus-block", block.name);
      node.style.left = position(Math.max(start, block.startMin)) + "%";
      node.style.width = (Math.min(end, block.endMin) - Math.max(start, block.startMin)) / span * 100 + "%";
      node.title = block.name + " · " + clock(block.startMin) + " to " + clock(block.endMin);
      ruler.appendChild(node);
      const row = doc.createElement("tr");
      row.append(create("td", "", block.name), create("td", "", clock(block.startMin) + " to " + clock(block.endMin)));
      blockRows.appendChild(row);
    });
    blockRows.closest("table").hidden = !data.blocks.length;
    let lastTickLabel = -Infinity;
    data.boundaries.forEach(minute => {
      const tick = create("span", "focus-block-tick");
      const pct = position(minute);
      tick.style.left = pct + "%";
      const time = create("time", "", clock(minute));
      // Keep every boundary line, but avoid collisions on narrow day spans.
      time.hidden = pct < 12 || pct > 88 || pct - lastTickLabel < 18 ||
        (Number.isFinite(options.nowMinute) && Math.abs(position(options.nowMinute) - pct) < 14);
      if (!time.hidden) lastTickLabel = pct;
      tick.appendChild(time);
      ruler.appendChild(tick);
    });
    axis.append(create("time", "", clock(start)), create("time", "", clock(end)));
    function add(spanData, planned) {
      const key = (planned ? "plan-" : "actual-") + spanData.id;
      const button = create("button", "focus-segment " + (planned ? "is-planned" : "is-tracked") + (spanData.overlaps ? " is-overlap" : ""));
      button.type = "button";
      button.dataset.focusKey = key;
      button.style.left = position(spanData.startMin) + "%";
      button.style.width = (spanData.endMin - spanData.startMin) / span * 100 + "%";
      button.style.setProperty("--focus-color", color(spanData));
      button.style.setProperty("--focus-plan-opacity", PLAN_OVERLAP_OPACITY);
      const timing = (spanData.clockLabel || clock(spanData.startMin) + " to " + clock(spanData.endMin)) +
        " · " + (planned ? "Planned" : spanData.live ? "Tracking now" : "Tracked");
      button.setAttribute("aria-label", spanData.title + " · " + timing);
      if (bindTooltip) bindTooltip(button, spanData, timing);
      button.addEventListener("click", () => openTask(spanData));
      track.appendChild(button);
      const row = doc.createElement("tr");
      const cell = doc.createElement("td");
      const action = create("button", "focus-detail-task", spanData.title);
      action.type = "button"; action.dataset.focusKey = "detail-" + key;
      action.addEventListener("click", () => openTask(spanData));
      cell.appendChild(action);
      row.append(cell, create("td", "", spanData.clockLabel || clock(spanData.startMin) + " to " + clock(spanData.endMin)),
        create("td", "", planned ? "Planned" : spanData.live ? "Tracking now" : "Tracked"));
      rows.appendChild(row);
    }
    // Every plan and actual interval keeps its exact coordinates. No stacking,
    // trimming, completion-based evidence, or opaque plans hiding tracked work.
    data.actual.forEach(s => add(s, false));
    data.planned.forEach(s => add(s, true));
    if (Number.isFinite(options.nowMinute) && options.nowMinute >= start && options.nowMinute <= end) {
      now.hidden = false; now.style.left = position(options.nowMinute) + "%";
      now.setAttribute("aria-label", "Current time " + clock(options.nowMinute));
      now.querySelector("time").textContent = clock(options.nowMinute);
      now.querySelector("time").hidden = position(options.nowMinute) < 12 || position(options.nowMinute) > 88;
    }
    if (focusedKey) {
      const replacement = Array.from(root.querySelectorAll("[data-focus-key]")).find(n => n.dataset.focusKey === focusedKey);
      (replacement || root.querySelector("summary")).focus({ preventScroll: true });
    }
  }
  return { model, render, PLAN_OVERLAP_OPACITY };
});
