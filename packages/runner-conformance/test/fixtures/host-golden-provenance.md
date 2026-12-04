# Host golden split

The `acp-host-golden-*` expectations and recording adapter moved from the server unchanged. `host-engine-golden.test.ts` now replays the public `session.launch` requests directly through the runner, drives its host client, and compares the original argv, engine JSON-RPC, environment, file-layout, and turn-origin goldens.

The three `host-launch-contract-*` samples were captured from the app runtime on 2026-12-04 through its real public runner lifecycle. Absolute fixture paths and random launch UUIDs were normalized to named placeholders. The large persona context is represented by `<persona-context>` and expanded from the same test case input; its full content remains checked by the original engine golden. The app has copies of these request samples and verifies its mapping independently, stopping at the public operation boundary without starting a host or provider.
