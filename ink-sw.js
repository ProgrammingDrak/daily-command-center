"use strict";
/* global self, caches */
// Retired. Mycelium Ink was replaced by the Library journal (library-sw.js).
// A device that still has this worker installed gets this version on its next
// update check: it deletes the old Ink caches and unregisters itself.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => key.startsWith("mycelium-ink-shell-")).map(key => caches.delete(key))))
    .then(() => self.registration.unregister()));
});
