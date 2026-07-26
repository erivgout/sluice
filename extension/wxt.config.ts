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
    name: 'openvdh',
    description:
      'Detect, enumerate and download HLS, DASH and progressive media from the pages you visit.',
    // Permissions are added milestone by milestone; M0 ships the minimum.
    permissions: ['storage'],
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              // Firefox requires a stable id for MV3 signing.
              id: 'openvdh@openvdh.invalid',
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
