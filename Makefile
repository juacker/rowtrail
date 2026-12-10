unexport VERSION
.PHONY: help release
help:
	@echo 'Create a stable release from main: make release VERSION=0.1.2'

release: private override export ROWTRAIL_VERSION := $(if $(filter command line,$(origin VERSION)),$(value VERSION))
release:
	@bash .github/scripts/dispatch-release.sh
