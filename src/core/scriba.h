/*
 * src/core/scriba.h
 * Public API for the scriba SPI flash programming library.
 *
 * Provides high-level operations: init, detect, read, write, erase, verify.
 * Frontends (CLI, WASM) link against scriba.c and call only these functions.
 * USB transport is abstracted via usb_hal.h — no libusb types leak here.
 *
 * Copyright (C) 2025-2026 Josh at WLTechBlog <wltechblog@wanderlounge.net>
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#ifndef SCRIBA_H
#define SCRIBA_H

#include <stdint.h>

/* Semantic version. The Makefile reads the top-level VERSION file and passes
 * this in; the fallback is only for builds made outside the normal targets. */
#ifndef SCRIBA_VERSION
#define SCRIBA_VERSION "dev"
#endif

/* Programmer types */
#define SCRIBA_PROGRAMMER_AUTO 2
#define SCRIBA_PROGRAMMER_CH341A 0
#define SCRIBA_PROGRAMMER_EZP2019 1
#define SCRIBA_PROGRAMMER_CH347 3
#define SCRIBA_PROGRAMMER_SERPROG 4

/* Maximum number of programmer types that can be returned by
 * scriba_probe_available */
#define SCRIBA_MAX_PROGRAMMERS 8

/* Lifecycle */
int scriba_init(void);
int scriba_init_programmer(int type);
/* The serprog programmer's address, host[:port]: a thingino backpack.
 * Natively serprog over TCP (port 8888); on the web, the backpack's
 * POST /api/spi. 0 when it parses. */
int scriba_set_host(const char *spec);
int scriba_probe_available(int *types, const char **descriptions,
                           int max_types);
void scriba_shutdown(void);

/* Debug/trace */
void scriba_set_debug(int enable);
int scriba_get_debug(void);
void scriba_set_trace(int enable);

/* SPI clock request in kHz (0 = driver default) and SPI_OPT_* flags. Applied
 * at the next init, or immediately to a connected programmer via
 * scriba_reinit(). The CH347 and serprog honor the clock. */
void scriba_set_spi_speed_khz(unsigned int khz);
void scriba_set_options(unsigned int opts);

/* Chip detection */
int scriba_detect_chip(void);

/* Restrict detection to one protocol (FLASH_PROTO_*); default probes both. */
void scriba_set_flash_proto(int proto);
long scriba_get_flash_size(void);
const char *scriba_get_chip_name(void);
int scriba_get_programmer_type(void);
unsigned int scriba_get_block_size(void);
const char *scriba_get_libusb_version(void);
const char *scriba_get_version(void);

/* Partition layout of an image as JSON (see core/flash_layout.h), for
 * frontends that already hold the whole image. flash_size is the chip size,
 * 0 when unknown. Returns the JSON length, or -1 if it does not fit in
 * outlen bytes or memory runs out. */
int scriba_layout_json(const unsigned char *buf, unsigned long len,
                       unsigned long flash_size, char *out,
                       unsigned long outlen);

/* Flash operations */
int scriba_read_flash(unsigned char *buf, unsigned long offset,
                      unsigned long len);
int scriba_write_flash(const unsigned char *buf, unsigned long offset,
                       unsigned long len);
int scriba_erase_flash(unsigned long offset, unsigned long len);

/* Recovery (WASM only) */
int scriba_reinit(void);

#endif /* SCRIBA_H */
