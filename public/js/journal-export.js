// Export every journal on this device as one .zip of Markdown files.
// The archive is made in the browser. Nothing is sent to a server.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.JournalExport = api;
})(typeof window === "undefined" ? null : window, function () {
  "use strict";
  const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  // A plain "stored" zip (no compression). Small code, opens on every system.
  const ZIP_MAX_BYTES = 3.5 * 1024 * 1024 * 1024;
  function writer(now) {
    const encoder = new TextEncoder();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [], central = [];
    let offset = 0, count = 0;
    // `data` is what goes into the archive: bytes, or a Blob kept as a reference.
    function add(fileName, crc, size, data) {
      const name = encoder.encode(fileName);
      const header = (signature, extra) => {
        const fixed = new DataView(new ArrayBuffer(extra ? 46 : 30));
        let at = 0;
        const u16 = (v) => { fixed.setUint16(at, v, true); at += 2; };
        const u32 = (v) => { fixed.setUint32(at, v, true); at += 4; };
        u32(signature);
        if (extra) u16(20);
        u16(20); u16(0x0800); u16(0); u16(time); u16(date);
        u32(crc); u32(size); u32(size);
        u16(name.length); u16(0);
        if (extra) { u16(0); u16(0); u16(0); u32(0); u32(offset); }
        return new Uint8Array(fixed.buffer);
      };
      central.push(header(0x02014b50, true), name);
      const local = header(0x04034b50, false);
      parts.push(local, name, data);
      offset += local.length + name.length + size;
      count++;
      if (offset > ZIP_MAX_BYTES) throw new Error("The export is larger than 3.5 GB. Export from a computer, or remove some photos first");
    }
    function finish() {
      const centralSize = central.reduce((sum, part) => sum + part.length, 0);
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, count, true);
      end.setUint16(10, count, true);
      end.setUint32(12, centralSize, true);
      end.setUint32(16, offset, true);
      return [...parts, ...central, new Uint8Array(end.buffer)];
    }
    return { add, finish, bytesOf: (file) => file.bytes || encoder.encode(file.text || "") };
  }
  function zip(files, now = new Date()) {
    const out = writer(now);
    for (const file of files) {
      const data = out.bytesOf(file);
      out.add(file.name, crc32(data), data.length, data);
    }
    const all = out.finish();
    const bytes = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of all) { bytes.set(part, at); at += part.length; }
    return bytes;
  }
  // The same archive as a Blob. A file with `blob` (a photo) is read once for
  // its checksum and then kept as a reference, so the photos are not all in
  // memory at the same time.
  async function zipBlob(files, now = new Date()) {
    const out = writer(now);
    for (const file of files) {
      if (!file.blob) {
        const data = out.bytesOf(file);
        out.add(file.name, crc32(data), data.length, data);
        continue;
      }
      out.add(file.name, crc32(new Uint8Array(await file.blob.arrayBuffer())), file.blob.size, file.blob);
    }
    return new Blob(out.finish(), { type: "application/zip" });
  }
  const safe = (value) => String(value || "untitled").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[-. ]+|[-. ]+$/g, "").slice(0, 80) || "untitled";
  // One Markdown file for each journal, plus an index of titles and addresses.
  function libraryFiles(records) {
    const used = new Set(), index = [];
    const files = records.map((record) => {
      const slug = String(record.slug), fm = record.frontmatter || {};
      const folder = /\/notebooks\//.test(slug) ? "notebooks" : /\/tasks\//.test(slug) ? "task-journals" : "journals";
      let name = `${folder}/${safe(folder === "journals" ? fm.date || slug.split("/").pop() : fm.title || slug.split("/").pop())}`;
      if (used.has(name)) name += "-" + safe(slug.split("/").pop());
      used.add(name);
      index.push({ file: name + ".md", slug, title: fm.title || null, date: fm.date || null, synced: !record.dirty });
      return { name: name + ".md", text: record.body || "" };
    });
    return [...files, { name: "index.json", text: JSON.stringify({ exported: new Date().toISOString(), journals: index }, null, 2) }];
  }
  return { zip, zipBlob, crc32, libraryFiles };
});
