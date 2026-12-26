# How we would like patches made

## Size and scope of a fix
- Fix the class of bug where it is decided: if a check belongs in a shared helper (for example under `backend/src/lib/` or `packages/guards`), fix the helper and its callers rather than one call site.
- No unrelated refactoring.

## Code style
- TypeScript, strict. No `any`, no type assertions that bypass the type system.
- No code comments unless a line would be unclear without one, and then one short line.
- Keep each source file under 600 lines.

## Tests
- Add a regression test next to the existing tests in `backend/test/`, named after the behavior, that fails before the fix and passes after it.

## Branch and commit message
- Against the `develop` branch.
- Conventional commit subject, for example "fix(consent): ...". Keep the message neutral: describe the change, not how to exploit it.
