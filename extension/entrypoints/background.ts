/**
 * MV3 service worker.
 *
 * M0: proves the entrypoint builds and runs on both browsers.
 * M1 adds the webRequest listeners and the per-tab media registry — see PLAN §5.2.
 */
export default defineBackground(() => {
  console.info('[sluice] background worker started');
});
