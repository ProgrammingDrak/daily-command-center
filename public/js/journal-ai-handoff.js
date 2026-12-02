// Send sketchbook pages to an AI chat app (ChatGPT or Claude) to read them.
//
// The sketchbook draws each chosen page to a PNG on this device. Then:
//   share   the system share sheet (phones, tablets, Safari, some desktops)
//           gives the images and the prompt to the ChatGPT or Claude app.
//   open    no share sheet: the page images download, the prompt goes to the
//           clipboard, and the chat site opens in a new tab.
// Nothing goes through the DCC server. There are no API keys.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.JournalAiHandoff = api;
})(typeof window === "undefined" ? null : window, function () {
  "use strict";
  // More pages than this make the images too small for the AI to read.
  const MAX_PAGES = 10;
  const APPS = {
    chatgpt: { id: "chatgpt", name: "ChatGPT", url: "https://chatgpt.com/" },
    claude: { id: "claude", name: "Claude", url: "https://claude.ai/new" }
  };
  const SHARED =
    "These are photos of pages from my handwritten journal. Ignore the paper lines, dots and grid. If you cannot read a word, write [?].";
  const PRESETS = [
    {
      id: "extract",
      label: "Extract the text",
      prompt: `${SHARED}\n\nTranscribe all the handwriting exactly. Keep the line breaks, lists and headings. Put a "--- Page N ---" line before each page.`
    },
    {
      id: "notes",
      label: "Clean notes",
      prompt: `${SHARED}\n\nTranscribe the handwriting, then rewrite it as clean, organized Markdown notes with headings and bullet points. Do not add information that is not on the pages.`
    },
    {
      id: "tasks",
      label: "Make a task list",
      prompt: `${SHARED}\n\nFind every action item, to-do and follow-up. Give me a checklist, one task per line, each one starting with a verb. Add the due date or person if the page shows one.`
    },
    {
      id: "summary",
      label: "Summarize",
      prompt: `${SHARED}\n\nGive me a short summary: the main points, the decisions, and the open questions.`
    },
    { id: "custom", label: "My own prompt", prompt: "" }
  ];

  function preset(id) {
    return PRESETS.find((p) => p.id === id) || PRESETS[0];
  }
  // The prompt the user can still edit before sending. One page reads better
  // as "this page" than as "these pages".
  function promptFor(id, count = 1) {
    const text = preset(id).prompt;
    if (count !== 1) return text;
    return text
      .replace("These are photos of pages", "This is a photo of a page")
      .replace(' Put a "--- Page N ---" line before each page.', "")
      .replace(" on the pages.", " on the page.");
  }
  function app(id) {
    return APPS[id] || APPS.chatgpt;
  }
  const pad = (n) => String(n).padStart(2, "0");
  // journal-2026-12-02-page-3.png
  function fileName(pageNumber, now = new Date()) {
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    return `journal-${day}-page-${pageNumber}.png`;
  }
  // canvas.toDataURL is synchronous, so the share sheet still sees the tap
  // that started it (Safari refuses a share after an await).
  function dataUrlToBytes(dataUrl) {
    const match = /^data:([^;,]+);base64,(.*)$/.exec(String(dataUrl));
    if (!match) throw new Error("This page could not be turned into an image.");
    const binary = (typeof atob === "function" ? atob : (s) => Buffer.from(s, "base64").toString("binary"))(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let n = 0; n < binary.length; n++) bytes[n] = binary.charCodeAt(n);
    return { type: match[1], bytes };
  }
  // A share sheet that takes files. Desktop Chrome without one falls back to
  // download + open.
  function canShareFiles(nav, files) {
    try {
      return !!(nav && typeof nav.share === "function" && typeof nav.canShare === "function" && nav.canShare({ files }));
    } catch {
      return false;
    }
  }
  // `copied` is false when the clipboard refused the prompt.
  function doneMessage(how, appName, count, copied = true) {
    const noun = count === 1 ? "page" : "pages";
    if (how === "share") return `Shared ${count} ${noun}. Pick ${appName} in the share sheet if you have not yet.`;
    if (!copied) return `${count} ${noun} downloaded. The prompt could not be copied. In ${appName}, drop in the images and type what you want.`;
    return `${count} ${noun} downloaded and the prompt copied. In ${appName}, drop in the images and paste the prompt.`;
  }
  return { MAX_PAGES, APPS, PRESETS, preset, promptFor, app, fileName, dataUrlToBytes, canShareFiles, doneMessage };
});
