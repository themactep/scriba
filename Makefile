ifeq ($(CONFIG_STATIC), yes)
TARGET     = scriba-static
else
TARGET     = scriba
endif

PKG        = $(TARGET)
GIT_COMMIT_DATE = $(shell git log -1 --format="%cd" --date=format:%Y%m%d)
GIT_COMMIT_HASH = $(shell git rev-parse --short HEAD)
# Semantic version, from the top-level VERSION file. Release builds must bump
# it and add a CHANGELOG entry.
VERSION   ?= $(shell cat VERSION 2>/dev/null || echo 0.0.0)

DL_DIR    ?= $(CURDIR)/dl
BUILD_DIR  = $(CURDIR)/build
TARGET_DIR = $(BUILD_DIR)/bin
TARGET_BIN = $(TARGET_DIR)/$(TARGET)
LOCAL_SRC_DIR = $(BUILD_DIR)/src
LOCAL_INSTALL_PREFIX = $(BUILD_DIR)/usr
SRC_DIR    = src

CC        ?= gcc
STRIP     ?= strip
INSTALL   ?= install
PREFIX    ?= /usr
BINDIR    ?= $(PREFIX)/bin
CFLAGS     = -std=gnu99 -Wall -O2 -D_FILE_OFFSET_BITS=64 -DGIT_COMMIT_DATE=\"$(GIT_COMMIT_DATE)\" -DGIT_COMMIT_HASH=\"$(GIT_COMMIT_HASH)\" -DSCRIBA_VERSION=\"$(VERSION)\"
CFLAGS    += -I$(SRC_DIR) -I$(SRC_DIR)/core -I$(SRC_DIR)/hal -I$(SRC_DIR)/hal/ch341a
CFLAGS    += -I$(SRC_DIR)/hal/ch347 -I$(SRC_DIR)/hal/ezp2019 -I$(SRC_DIR)/hal/usb
CFLAGS    += -I$(SRC_DIR)/hal/serprog
CFLAGS    += -I$(SRC_DIR)/protocol/nor -I$(SRC_DIR)/protocol/nand -I$(SRC_DIR)/protocol/eeprom
CFLAGS    += -I$(SRC_DIR)/ui/cli
LDFLAGS   ?= -pthread
LIBS      ?= -lusb-1.0

EEPROM_SUPPORT = yes

SRCS  = src/core/flash_layout.c \
	src/core/flashcmd_api.c \
	src/core/operations.c \
	src/core/validation.c \
	src/hal/spi_controller.c \
	src/protocol/nand/spi_nand_flash.c \
	src/protocol/nand/spi_nand_flash_protocol.c \
	src/protocol/nand/spi_nand_flash_tables.c \
	src/protocol/nor/spi_nor_flash.c \
	src/protocol/nor/spi_nor_flash_tables.c \
	src/hal/ch341a/ch341a_spi.c \
	src/hal/ch347/ch347_spi.c \
	src/hal/ezp2019/ezp2019_spi.c \
	src/hal/usb/libusb.c \
	src/core/scriba.c \
	src/timer.c \
	src/ui/cli/main.c

# serprog uses POSIX sockets; leave it out of Windows cross builds.
NO_SERPROG ?= no
ifeq ($(NO_SERPROG), yes)
CFLAGS += -DSCRIBA_NO_SERPROG
else
SRCS += src/hal/serprog/serprog_spi.c
endif

LIBUSB_VERSION := 1.0.30
LIBUSB_BUNDLE := libusb-$(LIBUSB_VERSION).tar.bz2
LIBUSB_TARBALL_URL := https://github.com/libusb/libusb/releases/download/v$(LIBUSB_VERSION)/$(LIBUSB_BUNDLE)
LIBUSB_TARBALL := $(DL_DIR)/$(LIBUSB_BUNDLE)
LIBUSB_SHA256 := fea36f34f9156400209595e300840767ab1a385ede1dc7ee893015aea9c6dbaf
LIBUSB_SRC_DIR := $(LOCAL_SRC_DIR)/libusb-$(LIBUSB_VERSION)
LIBUSB_STATIC_ARCHIVE = $(LOCAL_INSTALL_PREFIX)/lib/libusb-1.0.a
# Set to e.g. x86_64-w64-mingw32 to cross-compile libusb for Windows.
LIBUSB_CONFIGURE_HOST ?=

# Build and link the bundled libusb instead of the system one. CONFIG_STATIC
# additionally links the final executable statically, which works on Linux and
# MinGW but not on macOS; macOS links libc dynamically and libusb statically.
STATIC_LIBUSB ?= no
ifeq ($(CONFIG_STATIC), yes)
override STATIC_LIBUSB = yes
endif

