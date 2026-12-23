# AWS HealthLake

Proxy Smart can sit in front of an [AWS HealthLake](https://aws.amazon.com/healthlake/) data store like in front of any FHIR server. Apps sign in at Proxy Smart and call its FHIR proxy; Proxy Smart enforces scopes, consent and audience rules and forwards each request to the data store.

## Register the data store

Add the data store endpoint, `https://healthlake.<region>.amazonaws.com/datastore/<id>/r4`, as a FHIR server in the admin UI or through `POST /admin/fhir-servers`. From then on it is served under its own Proxy Smart FHIR base URL, with the same SMART configuration, scopes and consent rules as every other registered server.

A data store only answers requests it can authenticate. Which requests that is depends on how the data store was created:

| Data store | What it accepts |
|---|---|
| SMART on FHIR enabled (`SMART_ON_FHIR`, `SMART_ON_FHIR_V1`) | The caller's SMART access token, checked by a token-validation function the data store invokes for every request. |
| AWS SigV4 (`AWS_AUTH`) | Requests signed with AWS credentials allowed to call it. |

## HealthLake integration

The integration that authenticates Proxy Smart to a data store is part of the AWS Marketplace editions of Proxy Smart (Standard and Enterprise). For a SMART-enabled data store it provides the token-validation function and generates the data store's identity provider configuration from the SMART configuration Proxy Smart publishes, so the data store enforces the token's SMART scopes as well. For an AWS SigV4 data store it signs every request Proxy Smart sends with the deployment's AWS role, optionally in an AWS session per user, so the data store's audit trail names the user.

The open-source edition registers a data store like any other FHIR server; it does not include the integration.
