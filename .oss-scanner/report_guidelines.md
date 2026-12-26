# How we would like reports written

## Layout and length
- Under one page, with these sections in this order: Summary, Affected code, Attacker's starting position, Reproduction, Impact, Suggested fix.

## What every report should state
- The commit you scanned, and the files and functions involved, with line numbers.
- What the attacker holds at the start: no token, a patient token, a clinician token, a backend service client, or a registered app. Name the scopes and launch context.
- The HTTP requests that reproduce it, as curl commands or a `bun test` file, and the response that shows the flaw.
- Which pipeline stage fails (see `docs/fhir-proxy.md`), and the access posture mode it needs.

## Style
- Plain text. One root cause per report. Start the title with the component, for example "consent:" or "oauth:".
- Never include real patient data; the test fixtures in `backend/test/` are enough.
