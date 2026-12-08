/*
 * src/core/validation.c
 * Range and block-alignment helpers shared by the CLI and the core.
 *
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "validation.h"
#include <stdio.h>

int validate_range(unsigned long addr, unsigned long len, long flash_size) {
  if (flash_size <= 0)
    return -1;
  if (addr > (unsigned long)flash_size)
    return -1;
  if (len > (unsigned long)flash_size - addr)
    return -1;
  return 0;
}

int resolve_range(unsigned long addr, unsigned long *len, long flash_size) {
  if (!len || flash_size <= 0)
    return -1;
  if (addr > (unsigned long)flash_size)
    return -1;
  if (!*len)
    *len = (unsigned long)flash_size - addr;
  return validate_range(addr, *len, flash_size);
}

int validate_block_alignment(unsigned long len, unsigned int bsize) {
  if (bsize > 0 && (len % bsize)) {
    fprintf(stderr,
            "Please set len = 0x%08lX multiple of the block size 0x%08X\n", len,
            bsize);
    return -1;
  }
  return 0;
}

int validate_file_readable(const char *path) {
  FILE *fp = fopen(path, "rb");
  if (!fp) {
    fprintf(stderr, "Couldn't open file %s for reading.\n", path);
    return -1;
  }
  fclose(fp);
  return 0;
}
