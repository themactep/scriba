/**
 * @file mock_ch347.c
 * @brief Host-side regression test for the CH347 SPI backend.
 *
 * Copyright (C) 2025-2026 andylee77 <andylee77@users.noreply.github.com>
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Exercises the real src/hal/ch347/ch347_spi.c against an in-process CH347
 * emulated at the USB-packet level (512-byte high-speed bulk framing) with a
 * SPI flash behind it. The driver's usb_hal seam is replaced with a fake that
 * routes bulk transfers into the emulator, so no programmer or flash chip is
 * needed. Build and run it with `make test-mock` (ASan + UBSan).
 *
 * The flash layer (SPI NOR) issues one command per ch347_spi_send_command()
 * and does not drive CS itself; it relies on the programmer to frame each
 * command. The emulator flags any SPI data clocked while CS is high, so a
 * command the driver fails to frame shows up as an all-0xFF read -- the
 * regression this test guards against (ch347: assert CS for commands the
 * caller does not frame, d069ad1).
 *
 * Checks, for CS-flag firmware, forced --no-cs-flags, and legacy firmware:
 *   - device detection (init)
 *   - RDID returns the chip id, not 0xFF (CS was asserted for the read)
 *   - a data read returns clocked bytes, not all-0xFF
 *   - a write-only command (WREN) is actually framed and transmitted
 *   - CS is released after every transaction
 *   - no frame is clocked with CS high, no sanitizer or protocol faults
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ch347_spi.h"
#include "spi_controller.h"
#include "usb_hal.h"

/* Globals the driver references but that live in frontends we do not link. */
int debug_enabled = 0;
int trace_enabled = 0;

/* The driver reads the SPI clock and options from the controller. */
unsigned int SPI_CONTROLLER_Get_Speed_Khz(void) {
  return 30000;
}
static unsigned int g_opts = 0;
unsigned int SPI_CONTROLLER_Get_Options(void) {
  return g_opts;
}

/* ================================================================= */
/* CH347 + SPI-flash emulator (USB packet level)                     */
/* ================================================================= */
#define PKT 512
#define QMAX (1 << 16)

static struct {
  uint16_t len;
  uint8_t d[PKT];
} q[QMAX];
static int qh, qt;              /* packet queue head/tail */
static int frame_payload = 507; /* data bytes per device read frame */
static int cs_low;              /* chip-select state inside the emulator */
static int cfg_div = -1;
static uint8_t miso_next; /* data read stream: a 0,1,2,... ramp */
static uint8_t mosi_log[1 << 20];
static unsigned mosi_len;
static int stall_seen, overflow_seen, protocol_err;
static struct {
  int out, in, c1, c2, c3, c4, c2_cs_high;
} cnt;
static int fail_next_status;

static unsigned fw_version = 0x0544; /* reported by the 0xCA info read */
static const uint8_t chip_id[3] = {0xEF, 0x40, 0x18}; /* a W25Q128-like id */
#define FW_HAS_CS_FLAGS (fw_version >= 0x0341)
static int pack_from = -1;

static int tx_op = -1; /* first MOSI byte of the current CS-low run */
static unsigned tx_pos;

static void engine_reset(void) {
  qh = qt = 0;
  cs_low = 0;
  cfg_div = -1;
  miso_next = 0;
  mosi_len = 0;
  stall_seen = overflow_seen = protocol_err = 0;
  memset(&cnt, 0, sizeof cnt);
  fail_next_status = 0;
  pack_from = -1;
  tx_op = -1;
  tx_pos = 0;
}

static uint8_t miso_at(void) {
  unsigned p = tx_pos++;
  if (tx_op == 0x9F) /* RDID: FF, then the three id bytes */
    return p == 0 ? 0xFF : p <= 3 ? chip_id[p - 1] : 0x00;
  return miso_next++; /* data reads: a deterministic ramp */
}

static void mosi_byte(uint8_t v) {
  if (tx_pos == 0)
    tx_op = v;
}

static void queue_bytes(const uint8_t *b, int n) {
  while (n > 0) {
    int c = n > PKT ? PKT : n;
    q[qt].len = c;
    memcpy(q[qt].d, b, c);
    qt = (qt + 1) % QMAX;
    b += c;
    n -= c;
  }
}

