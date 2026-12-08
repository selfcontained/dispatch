# Tunnel runner recovery compatibility

Contract 7 is the permanent tunnel recovery floor. Bumping the work contract
must never raise it implicitly. A floor change needs a documented migration
that keeps unattended enrolled runners recoverable. Contracts other than the
current work contract connect update-only, including a runner ahead of a rolled
back server. The server never automatically downgrades a runner. Its existing
Settings result is `deferred / runner_newer`; installed and server versions
remain available. Updating the server restores full service.

The frozen recovery sub-protocol consists of the WebSocket subprotocol name,
challenge/hello/welcome/refused frames, signature domain and newline-separated
nonce/origin/registration binding; command errors (including `fenced`) and the
narrower upcall errors; describe/health, update offer/fence/activate/confirm/cancel
and status; retained session alive/attach and read-only ACP replay proof;
manifest envelope and canonical signed bytes; revisioned and revisionless HTTPS
artifact URLs; updater stage/activate helper inputs and handoff format support.
Unknown object fields are ignored by contract-7 operation decoders. Its upcall
error enum cannot accept `fenced`; recovery refusal uses `unavailable` there.

## Fixture generations

`test/fixtures/update-compatibility/contract-7` preserves decoders and operation
shapes from tunnel contract 7 at 426c8cebf (its error decoder behavior is also
documented by b91743397). Contract 8 preserves the implementation at fa9d77887.
Conversation JSON records the successful update lifecycle with fixed identities
and an empty retained inventory; cancel is an independent terminal branch.
These are wire JSON, not generated expectations from the current schemas.

Never edit an existing generation to make a failure pass. Record a new generation
before a contract bump: copy the outgoing release's update.ts, validation.ts,
placement.ts and update-format.ts into `contract-N`, record its recovery operation
shapes from surface.json and its actual wire conversation, and add their SHA-256s
to sha256.json. The release test requires the previous generation. Existing
hashes pin all old bytes; archived decoders read current messages and current
decoders read archived messages. Any incompatible frozen-surface change needs
a compatible bridge that keeps the old generations passing, not fixture edits.

## Automatic recovery and skipped releases

Ordinary automatic updates honor the saved preference (new registrations default
to enabled). An update-only runner cannot serve new work, so recovery overrides
the preference. Recovery waits for a fresh idle health sample before creating any attempt,
hold or fence, so long turns consume neither a deadline nor retry budget.
The recovery fence retains compatible sessions. With the hold and restricted
admission blocking new prompts, the coordinator reads fresh runner health and
waits for existing turns to finish before activation. Parked sessions survive
through retained attach/replay proof. It retries with existing backoff,
trial, suppression and rollback safeguards, and never interrupts a live session.

`floor.json` is an anti-downgrade floor on the target, not a minimum source
version. `previous-verified` stores the locally verified rollback executable;
it does not require the immediately preceding published release. Recovery uses
the server's current signed artifact directly; skipped releases need no chain.
The target must retain a readable handoff format (or update only when idle),
platform support and a signature trusted by the oldest supported runner.

Signing-key retirement can strand an offline runner if every target signature
uses keys it never received. Preserve an original trusted signature or publish
a bridge release signed by an original trusted key. A compromised key or an
artificially high persisted floor may require explicit trusted reinstall with
`--allow-downgrade`; the server must not erase that protection automatically.
Artifact availability, intact enrollment credentials and reachability remain
prerequisites. Native helper/service-manager behavior needs real-runner validation.

`retained-v1` is a supplemental fixture generation; the original generations
and their hashes remain unchanged. It adds a retaining fence and non-empty
retained inventory plus NDJSON hello/welcome/replay_complete bytes observed by
the in-process conformance session client. Archived contract-7/8 host schemas
validate the proof frames both ways. The conformance test compares the actual
fence_ready inventory and proof-channel bytes against this tape, then confirms
the session still accepts a prompt after update. Coordinator replay also consumes
these retaining replies. This is a protocol replay, not execution of a historical
native runner binary or a service-manager swap.
