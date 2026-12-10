unexport VERSION
.PHONY: release
release: private export ROWTRAIL_VERSION := $(value VERSION)
release:
	@bash .github/scripts/dispatch-release.sh