ifeq ($(STATIC_LIBUSB), yes)
CFLAGS  += -I$(LOCAL_INSTALL_PREFIX)/include
LDFLAGS += -L$(LOCAL_INSTALL_PREFIX)/lib
LIBS    += -pthread
else
LIBS    += -ludev
endif

ifeq ($(CONFIG_STATIC), yes)
CFLAGS  += -DCONFIG_STATIC
LDFLAGS += -static
endif

ifeq ($(shell uname -s),Darwin)
ifeq ($(STATIC_LIBUSB), yes)
LIBS += -lobjc -framework IOKit -framework CoreFoundation -framework Security
endif
endif

ifeq ($(EEPROM_SUPPORT), yes)
CFLAGS += -DEEPROM_SUPPORT
SRCS += src/hal/ch341a/ch341a_i2c.c \
	src/protocol/eeprom/i2c_eeprom.c \
	src/protocol/eeprom/spi_eeprom.c \
	src/hal/ch341a/bitbang_microwire.c \
	src/protocol/eeprom/mw_eeprom.c \
	src/hal/ch341a/ch341a_gpio.c
endif

TEST_IMG ?= test_image.bin
IMG_SIZE ?= 1M

# Stamp so the binary is stripped only when it changes.
STRIP_STAMP = $(BUILD_DIR)/.stripped

.PHONY: all clean strip install web web-dist web-serve check-emsdk help test-img test-mock version

all: $(TARGET) $(TARGET_BIN) $(STRIP_STAMP)
	@echo "Build complete. Run 'make install' to install."

version:
	@echo $(VERSION)

help:
	@echo "Usage: make [target]"
	@echo
	@echo "CLI targets:"
	@echo "  all             Build scriba CLI (default)"
	@echo "  static          Build with static libusb"
	@echo "  clean           Remove build artifacts"
	@echo "  install         Install scriba binary + udev rules"
	@echo "  install-rules   Install udev rules only"
	@echo
	@echo "Web / WASM targets:"
	@echo "  web             Build WASM module (web/public/wasm/)"
	@echo "  web-dist        Build WASM + Vite frontend (web/dist/)"
	@echo "  web-serve       Build + serve dist on http://localhost:8080"

	@echo
	@echo "Release:"
	@echo "  version           Print the semantic version"
	@echo
	@echo "Test targets:"
	@echo "  test-img          Generate random test image (override TEST_IMG, IMG_SIZE)"
	@echo "  test-mock         Build + run the programmer host tests (ASan/UBSan, no hardware)"
	@echo
	@echo "Build variants:"
	@echo "  STATIC_LIBUSB=yes  Link the bundled libusb, no system libusb"
	@echo "  CONFIG_STATIC=yes  Fully static executable (Linux/MinGW)"
	@echo "  NO_SERPROG=yes     Omit serprog (POSIX sockets only)"

scriba:
	@echo "Building $(TARGET) with dynamic libusb..."

scriba-static: $(LIBUSB_STATIC_ARCHIVE)
	@echo "Building $(TARGET) with static libusb..."

static:
	CONFIG_STATIC=yes $(MAKE)

HEADERS := $(shell find $(SRC_DIR) -name '*.h')

$(TARGET_BIN): $(SRCS) $(HEADERS) VERSION
	@echo "Building $(TARGET)..."
	mkdir -p $(BUILD_DIR)
	mkdir -p $(TARGET_DIR)
	$(CC) $(CFLAGS) $(SRCS) $(LDFLAGS) $(LIBS) -o $@

ifeq ($(STATIC_LIBUSB), yes)
$(TARGET_BIN): $(LIBUSB_STATIC_ARCHIVE)
endif

$(LIBUSB_STATIC_ARCHIVE): $(LIBUSB_SRC_DIR)/configure
	@echo "Building static libusb..."
	@cd $(LIBUSB_SRC_DIR); \
	./configure $(if $(LIBUSB_CONFIGURE_HOST),--host=$(LIBUSB_CONFIGURE_HOST),) --prefix="$(LOCAL_INSTALL_PREFIX)" --enable-static --disable-shared --disable-udev || exit 1; \
	$(MAKE); \
	$(MAKE) install

$(LIBUSB_SRC_DIR)/configure: $(LIBUSB_TARBALL)
	[ -d $(LOCAL_SRC_DIR) ] || mkdir -p $(LOCAL_SRC_DIR)
	[ -f $@ ] || tar xjf $(LIBUSB_TARBALL) -C $(LOCAL_SRC_DIR)

