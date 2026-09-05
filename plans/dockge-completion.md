# plans/dockge-completion.md — P2 domain-aware suggestions

Goal: Tab suggests Dockge knowledge (stack names, service names, compose
subcommands), not only filesystem/CLI completion.

- [ ] backend: `terminalSuggest` agent-socket query returning stacks/services (reuse `Stack.getStackList`) + docker `__complete` passthrough
- [ ] frontend: readline integration — bind \t to an inline popup widget fed by the query (xterm overlay), keeping shell completion as fallback
- [ ] `dc ps\t` suggests services of the cwd's stack (cwd→stack resolution already implied by stacks dir)
- [ ] i18n namespace `completion.*` + tests for matching/ranking (pure module, Vitest)

Each step = one commit; stop at the first step that touches backend+frontend
contracts to get them reviewed together (AGENTS: multi-domain steps get split).
