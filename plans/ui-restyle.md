# plans/ui-restyle.md — P4 visual system

- [ ] token-driven restyle page by page: Console → StackList → Dashboard → Compose → Settings (one PR-equivalent commit each; keep Bootstrap components intact until their page is migrated)
- [ ] Pinia store replacing `$root` socket/lang/theme mixins (keep public API stable during migration)
- [ ] split Compose.vue (865 lines upstream) into panels below 300 lines
- [ ] Ctrl+K command palette: search stacks/services, jump, deploy/stop actions
- [ ] remove Bootstrap + bootstrap-vue-next; switch style.css to full `@import "tailwindcss"` with preflight; fix Appearance/theme settings to read DESIGN tokens
