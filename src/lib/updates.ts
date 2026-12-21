/** How long a page that stays open goes without looking for a new version. */
const LOOK_AGAIN_MS = 60 * 60_000;

/**
 * Registers the service worker (offline shell and push messages) and keeps the site on its newest version.
 *
 * Left to itself the browser only looks for a new version once the page has stopped loading things, which a live map
 * never does: people stayed on old versions however often they reloaded. So ask at every start, and when someone comes
 * back to a page left open. The new version takes over by itself (see sw.ts); the files of the old one are then gone,
 * so the page has to start again.
 */
export function initUpdates() {
  const { serviceWorker } = navigator;
  // On the very first visit the worker takes over a page that is already up to date.
  let update = !!serviceWorker.controller;
  serviceWorker.addEventListener('controllerchange', () => {
    if (update) location.reload();
    update = true;
  });
  void serviceWorker
    .register('/sw.js', { scope: '/' })
    .then((registration) => {
      let looked = 0;
      const look = () => {
        if (document.visibilityState !== 'visible' || Date.now() - looked < LOOK_AGAIN_MS) return;
        looked = Date.now();
        // Fails when offline: then the next time.
        registration.update().catch(() => (looked = 0));
      };
      look();
      document.addEventListener('visibilitychange', look);
    })
    .catch(() => undefined);
}
