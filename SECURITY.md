# Security Policy

## Reporting a vulnerability

Please do not report security vulnerabilities in public issues, discussions or pull requests.

Report them privately through GitHub: [Report a vulnerability](https://github.com/proxy-smart/proxy-smart/security/advisories/new) (the **Security** tab, then **Report a vulnerability**). Only the maintainers see the report, and we can work on a fix with you in a private fork before anything is public.

If you cannot use GitHub, email [security@maxhealth.tech](mailto:security@maxhealth.tech).

A useful report says:

- what is affected: the component (backend, a package, an image) and the version or commit
- how to reproduce it, with the requests and the configuration involved
- what an attacker gains, as far as you know
- a fix, if you have one in mind

## What happens next

- We acknowledge the report within three business days.
- We confirm the issue, work out which releases it affects, and keep you updated while we fix it.
- The fix ships in a new release. We then publish a GitHub security advisory, crediting you unless you ask us not to.

Please give us a reasonable time to release a fix before disclosing the issue publicly.

## Supported versions

Fixes ship in the next release on each channel (`alpha`, `beta`, production). Older releases are not patched; upgrade to the latest release.

## Testing

Test against a deployment you run yourself. The repository's [Quick Start](README.md#quick-start) starts a local stack. Do not test against deployments you do not own, and do not run destructive tests against the shared public beta, which other people use.

## Automated security testing

Every beta deployment is scanned with the OWASP ZAP baseline scan, and a separate suite attacks the authorization model on a disposable two-node stack. Both run in GitHub Actions; [Compliance Reports](docs/compliance-reports.md#dynamic-web-scan) describes what they cover and how findings are triaged.
