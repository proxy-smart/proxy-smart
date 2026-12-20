# @proxy-smart/guards

Zero-dependency type guards for narrowing unknown JSON without type assertions, the FHIR reference parser, a reader for a server's SMART configuration, and the access posture contract every Proxy Smart deployment declares. The backend, the CLI, the admin UI and the sites built around a deployment import these instead of keeping their own copies.

| Export | What it is |
|---|---|
| `isRecord`, `requireRecord` | A plain JSON object (arrays excluded); `requireRecord` throws naming the value when it is anything else. |
| `stringEntries` | The string-valued entries of an object. |
| `parseJson`, `parseJsonRecord` | JSON text parsed without throwing: `undefined` (or `null` for a non-object) when absent or malformed. |
| `optionalString`, `optionalNumber` | The value when it has that type, else `undefined`. |
| `isStringArray`, `stringArray`, `stringList` | An array of strings; the strings of an array; one string or a list of them as a list. |
| `isOneOf` | Narrows a value to one of a closed set of string literals. |
| `isHttpUrl` | An absolute `http:` or `https:` URL. |
| `isAbsoluteUri` | Whether a string starts with a URI scheme (RFC 3986 §3.1), so it is absolute rather than a path. |
| `trimTrailingSlashes`, `sameOrigin`, `hostMatchesDomain` | A URL without its trailing slashes, in linear time; whether two URLs share scheme, host and port; whether a host matches a domain pattern (`.example.org` for the apex and its subdomains, `*.example.org` for subdomains only). |
| `parseFhirReference`, `FhirReference` | A literal FHIR reference read as its `type`, `id`, the `version` a `/_history/` pins and the `base` an absolute one names. `null` for `urn:`, contained (`#`) and conditional (`?`) references and for an id or version FHIR does not allow. |
| `literalReferenceTarget`, `referenceTarget`, `ReferenceTarget` | The `Type/id` a reference names and whether it is `local` to a given server base (relative, or directly under that base; anything deeper under it names nothing); `referenceTarget` is the same wherever the reference points. |
| `isFhirId`, `FHIR_ID_PATTERN`, `isPlainFhirPath` | A FHIR id (1 to 64 letters, digits, `-` and `.`, never only dots), and a path under a FHIR base with nothing encoded and no dot segments. |
| `fetchSmartConfiguration`, `parseSmartConfiguration`, `smartConfigurationUrl`, `SmartConfiguration`, `FetchSmartConfigurationOptions`, `SmartConfigurationFetch` | A FHIR server's `.well-known/smart-configuration`, fetched with a timeout through an injectable fetch (`SmartConfigurationFetch`, so a caller can route it through its own upstream client): `undefined` when the server serves none, an error on a 5xx or a network failure. `issuer`, `jwks_uri`, the endpoints, `capabilities` and `code_challenge_methods_supported` are typed, every other field is kept. Also exported as `@proxy-smart/guards/smart-configuration`. |
| `ENFORCEMENT_MODES`, `EnforcementMode`, `isEnforcementMode`, `requireEnforcementMode` | `enforce`, `audit-only` and `disabled`, the modes every access control runs in. |
| `ACCESS_POSTURE_SETTINGS`, `AccessPosture`, `AccessPostureKey`, `parseAccessPosture`, `accessPostureMode` | The keys of a deployment's `access-posture.json`, the setting that overrides each one, a parser that rejects any entry that is not a mode, and a reader for a single key, for a consumer that shows only some of them. Also exported as `@proxy-smart/guards/posture`. |

Like the other `@proxy-smart` packages it ships TypeScript source, so it needs a bundler or a runtime that loads `.ts` (Bun, Vite, tsx).
