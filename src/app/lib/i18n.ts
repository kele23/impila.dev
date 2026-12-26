// Performance: use the precompiled browser build of vue-i18n (types come from env.d.ts).
import { createI18n, useI18n } from "vue-i18n/dist/vue-i18n.esm-browser.prod.js";

import en from "../../lang/en.json";

const languageList: Record<string, string> = {
    "bg-BG": "Български",
    "es": "Español",
    "de": "Deutsch",
    "fr": "Français",
    "pl-PL": "Polski",
    "pt": "Português",
    "pt-BR": "Português-Brasil",
    "sl": "Slovenščina",
    "tr": "Türkçe",
    "zh-CN": "简体中文",
    "zh-TW": "繁體中文(台灣)",
    "ur": "Urdu",
    "ko-KR": "한국어",
    "ru": "Русский",
    "cs-CZ": "Čeština",
    "ar": "العربية",
    "th": "ไทย",
    "it-IT": "Italiano",
    "sv-SE": "Svenska",
    "uk-UA": "Українська",
    "da": "Dansk",
    "ja": "日本語",
    "nl": "Nederlands",
    "ro": "Română",
    "id": "Bahasa Indonesia (Indonesian)",
    "vi": "Tiếng Việt",
    "hu": "Magyar",
    "ca": "Català",
    "ga": "Gaeilge",
    "de-CH": "Schwiizerdütsch",
    "mag": "मगही",
    "mai": "मैथिली",
};

const rtlLangs = ["fa", "ar-SY", "ur", "ar"];

type Messages = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep-merge the app locale fragments (and freshly loaded locale files) into a message tree. */
function mergeMessages(target: Messages, source: Messages): Messages {
    const output: Messages = { ...target };
    for (const [key, value] of Object.entries(source)) {
        const existing = output[key];
        if (isRecord(existing) && isRecord(value)) {
            output[key] = mergeMessages(existing, value);
        } else {
            output[key] = value;
        }
    }
    return output;
}

function buildEnglishMessages(): Messages {
    return mergeMessages({}, en as Messages);
}

const messages: Record<string, Messages> = {
    en: buildEnglishMessages(),
};

for (const lang of Object.keys(languageList)) {
    messages[lang] = {
        languageName: languageList[lang],
    };
}

export const currentLocale = (): string =>
    localStorage.locale ||
    (languageList[navigator.language] && navigator.language) ||
    (languageList[navigator.language.substring(0, 2)] && navigator.language.substring(0, 2)) ||
    "en";

export const localeDirection = (): "rtl" | "ltr" => {
    return rtlLangs.includes(currentLocale()) ? "rtl" : "ltr";
};

function applyPageLocale(locale: string): void {
    const html = document.documentElement;
    html.setAttribute("lang", locale);
    html.setAttribute("dir", localeDirection());
}

export const i18n = createI18n({
    legacy: false,
    globalInjection: true,
    locale: currentLocale(),
    fallbackLocale: "en",
    messages: messages as unknown as NonNullable<Parameters<typeof createI18n>[0]>["messages"],
    missingWarn: false,
    fallbackWarn: false,
    silentFallbackWarn: true,
    silentTranslationWarn: true,
});

const langModules = import.meta.glob("../../lang/*.json");

async function loadLocaleMessages(lang: string): Promise<void> {
    if (lang === "en") {
        return;
    }
    const loader = langModules["../../lang/" + lang + ".json"];
    if (!loader) {
        return;
    }
    const loaded = ((await loader()) as { default: Messages }).default;
    i18n.global.setLocaleMessage(lang, mergeMessages(messages[lang] ?? {}, loaded));
}

/** Boot-time locale init: apply the inferred locale and load its messages if needed. */
export async function initLocale(): Promise<void> {
    const lang = currentLocale();
    applyPageLocale(lang);
    await loadLocaleMessages(lang);
    i18n.global.locale.value = lang;
}

/** Change the active locale, persist it and load its messages on demand. */
export async function setLocale(lang: string): Promise<void> {
    if (lang !== "en" && !messages[lang]) {
        return;
    }
    await loadLocaleMessages(lang);
    i18n.global.locale.value = lang;
    localStorage.locale = lang;
    applyPageLocale(lang);
}

/** Language selector options (native names, as in the legacy setup screen). */
export const languageOptions = [
    {
        value: "en",
        label: "English",
    },
    ...Object.entries(languageList).map(([value, label]) => ({
        value,
        label,
    })),
];

export { useI18n };

export function translate(key: string, values?: Record<string, unknown> | unknown[]): string {
    let result: unknown;
    if (values === undefined) {
        result = i18n.global.t(key);
    } else if (Array.isArray(values)) {
        result = i18n.global.t(key, values);
    } else {
        result = i18n.global.t(key, values);
    }
    return String(result);
}

/**
 * Translate a backend ack message. `msgi18n` marks `msg` as a translation key.
 * Returns the display text, never a raw key for known messages.
 */
export function translateMessage(msg: unknown, msgi18n = false): string {
    if (msg === null || msg === undefined) {
        return "";
    }
    if (typeof msg === "object") {
        const record = msg as { key?: unknown; values?: unknown };
        if (typeof record.key === "string") {
            const values = record.values;
            if (Array.isArray(values)) {
                return translate(record.key, values);
            }
            if (isRecord(values)) {
                return translate(record.key, values);
            }
            return translate(record.key);
        }
        return "";
    }
    const text = String(msg);
    return msgi18n ? translate(text) : text;
}
