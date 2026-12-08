/**
 * @file mock_webusb_ch341a.c
 * @brief Host-side regression test for the CH341A over the WebUSB transport.
 *
 * Copyright (C) 2025-2026 andylee77 <andylee77@users.noreply.github.com>
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Builds the real src/hal/usb/webusb.c and src/hal/ch341a/ch341a_spi.c the
 * way the web version does (__EMSCRIPTEN__, the libusb stub header in
 * web/libusb-stub) and runs them on the host. The libusb functions that the
 * web build implements in JavaScript (web/src/libusb-webusb.js) are
 * implemented here with WebUSB's semantics, in front of a CH341A emulated at
 * the USB-packet level with a SPI NOR flash behind it:
 *
 *   - An OUT transfer reaches the CH341A as 32-byte packets. A UIO_STREAM
 *     packet drives the pins (CS0 is D0) and an I2C_STREAM packet sets the
 *     stream speed; the CH341A answers neither. A SPI_STREAM packet clocks its
 *     bytes through the flash and is answered with one short IN packet, a
 *     byte per byte clocked.
 *   - IN requests are served in the order they were posted, one device
 *     packet each. WebUSB cannot cancel a posted transferIn: a request whose
 *     caller timed out stays posted and takes the next packet the device
 *     sends.
 *
 * Checks: init; RDID as the first command, and again after a command has
 * released CS; a read across many packets; a page program read back; CS
 * released after each command; no SPI byte clocked with CS high; no IN packet
 * taken by a request that had already timed out.
 *
 * `make test-mock` builds and runs it with ASan and UBSan. No programmer or
 * flash chip is needed.
 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include <libusb-1.0/libusb.h>

#include "ch341a_spi.h"
#include "spi_controller.h"

/* Globals the driver references but that live in code this test does not link.
 */
int debug_enabled = 0;
int trace_enabled = 0;
PROGRAMMER_TYPE_T programmer_type = PROGRAMMER_CH341A;

/* ================================================================= */
/* SPI NOR flash                                                     */
/* ================================================================= */
#define FLASH_SIZE (1u << 20)

static uint8_t mem[FLASH_SIZE];
static const uint8_t chip_id[3] = {0x20, 0x40, 0x17}; /* an XM25QH64C id */
static bool cs_low, wel;
static int op = -1;
static unsigned pos;
static uint32_t addr;
static unsigned cs_high_bytes;

static void cs_edge(bool low) {
  if (low && !cs_low) {
    op = -1;
    pos = 0;
    addr = 0;
  } else if (!low && cs_low && op == 0x02) {
    wel = false;
  }
  cs_low = low;
}

static uint8_t flash_clock(uint8_t mosi) {
  if (!cs_low) {
    cs_high_bytes++;
    return 0xFF;
  }

  unsigned i = pos++;

  if (i == 0) {
    op = mosi;
    if (op == 0x06)
      wel = true;
    else if (op == 0x04)
      wel = false;
    return 0xFF;
  }

  switch (op) {
  case 0x9F: /* RDID */
    return i <= 3 ? chip_id[i - 1] : 0xFF;
  case 0x05: /* RDSR: never busy */
    return wel ? 0x02 : 0x00;
  case 0x03: /* READ */
    if (i <= 3) {
      addr = (addr << 8) | mosi;
      return 0xFF;
    }
    return mem[(addr + i - 4) % FLASH_SIZE];
  case 0x02: /* PAGE PROGRAM, wrapping within the page */
    if (i <= 3) {
      addr = (addr << 8) | mosi;
    } else if (wel) {
      uint32_t a = (addr & ~0xFFu) | ((addr + i - 4) & 0xFFu);
      mem[a % FLASH_SIZE] &= mosi;
    }
    return 0xFF;
  default:
    return 0xFF;
  }
}

/* ================================================================= */
/* CH341A at the USB-packet level                                    */
/* ================================================================= */
#define PKT 32
#define WRITE_EP 0x02
#define READ_EP 0x82
#define INQ_SIZE (1u << 13)
#define INQ_MASK (INQ_SIZE - 1)

static uint8_t pins, dir; /* UIO pin levels and directions, D0..D5 */
static unsigned protocol_err;

static struct inpkt {
  int len;
  uint8_t d[PKT];
} inq[INQ_SIZE];
static unsigned iqh, iqt;

static uint8_t swap_bits(uint8_t x) {
  x = ((x >> 1) & 0x55) | ((x << 1) & 0xaa);
  x = ((x >> 2) & 0x33) | ((x << 2) & 0xcc);
  return (uint8_t)((x >> 4) | (x << 4));
}

/* CS0 (D0) is low only while it is driven low: an output, at level 0. */
static void uio_update(void) {
  cs_edge((dir & 0x01) && !(pins & 0x01));
}

