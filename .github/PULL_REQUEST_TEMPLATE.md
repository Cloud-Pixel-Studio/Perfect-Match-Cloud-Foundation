## Outcome

Describe the user-visible result and the bounded scope of this pull request.

## Authorization and traceability

- Issue:
- Activation actor:
- Branch:
- Checkpoint before development:
- CP-06 manifest:

## Verification

- [ ] Relevant unit and integration tests pass.
- [ ] Tenant isolation and explicit QMS capabilities were reviewed.
- [ ] Formatting, lint and strict type checks pass.
- [ ] Secret detection passes for worktree and history.
- [ ] Dependency, SAST and image gates pass or findings are documented and approved.
- [ ] Migration upgrade, downgrade protection and restore behavior were validated when applicable.
- [ ] Playwright/axe and screenshot review pass when UI changed.
- [ ] Rollback or recovery procedure is documented and tested.

## Security findings

List residual findings, severity, reachability, business impact and remediation owner. Automated scanners are evidence, not proof of security.

## Data and migration impact

State whether schemas, tenant data, audit history, object storage or commercial entitlements change.

## Visual evidence

For interface changes, follow the [QMS visual standard](../docs/product/UI_DESIGN_STANDARD.md).

- Affected screens, roles and shared patterns used:
- Playwright and axe results, including keyboard navigation and applicable access and recovery states:
- Mobile and desktop captures with synthetic data covering light and dark themes:
- Authenticated demo checks, including any pending cases:

If the pull request has no user-interface impact, mark this section as not applicable.

## Human gates

- [ ] Independent reviewer approved.
- [ ] Security reviewer approved when required.
- [ ] Product owner approved behavior and migration impact.
- [ ] Rollback readiness confirmed.
- [ ] No automatic merge or production deployment is enabled.
