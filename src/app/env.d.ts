/// <reference types="vite/client" />

declare const FRONTEND_VERSION: string;

// Type-only alias for the precompiled browser build imported at runtime.
declare module "vue-i18n/dist/vue-i18n.esm-browser.prod.js" {
    export * from "vue-i18n";
}
