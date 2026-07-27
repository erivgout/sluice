import { defineConfig } from 'wxt';
import preact from '@preact/preset-vite';
import tailwindcss from '@tailwindcss/vite';

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: '.',
  outDir: '.output',
  // MV3 on both targets. Firefox MV3 has no service workers — WXT emits an event
  // page instead — which is why the background entrypoint must not assume a
  // ServiceWorkerGlobalScope. See docs/architecture.md.
  manifestVersion: 3,
  vite: () => ({
    plugins: [preact(), tailwindcss()],
  }),
  manifest: ({ browser }) => ({
    // __MSG_ keys resolve against public/_locales. English only for now
    // (PLAN §6); adding a locale is a new messages.json and nothing else.
    default_locale: 'en',
    name: '__MSG_extensionName__',
    description: '__MSG_extensionDescription__',
    action: { default_title: '__MSG_extensionName__' },
    // Permissions are added milestone by milestone.
    //   storage    — the per-tab registry lives in storage.session (M1)
    //   webRequest — observational only; MV3 removed webRequestBlocking, which
    //                we neither have nor need (M1)
    //   tabs       — tab lifecycle, and the popup resolving its own tab (M1)
    //   downloads  — staging assembled tracks to disk, and saving the result (M5)
    //   offscreen  — URL.createObjectURL does not exist in an MV3 worker (M5)
    //   nativeMessaging — talking to sluice-host for the remux (M5)
    permissions: [
      'storage',
      'webRequest',
      'tabs',
      'cookies',
      'downloads',
      'nativeMessaging',
      'declarativeNetRequestWithHostAccess',
      ...(browser === 'firefox' ? [] : ['offscreen']),
    ],
    // Detection has to see every request to find media, so this is genuinely
    // <all_urls>. There is no telemetry and nothing leaves the machine — see
    // PLAN §1.2 and the data_collection_permissions declaration below.
    host_permissions: ['<all_urls>'],
    web_accessible_resources: [
      {
        resources: ['manifest-capture-main.js'],
        matches: ['<all_urls>'],
      },
    ],
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              // Firefox requires a stable id for MV3 signing.
              id: 'sluice@sluice.invalid',
              strict_min_version: '128.0',
              // The project collects nothing — see PLAN §1.2. Declaring "none"
              // is both accurate and required by AMO for new extensions.
              data_collection_permissions: { required: ['none'] },
            },
          },
        }
      : {}),
  }),
});
