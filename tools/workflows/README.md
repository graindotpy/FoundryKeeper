CI and release workflows. They live here because the token that pushed this branch can't create
files under `.github/workflows/`. Move them there (`git mv tools/workflows/*.yml .github/workflows/`)
to turn on CI for pull requests and GitHub releases on `v*` tags (Foundry's manifest URL points at
the latest release).