static void dev_packet(const uint8_t *p, int n) {
  switch (p[0]) {
  case 0xAB: /* UIO_STREAM: pin states, no answer */
    for (int k = 1; k < n; k++) {
      uint8_t c = p[k];

      if (c == 0x20) /* UIO_STM_END */
        break;
      switch (c & 0xC0) {
      case 0x80:
        pins = c & 0x3F;
        uio_update();
        break;
      case 0x40:
        dir = c & 0x3F;
        uio_update();
        break;
      case 0xC0: /* delay */
        break;
      default: /* UIO_STM_IN, which would be answered */
        protocol_err++;
        break;
      }
    }
    break;
  case 0xAA: /* I2C_STREAM: stream config, no answer */
    break;
  case 0xA8: { /* SPI_STREAM: one byte answered per byte clocked */
    if (iqt - iqh >= INQ_SIZE) {
      protocol_err++;
      return;
    }
    struct inpkt *q = &inq[iqt++ & INQ_MASK];

    q->len = n - 1;
    for (int k = 1; k < n; k++)
      q->d[k - 1] = swap_bits(flash_clock(swap_bits(p[k])));
    break;
  }
  default:
    break;
  }
}

static void dev_out(const uint8_t *buf, int len) {
  for (int off = 0; off < len; off += PKT)
    dev_packet(buf + off, len - off < PKT ? len - off : PKT);
}

/* ================================================================= */
/* WebUSB: posted IN requests                                        */
/* ================================================================= */
#define RQ_SIZE (1u << 14)
#define RQ_MASK (RQ_SIZE - 1)

static struct req {
  int len, got, status;
  uint8_t *dst;
  bool done, orphan;
} reqs[RQ_SIZE];
static unsigned nreq;
static unsigned rq[RQ_SIZE], rqh, rqt; /* posted, not yet served */
static unsigned orphan_steals, timeouts;

static unsigned post_in(int len, uint8_t *dst) {
  unsigned i = nreq++ & RQ_MASK;

  reqs[i] = (struct req){.len = len, .dst = dst};
  rq[rqt++ & RQ_MASK] = i;
  return i;
}

/* Serve posted requests, oldest first, one device packet each. */
static void deliver(void) {
  while (rqh != rqt && iqh != iqt) {
    struct req *r = &reqs[rq[rqh++ & RQ_MASK]];
    struct inpkt *p = &inq[iqh++ & INQ_MASK];

    r->done = true;
    if (r->orphan) {
      orphan_steals++;
      continue;
    }
    if (p->len > r->len) { /* babble */
      r->status = -1;
      continue;
    }
    memcpy(r->dst, p->d, (size_t)p->len);
    r->got = p->len;
  }
}

/* ================================================================= */
/* The libusb stub, as web/src/libusb-webusb.js implements it        */
/* ================================================================= */
libusb_device_handle *libusb_open_device_with_vid_pid(libusb_context *ctx,
                                                      uint16_t vendor_id,
                                                      uint16_t product_id) {
  static int dev;

  (void)ctx;
  if (vendor_id == 0x1A86 && product_id == 0x5512)
    return (libusb_device_handle *)&dev;
  return NULL;
}

int libusb_claim_interface(libusb_device_handle *handle, int interface_number) {
  (void)handle;
  (void)interface_number;
  return 0;
}

int libusb_release_interface(libusb_device_handle *handle,
                             int interface_number) {
  (void)handle;
  (void)interface_number;
  return 0;
}

int usb_clear_halt(libusb_device_handle *handle, int endpoint) {
  (void)handle;
  (void)endpoint;
  return 0;
}

const char *libusb_error_name(int errcode) {
  (void)errcode;
  return "LIBUSB_ERROR";
}

int libusb_bulk_transfer(libusb_device_handle *handle, unsigned char endpoint,
                         unsigned char *data, int length, int *transferred,
                         unsigned int timeout) {
  (void)handle;
  (void)timeout;
  if (transferred)
    *transferred = 0;

  if (endpoint == WRITE_EP) {
    dev_out(data, length);
    deliver();
    if (transferred)
      *transferred = length;
    return 0;
  }
  if (endpoint != READ_EP)
    return LIBUSB_ERROR_INVALID_PARAM;

  unsigned i = post_in(length, data);

  deliver();
  if (!reqs[i].done) {
    /* Timed out; WebUSB leaves the request posted. */
    reqs[i].orphan = true;
    timeouts++;
    return LIBUSB_ERROR_TIMEOUT;
  }
  if (reqs[i].status)
    return LIBUSB_ERROR_PIPE;
  if (transferred)
    *transferred = reqs[i].got;
  return 0;
}

