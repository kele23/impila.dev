// Dayjs init inside this, so it has to be the first import.
import "../../../common/util-common";

import { createApp } from "vue";
import "@fontsource/jetbrains-mono";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import App from "./App.vue";
import { i18n, initLocale } from "./lib/i18n";
import { router } from "./router";
import { initTheme } from "./stores/theme";

initTheme();
void initLocale();
document.title = "Dockge - " + location.host;

const app = createApp(App);
app.use(router);
app.use(i18n);
app.mount("#app");
