<!--
Title: <type>(<scope>): <summary> — imperative, lowercase, no trailing period, <= 72 chars.
-->

## Summary

<!-- What does this change do and why? Link issues with "Closes #123". -->

## Changes

<!-- Notable changes grouped by component (nb-ingress, console/server, console/web, images, deploy, CI, docs). -->

-

## Testing

<!-- Commands run and observed results; attach screenshots for UI changes. -->

- [ ] `make test`
- [ ] `make compose-config` & `make discover`
- [ ] `make bake` & `make test-e2e` (required for container, runtime, RFB, or security changes)

## Security & Architecture Checklist

- [ ] Preserves zero published host ports and zero `eth0` listeners (`deploy/docker-compose.yml`, `nb-ingress`, `console`, `browser-*`)
- [ ] Preserves `cap_drop: [ALL]`, `no-new-privileges:true`, non-root `1000:1000`, and `enable_icc: "false"`
- [ ] API changes start in `docs/API.md` with matching server/web types and tests
- [ ] New UI copy and error codes exist in both `console/web/src/i18n/en.ts` and `zh.ts`
- [ ] No secrets or `deploy/.env` files are included in this PR