int usb_bulk_stream(libusb_device_handle *handle, unsigned char ep_out,
                    const unsigned char *data_out, int out_len,
                    unsigned char ep_in, unsigned char *data_in, int in_len,
                    int in_pkt, int depth, unsigned int timeout) {
  unsigned fl[64], fh = 0, ft = 0;
  int posted = 0;

  (void)handle;
  (void)ep_out;
  (void)ep_in;
  (void)timeout;
  if (in_pkt <= 0 || depth <= 0 || depth > 64)
    return LIBUSB_ERROR_INVALID_PARAM;

  dev_out(data_out, out_len);
  for (;;) {
    while (posted < in_len && (int)(ft - fh) < depth) {
      int n = in_pkt < in_len - posted ? in_pkt : in_len - posted;

      fl[ft++ & 63] = post_in(n, data_in + posted);
      posted += n;
    }
    deliver();
    if (fh == ft)
      return 0;

    struct req *r = &reqs[fl[fh & 63]];
    int err = 0;

    if (!r->done) {
      timeouts++;
      err = LIBUSB_ERROR_TIMEOUT;
    } else if (r->status) {
      err = LIBUSB_ERROR_OVERFLOW;
    } else if (r->got != r->len) {
      err = LIBUSB_ERROR_IO;
    }
    if (err) {
      /* As in the JS: the stream gives up, and what it posted
       * stays posted. */
      for (unsigned k = fh; k != ft; k++)
        reqs[fl[k & 63]].orphan = !reqs[fl[k & 63]].done;
      return err;
    }
    fh++;
  }
}

/* ================================================================= */
/* Checks                                                            */
/* ================================================================= */
static int checks, failures;

static void check(bool ok, const char *what) {
  checks++;
  if (!ok)
    failures++;
  printf("  %s  %s\n", ok ? "PASS" : "FAIL", what);
}

int main(void) {
  static const uint8_t rdid = 0x9F, wren = 0x06;
  static const uint8_t rd_4k[4] = {0x03, 0x00, 0x10, 0x00};
  static const uint8_t rd_page[4] = {0x03, 0x00, 0x80, 0x00};
  static uint8_t buf[4096], back[256], pp[4 + 256];
  uint8_t id[3];
  char what[96];
  int ret;

  for (unsigned i = 0; i < FLASH_SIZE; i++)
    mem[i] = (uint8_t)(i * 7 + (i >> 8));
  memset(mem + 0x8000, 0xFF, 256); /* an erased page */

  printf("=== CH341A over WebUSB (host emulation) ===\n");
  check(ch341a_spi_init() == 0, "init");

  memset(id, 0, sizeof id);
  ret = ch341a_spi_send_command(1, 3, &rdid, id);
  snprintf(what, sizeof what, "RDID, first command: %02x %02x %02x", id[0],
           id[1], id[2]);
  check(ret == 0 && !memcmp(id, chip_id, sizeof id), what);
  check(!cs_low, "CS released after the command");

  memset(id, 0, sizeof id);
  ret = ch341a_spi_send_command(1, 3, &rdid, id);
  snprintf(what, sizeof what,
           "RDID again, after a command released CS: %02x %02x %02x", id[0],
           id[1], id[2]);
  check(ret == 0 && !memcmp(id, chip_id, sizeof id), what);

  ret = ch341a_spi_send_command(sizeof rd_4k, sizeof buf, rd_4k, buf);
  check(ret == 0 && !memcmp(buf, mem + 0x1000, sizeof buf),
        "4 KB read across many SPI packets matches the flash");

  pp[0] = 0x02;
  pp[1] = 0x00;
  pp[2] = 0x80;
  pp[3] = 0x00;
  for (unsigned i = 0; i < 256; i++)
    pp[4 + i] = (uint8_t)(i ^ 0x5A);
  ret = ch341a_spi_send_command(1, 0, &wren, NULL);
  ret |= ch341a_spi_send_command(sizeof pp, 0, pp, NULL);
  ret |= ch341a_spi_send_command(sizeof rd_page, sizeof back, rd_page, back);
  check(ret == 0 && !memcmp(back, pp + 4, sizeof back),
        "page program at 0x8000 reads back");
  check(!cs_low, "CS released after the last command");

  snprintf(what, sizeof what, "no SPI byte clocked with CS high (%u)",
           cs_high_bytes);
  check(cs_high_bytes == 0, what);
  snprintf(what, sizeof what,
           "no IN packet taken by a request that had timed out (%u)",
           orphan_steals);
  check(orphan_steals == 0, what);
  snprintf(what, sizeof what, "no CH341A protocol errors (%u)", protocol_err);
  check(protocol_err == 0, what);

  ch341a_spi_shutdown();
  printf("=== %d checks, %d failed ===\n", checks, failures);
  return failures ? 1 : 0;
}
