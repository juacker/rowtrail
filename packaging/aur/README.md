# Maintaining rowtrail-bin

`PKGBUILD` builds the current recipe locally with `makepkg -s`. The release workflow publishes the recipe and `makepkg --printsrcinfo` output to the `master` branch of `ssh://aur@aur.archlinux.org/rowtrail-bin.git`. The first push registers the package. Subsequent pushes update it.

Configure the GitHub environment `aur` with the secret `AUR_SSH_PRIVATE_KEY`. Register its public key with an AUR account permitted to submit and maintain `rowtrail-bin`. AUR SSH keys authenticate the whole account. Use an account that maintains only this package if that scope is required. Restrict the environment to the `main` branch and protected stable release tags, and restrict who can create those tags. The workflow verifies the AUR Ed25519 host fingerprint published on the AUR home page.

Publish the x86_64 archive and checksum together with a stable `vMAJOR.MINOR.PATCH` GitHub release. The workflow targets the latest stable release, verifies the archive against the published digest and checksum, and starts each new package version at `pkgrel=1`. For the first submission, or to retry after adding missing assets, run **Publish rowtrail-bin to AUR** from `main`. For a packaging-only update, set the recipe to the latest version and digest, increase `pkgrel`, and run the workflow after merging. An identical package is skipped.