$(LIBUSB_TARBALL):
	@echo "Checking for libusb tarball..."
	[ -d $(DL_DIR) ] || mkdir -p $(DL_DIR)
	[ -f $(LIBUSB_TARBALL) ] || curl -fsSL -o $(LIBUSB_TARBALL) "$(LIBUSB_TARBALL_URL)" || { rm -f $(LIBUSB_TARBALL); echo "Failed to download libusb tarball"; exit 1; }
	@if command -v sha256sum >/dev/null 2>&1; then \
		hash=$$(sha256sum $(LIBUSB_TARBALL) | cut -d' ' -f1); \
	elif command -v shasum >/dev/null 2>&1; then \
		hash=$$(shasum -a 256 $(LIBUSB_TARBALL) | cut -d' ' -f1); \
	else \
		echo "No SHA-256 tool (sha256sum or shasum) found"; exit 1; \
	fi; \
	if [ "$$hash" != "$(LIBUSB_SHA256)" ]; then \
		echo "libusb tarball checksum mismatch: $$hash"; \
		rm -f $(LIBUSB_TARBALL); \
		exit 1; \
	fi

#
# Web / WASM build
#
WEB_DIR        = web
EMSDK_DIR      = $(WEB_DIR)/emsdk
# Pin the SDK so a local build matches .github/workflows/deploy-web.yml.
EMSDK_VERSION ?= 6.0.6
EMCC           = $(EMSDK_DIR)/upstream/emscripten/emcc
WEB_BUILD_DIR  = $(WEB_DIR)/build
WEB_OUT_DIR    = $(WEB_DIR)/public/wasm
WEB_JS_LIB     = $(WEB_DIR)/src/libusb-webusb.js
WEB_JS_LIB_SERPROG = $(WEB_DIR)/src/serprog-http.js
WEB_ASYNCIFY_JSON = $(WEB_BUILD_DIR)/asyncify_imports.json
WEB_ASYNCIFY_LIST = ["emscripten_sleep","libusb_get_device_list","libusb_open","libusb_open_device_with_vid_pid","libusb_set_configuration","libusb_claim_interface","libusb_release_interface","libusb_control_transfer","libusb_bulk_transfer","libusb_interrupt_transfer","libusb_reset_device","usb_clear_halt","usb_bulk_stream","serprog_http_exchange"]

WEB_CFLAGS  = -std=gnu99 -Wall -Wextra -Wno-unused-parameter -Wno-unused-variable -O2
WEB_CFLAGS += -DGIT_COMMIT_DATE=\"web\" -DGIT_COMMIT_HASH=\"wasm\" -DSCRIBA_VERSION=\"$(VERSION)\"
WEB_CFLAGS += -I$(WEB_DIR)/libusb-stub -I$(SRC_DIR) -I$(SRC_DIR)/core -I$(SRC_DIR)/hal
WEB_CFLAGS += -I$(SRC_DIR)/hal/ch341a -I$(SRC_DIR)/hal/ch347 -I$(SRC_DIR)/hal/ezp2019 -I$(SRC_DIR)/hal/usb -I$(SRC_DIR)/hal/serprog
WEB_CFLAGS += -I$(SRC_DIR)/protocol/nor -I$(SRC_DIR)/protocol/nand -I$(SRC_DIR)/protocol/eeprom

WEB_SRCS = $(SRC_DIR)/core/flash_layout.c \
           $(SRC_DIR)/core/flashcmd_api.c \
           $(SRC_DIR)/core/operations.c \
           $(SRC_DIR)/core/validation.c \
           $(SRC_DIR)/hal/spi_controller.c \
           $(SRC_DIR)/protocol/nand/spi_nand_flash.c \
           $(SRC_DIR)/protocol/nand/spi_nand_flash_protocol.c \
           $(SRC_DIR)/protocol/nand/spi_nand_flash_tables.c \
           $(SRC_DIR)/protocol/nor/spi_nor_flash.c \
           $(SRC_DIR)/protocol/nor/spi_nor_flash_tables.c \
           $(SRC_DIR)/hal/ch341a/ch341a_spi.c \
           $(SRC_DIR)/hal/ch347/ch347_spi.c \
           $(SRC_DIR)/hal/ezp2019/ezp2019_spi.c \
           $(SRC_DIR)/hal/serprog/serprog_spi.c \
           $(SRC_DIR)/core/scriba.c \
           $(SRC_DIR)/hal/usb/webusb.c \
           $(SRC_DIR)/timer.c

