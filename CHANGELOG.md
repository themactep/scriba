# Changelog

All notable changes to Scriba are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.0] - 2026-12-08

### Added

- Host regression tests run by `make test-mock` under ASan/UBSan, with no
  hardware: `tests/mock_ch347.c` drives the real `ch347_spi.c` against a
  USB-packet-level CH347 and SPI flash, and `tests/mock_webusb_ch341a.c` runs
  the real `webusb.c` and `ch341a_spi.c` against a C libusb stub with WebUSB's
  semantics and an emulated CH341A. They cover CS framing, RDID/read data,
  write-only framing, CS release, and packet ordering.
- CI: `.github/workflows/test.yml` builds the CLI and runs `test.sh` and
  `make test-mock` on every pull request and push to `master`.

### Fixed

- Web version (WebUSB): a CH341A detected no flash and read every chip ID as
  `ffffffff`. The transport dropped the per-command chip-select packet, so CS
  stayed deasserted, and posted a read after write-only UIO commands the
  CH341A never answers; WebUSB cannot cancel it, so the stale read consumed
  the next command's reply. The CS packet is now sent with the SPI stream and
  write-only commands no longer post a read, matching the native path.

## [1.1.0] - 2026-12-04

### Added

- Web version: a thingino backpack over the network. **Settings** chooses
  between USB and a backpack's address; the page sends serprog to the
  backpack's `POST /api/spi` (thingino-backpack 0.4.0+), which lends the chip
  and gives it back. Reads are 64 KB per request; writes use `O_PROGRAM`.
  Works in browsers without WebUSB (Chrome on Android, Firefox, Safari). The
  backpack is plain HTTP, so Chrome asks once for local network access.

### Changed

- Web toolchain: Vite 8.4 (Rolldown and Lightning CSS), Bootstrap 5.3.9 and
  Bootstrap Icons 1.13.2. The frontend build now requires Node.js 20.19+,
  pinned by `web/.nvmrc` and `engines`.
- `make web-dist` runs `npm ci` on every build, so a lockfile change always
  takes effect, and an unsupported Node fails at install time.

### Fixed

- The web build's Asyncify import list is checked by content on every build;
  a stale list can no longer silently leave a new import non-asyncified.
- Backpack answers are read with a bound: an oversized response is refused
  instead of being buffered.
- Switching the programmer while connected marks the UI busy while the
  backpack releases the chip.

### Security

- Updated web development dependencies with open advisories (vite, postcss,
  source-map-js) reported by npm audit and Dependabot.

### Known limitations

- The backpack transport is HTTP only and SPI NOR only (as with `--host`).
  The camera must be off or parkable, and the backpack's own SPI clock is
  used.

## [1.0.0] - 2026-12-03

First release of the HAL-based Scriba. Semantic versioning starts here.

### Added

- HAL-based source layout: `src/core/`, `src/hal/<programmer>/`,
  `src/protocol/{nor,nand,eeprom}/`, `src/ui/cli/`, and `web/`.
- Programmers: CH341A, CH347T in mode 1, CH347F, EZP2019, EZP2019+, EZP2023.
- serprog over TCP (`--host`, port 8888): host names, `.local` names, IPv4
  and IPv6. The thingino backpack's `S_PIN_STATE` chip handover and its
  `O_PROGRAM` page-programming command are supported.
- SPI NOR, SPI NAND, and SPI EEPROM programming; I2C and Microwire EEPROM on
  the CH341A.
- CLI and WebUSB/WASM frontends, partition-layout reporting, `--nor`/`--nand`
  protocol pinning, read-twice verification (`-R`), and erase-write-verify
  (`-W`).
- `make version`, the top-level `VERSION` file, and `SCRIBA_VERSION` exposed
  through `scriba -V` and the WASM API.

### Changed

- The pre-HAL `master` is archived as the annotated tag `legacy-master` and
  the branch `master-archive`; `master` is the HAL rewrite.
- `--spi-speed` applies to the CH347 and serprog. `--host` alone selects
  serprog; AUTO never probes the network.

### Fixed

- `-W` erases the requested range before writing the file. A file smaller than
  the chip no longer leaves `snor_erase()` in an underflowing loop.
- serprog survives a dropped connection (`MSG_NOSIGNAL`), applies a connect
  timeout, and no longer reports a clock it did not set.

### Known limitations

- SPI NAND over serprog is not supported yet: the NAND ID probe reads three
  times in one chip select, which serprog cannot continue. Detection is
  NOR-only over serprog and `--nand` is refused.
- serprog is not in the Windows build: it uses POSIX sockets. The released
  Windows binary is USB-only.
