# AGENTS.md — Persistent Context for AI Agents

## Project
Thingino **scriba** — a SPI flash programmer tool for CH341A, CH347 (CH347T in
mode 1, or CH347F), EZP2019/EZP2019+ and EZP2023 programmers, plus serprog
programmers on the network (a thingino backpack). It runs as a native CLI and
as a WebUSB/WASM page; the page reaches a backpack over HTTP.

## Repository history
The pre-HAL `master` (the old flat `src/` layout) is preserved as the annotated
tag `legacy-master`. `master` is the HAL rewrite.

## Layout
- `src/core/` — shared library: lifecycle (`scriba.c`), flash dispatch
  (`flashcmd_api.c`), operations and validation; `flash_layout.c` identifies
  the partitions of an image (mtdparts + header scan) for the CLI and web.
- `src/hal/` — hardware abstraction: `spi_controller.c` backend dispatch,
  `usb/` transport HAL (libusb / WebUSB), and one directory per programmer
  (`ch341a/`, `ch347/`, `ezp2019/`, `serprog/`).
- `src/protocol/` — `nor/`, `nand/`, `eeprom/` flash protocols.
- `src/ui/cli/` — CLI frontend; `web/` — Vite/WebUSB frontend.
- `res/` — udev rules.

## Invariants worth knowing
- One backend row per programmer in `src/hal/spi_controller.c`. The USB HAL is
  the only place that talks libusb or WebUSB.
- The CH341A asserts CS inside every `send_command()` (`pluck_cs()` /
  `cs_deassert()`), so a command must not be split across calls. NOR reads
  therefore chunk at 4096 bytes in the protocol layer with a fresh READ each
  time (`SNOR_READ_CHUNK` is larger natively).
- CS ownership differs by layer. `src/protocol/nor/` never calls
  `SPI_CONTROLLER_Chip_Select_*`: each `snor_*` operation is one
  `send_command()` and the programmer frames it. NAND
  (`spi_nand_flash_protocol.c`) and SPI EEPROM (`spi_eeprom.c`) drive CS
  explicitly. The CH347 does both: a command sent outside an explicit
  selection gets its own CS (`ch347_cs_explicit`), an explicit selection is
  honoured as before.
- serprog has no CS command: `O_SPIOP` is a whole transaction. The
  `serprog/` driver holds writes made after `cs_select` and sends them with
  the next read, or alone at `cs_deselect`, as one `O_SPIOP`. It refuses a
  second read in one select, so NOR reads chunk and NAND's multi-read ID
  probe is why detection stays NOR-only over serprog. `S_PIN_STATE` on at
  init is where a backpack powers the chip or parks the camera; off at
  shutdown gives it back. A backpack's `O_PROGRAM` (0x30) is offered through
  `SPI_CONTROLLER_Can_Program()` / `SPI_CONTROLLER_Program()`, and
  `snor_write()` hands it runs of non-blank pages up to 64 KB.
- The network programmer has two transports. Natively, POSIX sockets: the
  full serprog handshake, then `S_PIN_STATE`. In the WASM build a browser has
  no sockets, so `serprog_spi.c` queues what it sends and, at the first read
  of an answer, POSTs it to the backpack's `/api/spi` through
  `web/src/serprog-http.js` (`serprog_http_exchange`, an Asyncify import,
  `fetch` with `targetAddressSpace: 'local'`); the response is the answer.
  There the backpack runs the handshake on its own port and lends the chip,
  so init is one NOP, the command map is NOP + `O_SPIOP` + `O_PROGRAM`, and
  shutdown sends `?release=1`. The web build's default port is HTTP's own.
  A backpack's reads are 64 KB per request in WASM (USB programmers keep
  4 KB). The Windows cross build passes `NO_SERPROG=yes` (defines
  `SCRIBA_NO_SERPROG`, omits the source). `--host` selects it, or the web
  page's Settings; AUTO never probes the network.
- Versioning is semantic. The top-level `VERSION` file is canonical; the
  Makefile injects `SCRIBA_VERSION` into the CLI and WASM. Every push to
  `master` bumps the patch number, syncs `web/package.json` and the lock file,
  commits the bump, and rebuilds the web UI (`.github/workflows/bump-version.yml`).
  A minor or major release is manual: set `VERSION` and `web/package.json`,
  add a `CHANGELOG.md` entry, and tag the release commit `vX.Y.Z`. Do not put
  the git date/hash in the version; those are build metadata.
- Detection probes SPI NOR, then SPI NAND (`flash_cmd_init()` in
  `src/core/flashcmd_api.c`). `FLASH_PROTO_NOR`/`FLASH_PROTO_NAND` via
  `scriba_set_flash_proto()` pin one protocol; the CLI maps that to `--nor`
  and `--nand`, which are mutually exclusive.
- A NOR ID can collide with a NAND table row: `C2 20 19` is both the
  Macronix 256Mb NOR ID and the prefix the MX35LF2G14AC entry matches on.
  `spi_nand_probe()` therefore rejects a match when both Get Feature
  registers read `0xff` (a NOR has no Get Feature).
- `snor_write()` skips pages that are all 0xFF (programming can only clear
  bits), and unprotects the chip once per call.
