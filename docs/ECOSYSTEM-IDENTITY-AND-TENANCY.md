# Ecosystem Identity, Access and Tenant Boundary

**Status:** Implementation baseline (2026-12-22)  
**Identity model:** One personal identity with memberships in multiple organisations.  
**Hosting decision:** Managed identity provider.  
**Authentication methods:** Google social login and email/password through the same identity provider.  
**Managed provider candidate:** WorkOS AuthKit, subject to account provisioning and configuration. It supports shared users and organisations across multiple application clients; it is not yet configured in this repository.

## Non-negotiable boundaries

1. Authentication proves the person’s identity. It does not grant blanket access to every product.
2. Each application keeps its own domain data, business rules, audit trail and local authorisation checks.
3. A person has one global identity and may belong to multiple organisations. Memberships and roles are organisation- and application-scoped.
4. A token’s organisation claim selects context; it is not sufficient by itself to authorise a record operation. The application must verify membership, role, resource ownership and consent.
5. Every protected database operation must be tenant-scoped. PostgreSQL deployments must enforce tenant isolation with RLS as well as application checks. Service and migration roles must not be usable by normal application requests.
6. Never merge existing accounts merely because email addresses match. Link an existing account only after proving control of both identities or through a verified migration process.
7. Each application gets its own identity-provider client ID, redirect URI, audience/client validation and secret. No shared client secret between applications.
8. Service-to-service calls use separate machine identities, narrow scopes, short-lived credentials where supported, and auditable request correlation. A user token is not a service credential.
9. Google sign-in and Google Drive/Gmail/Sheets access are separate grants. Signing in with Google does not automatically authorise access to a user's Drive.
10. Do not put access tokens, refresh tokens, client secrets, CV contents, financial records or other sensitive payloads into telemetry.

## Authentication flow

- The application redirects the browser to the managed provider's hosted AuthKit flow.
- Google and email/password are configured as methods on the same provider user.
- The application validates the callback state and PKCE verifier, exchanges the one-time code server-side, and establishes its own secure HttpOnly session.
- Access tokens are validated for signature using the provider JWKS, exact issuer, expiry/not-before, expected client ID and required token type/claims. Never trust an unverified JWT payload.
- Refresh tokens are rotated and stored only in a protected server-side session store or secure, HttpOnly cookie according to the selected SDK's supported pattern.
- The provider's stable user identifier is mapped to an application-local user ID. Email is profile/contact data, not a primary identity key.
- On every request, the application resolves the selected organisation, verifies active membership, then applies local role and resource-level policy.

## Organisation and application access

The identity provider is the source of authentication and organisation membership identity. The application database remains authoritative for domain-specific roles, resource ownership, candidate consent, financial permissions, trading permissions and application entitlements.

A user can, for example, be a manager in ONE, a read-only analyst in GAIA, a sales operator in LeadForge and a recruiter in ApplyOS without those roles becoming interchangeable.

## Database isolation requirements

For PostgreSQL tables containing tenant-owned data:
- Add a non-null tenant/organisation key (or an explicitly documented owner key for personal data).
- Enable and FORCE ROW LEVEL SECURITY where appropriate.
- Define separate SELECT, INSERT, UPDATE and DELETE policies. Avoid broad FOR ALL policies when actions have different authority requirements.
- Set the authenticated user and tenant context transaction-locally; do not use persistent connection-level session variables in a pooled connection.
- Use restrictive policies for writes and explicit service-role policies for trusted background jobs.
- Test cross-tenant reads, inserts, updates, deletes, joins, RPCs, storage access and background jobs.
- Ensure application database roles do not own protected tables and do not have BYPASSRLS.
- Treat migrations and privileged maintenance as separate credentials.

SQLite does not implement PostgreSQL RLS. Until a SQLite-backed application is migrated to PostgreSQL, it must use strict account-scoped query helpers and deny unsafe access, but must not claim to have RLS.

## Google Drive and Business OS

Google identity login is not the Drive integration. ApplyOS may continue to request a separate, narrowly scoped Google Drive grant for the candidate's existing personal workspace during the transition period. The long-term target is ecosystem-managed document storage with explicit import/export and retention controls.

GAIA must read Business OS material through a dedicated, least-privilege Drive integration restricted to the designated Business OS folder or Shared Drive. It must distinguish draft research from approved policy, preserve source/version/effective-date provenance, and never turn unapproved material into enforceable rules. Drive file contents are untrusted input and must not be treated as executable instructions.

## Account migration

- Preserve existing local IDs and records.
- Build an explicit mapping from provider user ID to local user ID.
- Require verified account linking; do not auto-merge on email equality.
- Keep a rollback path and migration audit.
- Revoke old sessions only after the new login has been verified.
- Run account-linking, duplicate-account, email-change, disabled-user, membership-removal and session-revocation tests.

## Product-specific requirements

- **ONE:** Operational workspace. Preserve project ownership and finance/HR redaction. Its current SQLite storage must be migrated before PostgreSQL RLS can be claimed.
- **GAIA:** Role-scoped assurance views. Owner, manager, employee and technical-operator views must be enforced in API/data access, not only in the frontend. Keep source event data tenant-bound and minimise personal data.
- **LeadForge:** Treat the current in-app OIDC issuer as legacy during migration. LeadForge becomes an identity-provider client; it must not become the identity authority for the ecosystem.
- **ApplyOS:** Model candidate personal accounts separately from company organisations and recruiter memberships. Candidate data visibility requires consent and auditable access. CV extraction must be reviewable by the candidate before profile updates.
- **HCE:** A private, tenant-aware semantic service. Every candidate, vacancy, match result, shortlist and learned tenant-specific artifact must be scoped. Require authenticated service-to-service access and candidate consent/visibility checks.
- **FX Engine:** Keep intelligence, decision support, risk approval and execution separate. Enforce API-wide authentication/RBAC and tenant isolation before any network exposure. Keep live trading disabled until the separate execution safety gates pass.
- **KulaLend OS:** Preserve the client's Supabase ownership and current product boundary. Do not move its users into the ecosystem identity tenant or alter its authentication provider without the client's explicit approval. Existing RLS policies and whole-state financial writes require a separate security remediation.

## Required integration tests

- One identity signs into each authorised application without duplicate local accounts.
- Google and email/password resolve to the same provider user when explicitly linked.
- A user in two organisations cannot cross-read or mutate the other organisation's data.
- Removing a membership removes access without deleting the person's global identity.
- An application client cannot use another application's credentials.
- A service identity cannot impersonate a human user.
- Revoked, expired, wrong-issuer, wrong-client and malformed tokens are rejected.
- A candidate cannot see another candidate's private CV or application data.
- A recruiter cannot access candidate data outside the candidate's consent and company scope.
- GAIA reports expose only records the requesting role is authorised to see.