static void queue_status(uint8_t cmd) {
  uint8_t s[4] = {cmd, 1, 0, 0};
  queue_bytes(s, 4);
}

static void device_cmd(const uint8_t *b, unsigned len);

/* One OUT transfer: one or more CH347 commands back to back. */
static void device_out(const uint8_t *b, int n) {
  if (n > 510) {
    fprintf(stderr, "mock: OUT transfer of %d bytes exceeds 510\n", n);
    protocol_err++;
  }
  pack_from = qt;
  int off = 0;
  while (off < n) {
    if (n - off < 3) {
      protocol_err++;
      break;
    }
    /* New firmware reads the C2 length's top nibble as CS flags. */
    unsigned hi =
        (b[off] == 0xC2 && FW_HAS_CS_FLAGS) ? (b[off + 2] & 0x0F) : b[off + 2];
    unsigned len = b[off + 1] | (hi << 8);
    if (off + 3 + (int)len > n) {
      fprintf(stderr, "mock: command overruns transfer\n");
      protocol_err++;
      break;
    }
    device_cmd(b + off, len);
    off += 3 + len;
  }
  pack_from = -1;
}

static void device_cmd(const uint8_t *b, unsigned len) {
  switch (b[0]) {
  case 0xC0: /* StreamHwCfg */
    if (len != 26)
      protocol_err++;
    cfg_div = (b[15] >> 3) & 7;
    queue_status(0xC0);
    break;
  case 0xC1: /* CS control */
    cnt.c1++;
    if (len != 10)
      protocol_err++;
    if (b[3] & 0x80) {
      int low = !(b[3] & 0x40);
      if (low && !cs_low) {
        tx_op = -1;
        tx_pos = 0;
      }
      cs_low = low;
    }
    break;
  case 0xC4: /* SPI OUT (write only) */
    cnt.c4++;
    if (!cs_low) {
      fprintf(stderr, "mock: write with CS high\n");
      protocol_err++;
    }
    memcpy(mosi_log + mosi_len, b + 3, len);
    mosi_len += len;
    for (unsigned i = 0; i < len; i++) {
      mosi_byte(b[3 + i]);
      tx_pos++;
    }
    if (fail_next_status) {
      uint8_t s[4] = {0xC4, 1, 0, 0x01};
      fail_next_status = 0;
      queue_bytes(s, 4);
    } else
      queue_status(0xC4);
    break;
  case 0xCA: { /* chip info: version in bytes 3..4 */
    uint8_t r[7] = {0xCA, 4, 0, fw_version & 0xFF, fw_version >> 8, 0, 0};
    queue_bytes(r, sizeof r);
    break;
  }
  case 0xC2: { /* SPI OUT+IN (full duplex) */
    cnt.c2++;
    uint8_t flags = FW_HAS_CS_FLAGS ? (b[2] & 0xC0) : 0;
    if (flags & 0x80) { /* assert CS0 before the frame */
      if (!cs_low) {
        tx_op = -1;
        tx_pos = 0;
      }
      cs_low = 1;
    }
    if (!cs_low)
      cnt.c2_cs_high++; /* a frame clocked with CS high: the bug */
    else {
      memcpy(mosi_log + mosi_len, b + 3, len);
      mosi_len += len;
    }
    static uint8_t fr[3 + 4096];
    unsigned left = len, i = 0;
    while (left) {
      unsigned c =
          left > (unsigned)frame_payload ? (unsigned)frame_payload : left;
      fr[0] = 0xC2;
      fr[1] = c & 0xFF;
      fr[2] = (c >> 8);
      for (unsigned k = 0; k < c; k++, i++) {
        if (cs_low)
          mosi_byte(b[3 + i]);
        fr[3 + k] = cs_low ? miso_at() : 0xFF;
      }
      queue_bytes(fr, c + 3);
      left -= c;
    }
    if (flags & 0x40) /* release CS0 after the frame */
      cs_low = 0;
    break;
  }
  case 0xC3: { /* SPI IN (read only) */
    cnt.c3++;
    if (len != 4)
      protocol_err++;
    if (!cs_low) {
      fprintf(stderr, "mock: read with CS high\n");
      protocol_err++;
    }
    uint32_t rc = b[3] | (b[4] << 8) | (b[5] << 16) | ((uint32_t)b[6] << 24);
    static uint8_t fr[3 + 65536];
    while (rc) {
      unsigned c = rc > (unsigned)frame_payload ? (unsigned)frame_payload : rc;
      fr[0] = 0xC3;
      fr[1] = c & 0xFF;
      fr[2] = c >> 8;
      for (unsigned i = 0; i < c; i++)
        fr[3 + i] = miso_at();
      queue_bytes(fr, c + 3);
      rc -= c;
    }
    break;
  }
  default:
    fprintf(stderr, "mock: unknown cmd 0x%02X\n", b[0]);
    protocol_err++;
  }
}