WEB_EXPORTED_FUNCTIONS = _scriba_init,_scriba_init_programmer,_scriba_set_host,_scriba_detect_chip,_scriba_get_flash_size,_scriba_get_chip_name,_scriba_get_programmer_type,_scriba_get_block_size,_scriba_read_flash,_scriba_write_flash,_scriba_erase_flash,_scriba_reinit,_scriba_set_spi_speed_khz,_scriba_set_options,_scriba_layout_json,_scriba_shutdown,_scriba_get_version,_malloc,_free

WEB_EXPORTED_RUNTIME = ccall,cwrap,UTF8ToString,stringToUTF8,HEAPU8,HEAPU32,FS

WEB_LDFLAGS  = -s ASYNCIFY=1
WEB_LDFLAGS += -s ASYNCIFY_IMPORTS=@$(WEB_ASYNCIFY_JSON)
WEB_LDFLAGS += -s EXPORTED_FUNCTIONS=[$(WEB_EXPORTED_FUNCTIONS)]
WEB_LDFLAGS += -s EXPORTED_RUNTIME_METHODS=[$(WEB_EXPORTED_RUNTIME)]
WEB_LDFLAGS += -s ALLOW_MEMORY_GROWTH=1
WEB_LDFLAGS += -s MODULARIZE=1
WEB_LDFLAGS += -s EXPORT_NAME=createScribaModule
WEB_LDFLAGS += -s ASYNCIFY_STACK_SIZE=131072
WEB_LDFLAGS += -s ASSERTIONS=1
WEB_LDFLAGS += -s INITIAL_MEMORY=67108864
WEB_LDFLAGS += -s STACK_SIZE=8388608
WEB_LDFLAGS += --js-library $(WEB_JS_LIB)
WEB_LDFLAGS += --js-library $(WEB_JS_LIB_SERPROG)

WEB_OUT_JS  = $(WEB_OUT_DIR)/scriba.js
WEB_OUT_WASM = $(WEB_OUT_DIR)/scriba.wasm

# Fetch the Emscripten SDK on first web build.
$(EMSDK_DIR):
	@echo "Downloading Emscripten SDK to $(EMSDK_DIR)..."
	git clone --depth 1 https://github.com/emscripten-core/emsdk.git $(EMSDK_DIR)

$(EMCC): | $(EMSDK_DIR)
	@echo "Emscripten SDK not yet installed. Running installer..."
	cd $(EMSDK_DIR) && ./emsdk install $(EMSDK_VERSION)
	cd $(EMSDK_DIR) && ./emsdk activate $(EMSDK_VERSION)
	@echo "Emscripten SDK installed: $(EMCC)"

check-emsdk: $(EMCC)
	@:

# Checked on every build and rewritten only when the list changes: an import
# missing from an old list builds without error, but cannot suspend, and a
# timestamp check misses a stale file that is newer than this Makefile.
$(WEB_ASYNCIFY_JSON): FORCE
	@mkdir -p $(WEB_BUILD_DIR)
	@if [ "$$(cat $@ 2>/dev/null)" != '$(WEB_ASYNCIFY_LIST)' ]; then \
		printf '%s' '$(WEB_ASYNCIFY_LIST)' > $@; fi

.PHONY: FORCE
FORCE:

$(WEB_OUT_JS) $(WEB_OUT_WASM): $(WEB_SRCS) $(WEB_JS_LIB) $(WEB_JS_LIB_SERPROG) $(WEB_ASYNCIFY_JSON) | check-emsdk
	@echo "Building scriba WASM module..."
	@mkdir -p $(WEB_OUT_DIR)
	$(EMCC) $(WEB_CFLAGS) $(WEB_SRCS) $(WEB_LDFLAGS) -o $(WEB_OUT_JS)
	@echo "WASM build complete: $(WEB_OUT_JS)"

.PHONY: web
web: $(WEB_OUT_JS) $(WEB_OUT_WASM)

.PHONY: web-dist
web-dist: web
	@echo "Installing npm dependencies..."
	@cd $(WEB_DIR) && npm ci --silent
	@echo "Building Vite frontend..."
	@cd $(WEB_DIR) && npm run build
	@echo "Web frontend built: $(WEB_DIR)/dist/"

.PHONY: web-serve
web-serve: web-dist
	@if python3 -c "import socket; s=socket.socket(); s.settimeout(1); s.connect(('localhost',8080)); s.close(); exit(0)" 2>/dev/null; then \
		echo "ERROR: Port 8080 is already in use. Stop the existing server first."; \
		exit 1; \
	fi
	@echo "Open http://localhost:8080 in Chrome/Edge"
	cd $(WEB_DIR)/dist && python3 -m http.server 8080

