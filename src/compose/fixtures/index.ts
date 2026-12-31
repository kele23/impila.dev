import anchorsExtends from "./valid/anchors-extends.yaml?raw";
import edgeCases from "./valid/edge-cases.yaml?raw";
import messyValid from "./valid/messy-valid.yaml?raw";
import volumesSecretsConfigs from "./valid/volumes-secrets-configs.yaml?raw";
import webApp from "./valid/web-app.yaml?raw";
import brokenSyntax from "./invalid/broken-syntax.yaml?raw";
import duplicateKeys from "./invalid/duplicate-keys.yaml?raw";
import duplicateProperty from "./invalid/duplicate-property.yaml?raw";
import noServices from "./invalid/no-services.yaml?raw";
import unknownRefs from "./invalid/unknown-refs.yaml?raw";

/**
 * Fixture corpus for the compose parse -> diagnostics -> format -> re-parse
 * round-trips. `valid/*` are canonical Compose documents that must stay
 * diagnostic-free (except messy-valid.yaml, which is deliberately
 * unformatted); `invalid/*` documents intentionally break YAML syntax or
 * service/volume/network references. The syntax-invalid files are excluded
 * from the json-yaml-validate workflow in .github/config/exclude.txt.
 */
export const VALID_FIXTURES = {
    "anchors-extends": anchorsExtends,
    "edge-cases": edgeCases,
    "messy-valid": messyValid,
    "volumes-secrets-configs": volumesSecretsConfigs,
    "web-app": webApp,
} as const;

export const INVALID_FIXTURES = {
    "broken-syntax": brokenSyntax,
    "duplicate-keys": duplicateKeys,
    "duplicate-property": duplicateProperty,
    "no-services": noServices,
    "unknown-refs": unknownRefs,
} as const;

export type ValidFixtureName = keyof typeof VALID_FIXTURES;
export type InvalidFixtureName = keyof typeof INVALID_FIXTURES;
