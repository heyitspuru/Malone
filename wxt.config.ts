import { defineConfig } from 'wxt';
import { HOST_PERMISSIONS } from './lib/providers';

export default defineConfig({
  // Function form so .env is loaded before the manifest is built.
  manifest: () => {
    const clientId = import.meta.env.WXT_GOOGLE_CLIENT_ID;
    const key = import.meta.env.WXT_EXTENSION_KEY;

    // Chrome refuses to load a manifest with an empty oauth2.client_id, so the whole block is
    // omitted until .env has one. Spike (a) runs fine without it; (b) and (c) need it.
    if (!clientId)
      console.warn('\n[malone] no WXT_GOOGLE_CLIENT_ID — building without oauth2 (SPIKES.md step 4)\n');

    return {
      name: 'Malone',
      description: 'Colour-codes Gmail inbox rows by job-application status.',
      // `contextMenus` is deliberately NOT requested, despite the spec listing it. Measured on
      // a real inbox: Gmail calls preventDefault + stopPropagation on `contextmenu` over a
      // thread row, so the native menu never opens there and extension menu items are
      // unreachable. The palette is injected DOM bound in the capture phase instead
      // (lib/palette.ts), so the permission would grant access nothing uses.
      permissions: ['storage', 'identity'],
      // Gmail, plus exactly the LLM origins lib/providers.ts offers — no hand-maintained list.
      host_permissions: ['https://gmail.googleapis.com/*', ...HOST_PERMISSIONS],
      ...(clientId
        ? {
            oauth2: {
              client_id: clientId,
              // gmail.modify only. Never gmail.readonly, never anything broader.
              scopes: ['https://www.googleapis.com/auth/gmail.modify'],
            },
          }
        : {}),
      // Pins the extension id across `dev` and `build`. See SPIKES.md step 2.
      ...(key ? { key } : {}),
    };
  },
});
