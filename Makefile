unexport VERSION
.PHONY: help release
help:
	@echo 'Release the version on main: make release VERSION=0.1.1'

release: private override export ROWTRAIL_VERSION := $(if $(filter command line,$(origin VERSION)),$(value VERSION))
release:
	@bash .github/scripts/dispatch-release.sh