/* Bulk IN: CH347 framing -- a transfer ends on a short packet or when the
 * request is filled; a full-packet-multiple with nothing left is a timeout. */
static int pump_in(uint8_t *data, int length, int *transferred) {
  int got = 0;
  if (transferred)
    *transferred = 0;
  for (;;) {
    if (qh == qt) {
      if (transferred)
        *transferred = got;
      if (got == 0 || got % PKT == 0) {
        if (got)
          stall_seen++;
        return -7; /* TIMEOUT */
      }
      return 0;
    }
    int pl = q[qh].len;
    if (pl > length - got) {
      overflow_seen++;
      if (transferred)
        *transferred = got;
      return -8; /* OVERFLOW */
    }
    memcpy(data + got, q[qh].d, pl);
    got += pl;
    qh = (qh + 1) % QMAX;
    if (pl < PKT || got == length) {
      if (transferred)
        *transferred = got;
      return 0;
    }
  }
}

/* ================= fake usb_hal: routes to the emulator ================= */
struct usb_hal {
  int opened;
};
static struct usb_hal g_hal;

struct usb_hal *usb_hal_create(void) {
  return &g_hal;
}
void usb_hal_free(struct usb_hal *h) {
  (void)h;
}
int usb_hal_init(struct usb_hal *h) {
  (void)h;
  return 0;
}
void usb_hal_exit(struct usb_hal *h) {
  (void)h;
}
void usb_hal_set_debug(struct usb_hal *h, int l) {
  (void)h;
  (void)l;
}
int usb_hal_open_vid_pid(struct usb_hal *h, uint16_t vid, uint16_t pid) {
  (void)h;
  return (vid == 0x1A86 && (pid == 0x55DB || pid == 0x55DE)) ? 0 : -1;
}
void usb_hal_close(struct usb_hal *h) {
  (void)h;
}
int usb_hal_claim_interface(struct usb_hal *h, int i) {
  (void)h;
  (void)i;
  return 0;
}
int usb_hal_release_interface(struct usb_hal *h, int i) {
  (void)h;
  (void)i;
  return 0;
}
int usb_hal_detach_kernel_driver(struct usb_hal *h, int i) {
  (void)h;
  (void)i;
  return 0;
}
int usb_hal_get_bcd_device(struct usb_hal *h, uint16_t *bcd) {
  (void)h;
  if (bcd)
    *bcd = 0x0441;
  return 0;
}
int usb_hal_reset_device(struct usb_hal *h) {
  (void)h;
  return 0;
}
int usb_hal_clear_halt(struct usb_hal *h, int ep) {
  (void)h;
  (void)ep;
  return 0;
}
int usb_hal_set_auto_detach_kernel_driver(struct usb_hal *h, int e) {
  (void)h;
  (void)e;
  return 0;
}
const char *usb_hal_error_name(int e) {
  static char b[16];
  snprintf(b, sizeof b, "ERR%d", e);
  return b;
}
void usb_hal_suppress_errors(struct usb_hal *h, int s) {
  (void)h;
  (void)s;
}
void *usb_hal_get_handle(struct usb_hal *h) {
  return h;
}
const char *usb_hal_version(struct usb_hal *h) {
  (void)h;
  return "mock";
}
const char *usb_hal_backend_version(void) {
  return "mock";
}
int usb_hal_ch341_transfer(struct usb_hal *h, unsigned int w, unsigned int r,
                           const uint8_t *wa, uint8_t *ra) {
  (void)h;
  (void)w;
  (void)r;
  (void)wa;
  (void)ra;
  return -1;
}

