// @ts-ignore - composerize ships without complete type definitions
import composerize from "composerize";

export function composerizeDockerRun(dockerRunCommand: string): string {
    // Option: 'latest' | 'v2x' | 'v3x'
    let composeTemplate = composerize(dockerRunCommand, "", "latest");
    // Remove the first line "name: <your project name>"
    composeTemplate = composeTemplate.split("\n").slice(1).join("\n");
    return composeTemplate;
}
