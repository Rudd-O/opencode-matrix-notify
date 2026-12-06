# OpenCode Matrix Notify — test harness
#
#   make test          run the test suite (mocked Matrix API, no network)
#
# Requires Node.js >= 18. The suite is safe to run while OpenCode is live:
# all files it touches live in scratch directories.

NODE   ?= node
PLUGIN := matrix-notify.js
TEST   := test/matrix-notify.test.mjs
INSTALL_DEST := $(HOME)/.config/opencode/plugins/$(PLUGIN)

.PHONY: test help install

test:
	@f="$$(mktemp).mjs"; \
	cp $(PLUGIN) "$$f"; \
	$(NODE) --check "$$f"; rc=$$?; rm -f "$$f"; \
	if [ $$rc -ne 0 ]; then echo "syntax check failed"; exit 1; fi
	@$(NODE) $(TEST)

help:
	@echo "Targets:"
	@echo "  test   Run the test suite (behavioural tests against a mocked Matrix API)"
	@echo "  help   Show this help"

$(INSTALL_DEST): $(PLUGIN)
	mkdir -p $$(dirname $(INSTALL_DEST))
	cp -af $(PLUGIN) $(INSTALL_DEST)

install: $(INSTALL_DEST)