int usb_hal_bulk_transfer(struct usb_hal *h, int ep, uint8_t *data, int len,
                          int *transferred, unsigned int timeout) {
  (void)h;
  (void)timeout;
  if (transferred)
    *transferred = 0;
  if (!(ep & 0x80)) { /* OUT */
    if (ep != 0x06)
      return -1;
    cnt.out++;
    device_out(data, len);
    if (transferred)
      *transferred = len;
    return 0;
  }
  if (ep != 0x86)
    return -1; /* IN */
  cnt.in++;
  return pump_in(data, len, transferred);
}

/* ============================== checks ============================== */
static int failures;
#define CHECK(c, ...)                                                          \
  do {                                                                         \
    if (c) {                                                                   \
      printf("    ok    ");                                                    \
    } else {                                                                   \
      failures++;                                                              \
      printf("    FAIL  ");                                                    \
    }                                                                          \
    printf(__VA_ARGS__);                                                       \
    printf("\n");                                                              \
  } while (0)

static void run_mode(const char *name, unsigned fw, unsigned opts) {
  printf("[%s]  fw=0x%04X  --no-cs-flags=%s\n", name, fw,
         (opts & SPI_OPT_NO_CS_FLAGS) ? "yes" : "no");

  engine_reset();
  fw_version = fw;
  g_opts = opts;

  CHECK(ch347_spi_init() == 0, "device detected (ch347_spi_init)");

  /* RDID, as snor_read_devid() issues it: write 1, read 3, no explicit CS. */
  cnt.c2_cs_high = 0;
  protocol_err = 0;
  uint8_t op = 0x9F, id[3] = {0, 0, 0};
  int r = ch347_spi_send_command(1, 3, &op, id);
  CHECK(r == 0 && id[0] == 0xEF && id[1] == 0x40 && id[2] == 0x18,
        "RDID reads %02X %02X %02X (expect EF 40 18)", id[0], id[1], id[2]);
  CHECK(cs_low == 0, "CS released after RDID");

  /* A data read: READ (03) + 3 address bytes, then 8 bytes. */
  uint8_t rc[4] = {0x03, 0, 0, 0}, buf[8] = {0};
  r = ch347_spi_send_command(4, 8, rc, buf);
  CHECK(r == 0 && !(buf[0] == 0xFF && buf[1] == 0xFF && buf[2] == 0xFF &&
                    buf[3] == 0xFF),
        "READ returns clocked data (%02X %02X %02X %02X), not all-FF", buf[0],
        buf[1], buf[2], buf[3]);
  CHECK(cs_low == 0, "CS released after READ");

  /* A write-only command (WREN) must actually be transmitted. */
  cnt.c2 = 0;
  cnt.c4 = 0;
  uint8_t wren = 0x06;
  r = ch347_spi_send_command(1, 0, &wren, NULL);
  CHECK(r == 0 && cnt.c2 + cnt.c4 > 0, "WREN framed and sent (c2=%d c4=%d)",
        cnt.c2, cnt.c4);
  CHECK(cs_low == 0, "CS released after WREN");

  CHECK(cnt.c2_cs_high == 0, "no SPI frame clocked with CS high");
  CHECK(protocol_err == 0 && stall_seen == 0 && overflow_seen == 0,
        "no protocol/stall/overflow faults");

  ch347_spi_shutdown();
  printf("\n");
}

int main(void) {
  printf(
      "=== CH347 SPI backend regression test (emulated CH347 + flash) ===\n\n");
  run_mode("CS-flag firmware", 0x0544, 0);
  run_mode("forced --no-cs-flags", 0x0544, SPI_OPT_NO_CS_FLAGS);
  run_mode("legacy firmware", 0x0140, 0);

  printf("=== %s (%d failure%s) ===\n", failures ? "FAILED" : "PASSED",
         failures, failures == 1 ? "" : "s");
  return failures ? 1 : 0;
}