- WebUSB cannot cancel a posted `transferIn`. `usb_bulk_stream()` sets a
  `dead` flag on the first failure or timeout so late completions neither
  write the C buffer nor queue more transfers.
- Auto-detect order is EZP2019 → CH347 → CH341A. With more than one supported
  programmer connected the CLI shows a menu; `-P` selects one directly.
- The CH347 is SPI flash and SPI EEPROM only; I2C and Microwire EEPROMs use
  CH341A-specific code today.

## Historical fixes (still relevant)
- **No NOR on CH347**: the NOR layer never drove CS and the CH347 only asserts
  it on `cs_select()`, so the first NOR command went out with CS held high,
  read back `ff`, and detection fell through to the NAND probe. Commands sent
  outside an explicit selection now get their own CS. Symptom to remember:
  chip detection that works on a CH341A and misidentifies on a CH347.
- **CH341A read corruption**: CS was not held across the UIO → SPI stream
  transition. `pluck_cs()` embeds the assertion in the data transfer and
  `cs_deassert()` releases it afterwards; all chip-select calls in the
  protocol layer are no-ops for the CH341A.
- **Writes silently dropped**: ZB25VQ128 had SR3 bit 2 set. `snor_unprotect()`
  now clears SR3 for the ZB25 family; status polling handles SR_EPE and
  retries. `full_erase_chip()` checks WEL before BE in the WASM build.
- **WASM status polling**: short waits poll back to back to the native
  wall-clock budget; erase keeps 100 ms polling.
- **Read twice** (CLI `-R`, web checkbox) compares a second pass 64 KB at a
  time and saves nothing on a mismatch. This is the first thing to reach for
  when a clip or supply is marginal.

## Build and test
```bash
make                      # native CLI -> build/bin/scriba
make version              # print the semantic version
make web                  # WASM -> web/public/wasm/scriba.{js,wasm}
./test.sh                 # CLI regression suite, no hardware needed
SCRIBA_HW=1 SCRIBA_HW_PROG=ch341a ./test.sh   # + identify and a 4 KB read
make test-mock            # programmer host tests (ASan/UBSan), no hardware
```

`make test-mock` builds `tests/mock_ch347.c` and runs it: the real
`src/hal/ch347/ch347_spi.c` against an in-process CH347 emulated at the USB
packet level (the `usb_hal` seam is faked), with a SPI flash behind it. It is
test-only — not in `SRCS`, `WEB_SRCS`, or release builds. It guards the
transport/CS layer the CLI suite cannot reach: detection, that a NOR command
the flash layer does not frame still gets CS asserted (RDID/read return real
bytes, not `0xFF`), that a write-only command is transmitted, and that CS is
released — across CS-flag, `--no-cs-flags`, and legacy firmware. Add a case
here when you touch CS framing, the `0xC0`–`0xC4`/`0xCA` wire protocol, or the
read-frame reassembly in `ch347_spi.c`.

`make test-mock` also builds `tests/mock_webusb_ch341a.c`: the real
`src/hal/usb/webusb.c` and `src/hal/ch341a/ch341a_spi.c` with `-D__EMSCRIPTEN__`
and `web/libusb-stub`, against the libusb stub written in C with WebUSB's
semantics and a CH341A emulated at the USB-packet level. WebUSB cannot cancel
a `transferIn`, so the stub keeps a timed-out IN request posted, where it
takes the next packet. Add a case here when you touch `usb_hal_ch341_transfer`
in `webusb.c`, the CH341A packet layout in `ch341a_spi.c`, or the transfer
functions in `web/src/libusb-webusb.js`.

`make test-mock` also builds `tests/mock_operations.c`: the real
`src/core/operations.c` and `src/core/validation.c` with a fake in-memory chip
behind the `scriba_*` dispatch. It guards the range and short-file checks the
CLI and the web share: a range past the chip is refused before the backend,
a short file writes only the bytes read, a file larger than the chip is
refused, and `-W -a` without `-l` erases to the end and writes the file. Add a
case here when you touch `op_read`/`op_write`/`op_erase`/`op_*_macro` or
`validate_range`.

## Useful commands
```bash
scriba -i                                   # identify
scriba -i --nor                             # identify, SPI NOR only
scriba -i --nand                            # identify, SPI NAND only
scriba --host 192.0.2.10 -i                 # identify through a backpack
scriba --host thingino-backpack.local -R /tmp/read.bin  # network backup
scriba -R /tmp/read.bin                     # read twice, save if identical
scriba -r /tmp/sector.bin -a 0 -l 65536     # read 64 KB
scriba -a 0 -l 65536 -w /tmp/pattern.bin -v # write and verify
scriba --layout dump.bin                    # partition layout, no programmer
```

## Hardware notes
- CH347T boards must be in mode 1 (UART + SPI + I2C) to expose SPI
  (`1a86:55db`); CH347F is `1a86:55de`. Firmware 0341+ supports chip-select
  flags in data frames; `--no-cs-flags` disables them.
- Check the flash supply voltage. Winbond `...FW`/`...JW` parts are 1.8 V and
  need level shifting on a 3.3 V CH341A; sporadic bit flips in repeated reads
  usually mean a marginal clip or a voltage mismatch. `-R` is designed to
  catch exactly that.
