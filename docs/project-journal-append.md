# Protected local journal append

This optional owner/private contract is metadata telemetry, not launch authority.
The default project protocol and the two-key journal protocol stay unchanged.
During successful startup availability negotiation, a producer may call
`dchat project journal-describe` once. This explicitly initializes only the
canonical metadata registry and kind marker; no target database, consent,
runtime, providers or jobs are opened. Old/missing helpers have no direct-append
support: do not infer a root.

The closed descriptor and bounded event codec are defined in
`src/project-journal-contract.ts`. Cache the complete descriptor together with
the expected owner/HOME canonical root used during clean helper negotiation.
It binds a registry path, native BigInt `dev:ino:birthtimeNs` file identity
(not the conversation store identity format), fixed schema ID and persistent
registry-kind UUID. Loss/replacement, unsafe properties, changed marker or
incompatible schema invalidates the binding; never silently rebind on a request.

`src/project-journal-append.ts` is the public reference validator/writer.
Root/runner consumers **must implement the fixed contract in their own code**.
Never dynamically import/evaluate modules from a helper installation inside a
credential-bearing runner, and never accept SQL, table names, imports, commands
or an arbitrary root from a descriptor. The exact literal schema and append SQL
in that source are authoritative. This is the same journal and canonical
append order read by `dchat launches list`, not a spool or merged second log.

The direct path is existing-only: validate/pin the private canonical UID-owned
file and root (no hard links, symlinks or specials), open an encoded SQLite URI
with `mode=rw`, verify identity again, then take a bounded SQLite write
transaction. Require the fixed metadata-only schema and matching kind UUID
before the fixed parameterized insert. Duplicate event IDs are idempotent only
for the identical canonical event. Neither direct append nor failed binding
checks may initialize/migrate anything, mutate receipts/targets, or touch
permanent lease inodes.

The reference `tryAppendExistingLaunchJournal` returns recorded/notSupported/
notRecorded without throwing over a primary operation result. It has a fixed
50ms SQLite busy allowance and no retries or helper spawn; it is independent
of an exhausted helper/request deadline. Payloads stay bounded by the codec.
Synchronous OS/filesystem I/O cannot promise completion on wedged storage;
cache availability is not a durability/attestation guarantee. Failure to append
must never replace a primary launch error or trigger business retries.

Detailed transport diagnostics remain producer-owned; optional diagnostic UUIDs
are not artifact handles or grants. Before any compatible descriptor has ever
been acquired, persistence is honestly unsupported. Node22 acceptance remains
CI-owned unless actually exercised; the reference is not permission to install
or change an operator runtime.
