# plans/quality.md — P5 testing baseline

- [ ] Vitest infra (node env; jsdom for components): unit for `stack.ts` config parsing/`getComposeOptions`, terminal naming utils, completion matching
- [ ] Playwright smoke: setup→login→create stack→edit YAML→deploy (against local instance with DOCKER_HOST sandbox)
- [ ] CI: pnpm-based workflow running lint + check-ts + test + build
- [ ] socket payload validation types (shared `common/` interfaces consumed by both sides)
