# npm holds and blocks

Every release attaches the tarball and provenance record of the core and of every
npm package (`veryfront-<version>.tgz`, `veryfront-<extension>-<version>.tgz`, each
with `.npm-provenance.json`), an index `veryfront-<version>.release-packages.json`,
and signed build provenance for each asset. Framework pins install first-party
packages from these assets, so neither the release nor its pins wait for npm.

npm stays the public channel:

- `npm RC publication` publishes each RC with `--tag rc`. It refuses to publish while
  an earlier RC that npm acknowledged is not visible yet, so the `rc` tag never moves
  backwards. That refusal, and an RC npm acknowledged but does not show within an
  hour, end the job with a warning instead of a failure.
- An acknowledged version npm still does not show after 48 hours is treated as
  abandoned, and later RCs publish again.

## Hold

The `npm hold watch` workflow runs every 30 minutes. Two hours after npm
acknowledged a version it still does not show, it opens an `npm-hold` issue assigned
to `NPM_HOLD_ASSIGNEE`, and closes it once npm shows the version or the publication
record expires. Nothing else is needed while npm reviews a version.

## Block

If npm reports that it blocked a version, run the `Record an npm block` workflow
with that version. It attaches `veryfront-<version>.npm-blocked.json` to the release.
Framework pins refuse a release that carries it, and also any release whose packages
npm still does not show 48 hours after it was published.

## Production

Staging may run a version npm holds. Production promotion of an image built on a
framework version waits until npm shows every first-party package the image installs
at that version, and a recorded or automatic block stops it. The index field
`npm_core_suspended` exempts the core package while its npm publication is suspended.