clean:
	rm -rf $(BUILD_DIR) $(WEB_BUILD_DIR) $(WEB_OUT_DIR) $(WEB_DIR)/dist

$(STRIP_STAMP): $(TARGET_BIN)
	$(STRIP) $(TARGET_BIN)
	@touch $@

strip: $(TARGET_BIN)
	$(STRIP) $(TARGET_BIN)

install: $(STRIP_STAMP) install-rules
	$(INSTALL) -m 0755 -D $(TARGET_BIN) $(DESTDIR)$(BINDIR)/scriba
	@echo "Install complete."

test-img:
	dd if=/dev/urandom of=$(TEST_IMG) bs=$(IMG_SIZE) count=1
	@echo "Created $(TEST_IMG) ($(IMG_SIZE))"

# Host regression tests for the programmer backends. Test-only: not in SRCS,
# WEB_SRCS or a release build, and they need no programmer or flash chip.
#  - tests/mock_ch347.c: the real src/hal/ch347/ch347_spi.c against an
#    in-process CH347 emulated at the USB-packet level, its usb_hal seam faked.
#  - tests/mock_webusb_ch341a.c: the real src/hal/usb/webusb.c and
#    src/hal/ch341a/ch341a_spi.c, built as the web version builds them, against
#    the libusb stub written in C with WebUSB's semantics and an emulated CH341A.
TEST_MOCK_BIN   = $(BUILD_DIR)/test-mock
TEST_MOCK_SRCS  = tests/mock_ch347.c $(SRC_DIR)/hal/ch347/ch347_spi.c
TEST_MOCK_CFLAGS = -std=gnu11 -Wall -Wextra -g -O1 -fsanitize=address,undefined \
	-I$(SRC_DIR) -I$(SRC_DIR)/hal -I$(SRC_DIR)/hal/ch347 -I$(SRC_DIR)/hal/usb

TEST_MOCK_WEBUSB_BIN    = $(BUILD_DIR)/test-mock-webusb-ch341a
TEST_MOCK_WEBUSB_SRCS   = tests/mock_webusb_ch341a.c $(SRC_DIR)/hal/usb/webusb.c \
	$(SRC_DIR)/hal/ch341a/ch341a_spi.c
TEST_MOCK_WEBUSB_CFLAGS = -std=gnu11 -Wall -Wextra -g -O1 -fsanitize=address,undefined \
	-D__EMSCRIPTEN__ -I$(WEB_DIR)/libusb-stub -I$(SRC_DIR) -I$(SRC_DIR)/hal \
	-I$(SRC_DIR)/hal/ch341a -I$(SRC_DIR)/hal/usb

TEST_MOCK_CORE_BIN    = $(BUILD_DIR)/test-mock-core
TEST_MOCK_CORE_SRCS   = tests/mock_operations.c $(SRC_DIR)/core/operations.c \
	$(SRC_DIR)/core/validation.c
TEST_MOCK_CORE_CFLAGS = -std=gnu11 -Wall -Wextra -g -O1 -fsanitize=address,undefined \
	-I$(SRC_DIR) -I$(SRC_DIR)/core

test-mock:
	@mkdir -p $(BUILD_DIR)
	$(CC) $(TEST_MOCK_CFLAGS) $(TEST_MOCK_SRCS) -o $(TEST_MOCK_BIN)
	ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 $(TEST_MOCK_BIN)
	$(CC) $(TEST_MOCK_WEBUSB_CFLAGS) $(TEST_MOCK_WEBUSB_SRCS) -o $(TEST_MOCK_WEBUSB_BIN)
	ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 $(TEST_MOCK_WEBUSB_BIN)
	$(CC) $(TEST_MOCK_CORE_CFLAGS) $(TEST_MOCK_CORE_SRCS) -o $(TEST_MOCK_CORE_BIN)
	ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 $(TEST_MOCK_CORE_BIN)

install-rules:
	$(INSTALL) -m 0644 -D res/40-persistent-ch341a.rules $(DESTDIR)/etc/udev/rules.d/40-persistent-ch341a.rules
	$(INSTALL) -m 0644 -D res/40-persistent-ch347.rules $(DESTDIR)/etc/udev/rules.d/40-persistent-ch347.rules
	$(INSTALL) -m 0644 -D res/40-persistent-ezp2019.rules $(DESTDIR)/etc/udev/rules.d/40-persistent-ezp2019.rules
	@if [ -z "$(DESTDIR)" ]; then \
		echo "Reloading udev rules..."; \
		udevadm control --reload-rules 2>/dev/null || true; \
		udevadm trigger 2>/dev/null || true; \
		echo "Done. Unplug and replug your programmer if already connected."; \
	fi
