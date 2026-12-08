/**
 * @file mock_operations.c
 * @brief Host-side regression test for the core range and short-file logic.
 *
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Exercises the real src/core/operations.c and src/core/validation.c with a
 * fake in-memory chip behind the scriba_* dispatch, so no programmer or flash
 * chip is needed. It guards the range checks and short-file handling that the
 * CLI and the web both rely on:
 *
 *   - validate_range()/resolve_range() reject a range past the chip and an
 *     address+length overflow;
 *   - a write or erase past the chip is refused before the backend is called;
 *   - op_write programs only the bytes read from the file, never the
 *     uninitialized remainder, and refuses a file larger than the chip;
 *   - op_write_macro -a with no -l erases to the end and writes the file.
 *
 * Build and run it with `make test-mock` (ASan + UBSan).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "flash_layout.h"
#include "operations.h"
#include "scriba.h"
#include "validation.h"

#define FLASH_SIZE 0x10000UL
#define BLOCK_SIZE 0x1000U

static unsigned char chip[FLASH_SIZE];
static unsigned char last_write[FLASH_SIZE];
static unsigned long erase_calls, erase_off, erase_len;
static unsigned long write_calls, write_off, write_len;

/* ---- fake scriba_* dispatch -------------------------------------- */

long scriba_get_flash_size(void) {
  return (long)FLASH_SIZE;
}

unsigned int scriba_get_block_size(void) {
  return BLOCK_SIZE;
}

const char *scriba_get_chip_name(void) {
  return "NOR: mock";
}

int scriba_erase_flash(unsigned long off, unsigned long len) {
  if (off > FLASH_SIZE || len > FLASH_SIZE - off)
    return -1;
  erase_calls++;
  erase_off = off;
  erase_len = len;
  memset(chip + off, 0xFF, len);
  return 0;
}

int scriba_write_flash(const unsigned char *buf, unsigned long off,
                       unsigned long len) {
  if (off > FLASH_SIZE || len > FLASH_SIZE - off)
    return -1;
  write_calls++;
  write_off = off;
  write_len = len;
  memcpy(chip + off, buf, len);
  memcpy(last_write, buf, len);
  return (int)len;
}

int scriba_read_flash(unsigned char *buf, unsigned long off,
                      unsigned long len) {
  if (off > FLASH_SIZE || len > FLASH_SIZE - off)
    return -1;
  memcpy(buf, chip + off, len);
  return (int)len;
}

void flash_layout_report(const unsigned char *img, unsigned long len,
                         unsigned long flash_size) {
  (void)img;
  (void)len;
  (void)flash_size;
}

/* ---- checks ------------------------------------------------------ */

static int failures;

static void check(int ok, const char *what) {
  if (!ok)
    failures++;
  printf("  %s  %s\n", ok ? "PASS" : "FAIL", what);
}

static void reset(void) {
  memset(chip, 0xAA, sizeof chip);
  memset(last_write, 0, sizeof last_write);
  erase_calls = erase_off = erase_len = 0;
  write_calls = write_off = write_len = 0;
}

static unsigned char pattern(size_t i) {
  return (unsigned char)(i * 7 + 1);
}

/* Create a temp file with n pattern bytes; caller frees the path. */
static char *make_file(size_t n) {
  char tmpl[] = "/tmp/scriba_core_XXXXXX";
  int fd = mkstemp(tmpl);

  if (fd < 0)
    return NULL;
  for (size_t i = 0; i < n; i++) {
    unsigned char b = pattern(i);
    if (write(fd, &b, 1) != 1) {
      close(fd);
      unlink(tmpl);
      return NULL;
    }
  }
  close(fd);
  return strdup(tmpl);
}

int main(void) {
  unsigned long len;
  char *f;

  printf("=== core range and short-file tests ===\n");

  check(validate_range(0, FLASH_SIZE, FLASH_SIZE) == 0, "validate_range full");
  check(validate_range(FLASH_SIZE, 1, FLASH_SIZE) == -1,
        "validate_range one past the end");
  check(validate_range(~0UL, 1, FLASH_SIZE) == -1,
        "validate_range address overflow");
  len = 0;
  check(resolve_range(FLASH_SIZE + 1, &len, FLASH_SIZE) == -1,
        "resolve_range past the end");
  len = 0;
  check(resolve_range(FLASH_SIZE - BLOCK_SIZE, &len, FLASH_SIZE) == 0 &&
            len == BLOCK_SIZE,
        "resolve_range fills the tail length");

  reset();
  check(op_erase(0, 0) == 0 && erase_calls == 1 && erase_len == FLASH_SIZE,
        "op_erase writes the full chip span");

  reset();
  check(op_erase(FLASH_SIZE + BLOCK_SIZE, 0) == -1 && erase_calls == 0,
        "op_erase past the end is refused before the backend");

  reset();
  check(op_read("/tmp/scriba_core_unused", FLASH_SIZE + 1, 0) == -1,
        "op_read past the end is refused");

  reset();
  f = make_file(16);
  check(f != NULL, "temp file created");
  if (f) {
    check(op_write(f, 0x1000, 0x1000, 0) == 0 && write_calls == 1 &&
              write_len == 16 && write_off == 0x1000 &&
              last_write[0] == pattern(0) && last_write[15] == pattern(15),
          "op_write programs only the 16 bytes read, not the range");
    unlink(f);
    free(f);
  }

  reset();
  f = make_file(16);
  if (f) {
    check(op_write(f, 0, 0, 0) == 0 && write_len == 16,
          "op_write default range writes the file size");
    unlink(f);
    free(f);
  }

  reset();
  f = make_file(16);
  if (f) {
    check(op_write(f, 0x1000, 0, 0) == 0 && write_len == 16 &&
              write_off == 0x1000,
          "op_write -a without -l writes the file size at the address");
    unlink(f);
    free(f);
  }

  reset();
  f = make_file(FLASH_SIZE + 1);
  if (f) {
    check(op_write(f, 0, 0, 0) == -1 && write_calls == 0,
          "op_write refuses a file larger than the chip");
    unlink(f);
    free(f);
  }

  reset();
  f = make_file(16);
  if (f) {
    check(op_write_macro(f, 0x1000, 0) == 0 && erase_calls == 1 &&
              erase_off == 0x1000 && erase_len == FLASH_SIZE - 0x1000 &&
              write_len == 16 && write_off == 0x1000,
          "op_write_macro -a without -l erases to the end, writes the file");
    unlink(f);
    free(f);
  }

  printf("=== %s (%d failure%s) ===\n", failures ? "FAILED" : "PASSED",
         failures, failures == 1 ? "" : "s");
  return failures ? 1 : 0;
}
