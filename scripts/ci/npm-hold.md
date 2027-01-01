# npm holds and blocks

Every release attaches the tarball and provenance record of the core and of every
npm package (`veryfront-<version>.tgz`, `veryfront-<extension>-<version>.tgz`, each
with `.npm-provenance.json`), an index `veryfront-<version>.release-packages.json`,
and signed build provenance for each asset. Framework pins install first-party
packages from these assets, so neither the release nor its pins wait for npm.

npm stays the public channel:

- `npm RC publication` records a durable intent before writing to npm and releases
  the writer lock when npm acknowledges the batch. Before writing, each publisher
  checks the visible tags and unresolved intents. Each check allows three rounds
  per batch. If two consecutive rounds do not confirm settlement, the publisher
  defers the RC with a warning.
- `registry validation (npm RC)` reads the original intent, including any packages
  from an earlier attempt, outside the writer lock. It records settlement and
  proceeds to registry validation only after two clean rounds show every version
  and an `rc` tag at or above the highest applicable prerelease. A timeout leaves
  the intent open with a warning. A later publisher can independently confirm
  the same conditions if the validator stops. Maintenance releases write only
  `rc-history` and go directly to registry validation.
- Publications run one at a time. A run that gets its turn while a newer RC on `main`
  that contains it has passed its checks and waits gives way: it records `superseded by
  <sha>` in its summary and finishes without writing to npm, so only the newest waiting
  RC publishes. Its GitHub release and framework pins are not affected. A publication
  that started always finishes. Stable and maintenance releases never give way, and if
  the check for a newer RC fails, the run publishes.
- If that newer publication then fails, the registry gate watchdog runs it once more. If
  it fails again or was cancelled, the watchdog publishes the newest run that gave way.
  A publication that npm refused partway may still land, so that run can stay off npm
  until the failed version settles or is treated as abandoned after 48 hours. The
  watchdog tries a publication that was kept off npm again every hour, unless a newer
  RC publishes. It stops when the run reaches 45 attempts; the next RC then publishes
  instead. An RC npm acknowledged but does not show yet counts as published, so the runs
  that gave way to it are not tried. Setting the Actions variable
  `REGISTRY_WATCHDOG_DISABLED` to `true` turns giving way and these retries off.
- An acknowledged version npm still does not show after 48 hours is treated as
  abandoned, and later RCs publish again.

## Hold

The `npm hold watch` workflow runs every 30 minutes. Two hours after npm
acknowledged a version it still does not show, it opens an `npm-hold` issue assigned
to `NPM_HOLD_ASSIGNEE`, and closes it once npm shows the version or the publication
record expires. Nothing else is needed while npm reviews a version.

## Failed publication

When the `npm RC publication` job itself failed partway (for example npm's token
exchange answered 5xx for one package), the hold issue says so and links the
publishing run instead of describing an npm hold. Waiting does not publish the
remaining packages: re-run the failed jobs of that run. The publish script skips
packages already published for the same commit, and the tested npm artifact stays
available for the run's retention period. A 5xx token exchange followed by npm's
bare `E404` is retried within the existing attempt limit; a `404` with no 5xx
exchange in npm's debug log (a missing package or trusted publisher) fails at
once and needs a check of the trusted publisher on npmjs.com. Later RCs stay off
npm until the failed version settles or is abandoned after 48 hours.

## Block

If npm reports that it blocked a version, run the `Record an npm block` workflow
with that version. It attaches `veryfront-<version>.npm-blocked.json` to the release.
Framework pins refuse a release that carries it.

## Production

Staging and production may run a version npm holds or never received: an image that
installs every first-party package from its attested release asset does not need npm. An
image that still installs one from npm waits until npm shows that exact version. A
recorded block stops both.
