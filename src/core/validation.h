/*
 * src/core/validation.h
 * Range and block-alignment helpers shared by the CLI and the core.
 *
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#ifndef VALIDATION_H
#define VALIDATION_H

/* Returns 0 if [addr, addr + len) fits within [0, flash_size), -1 otherwise.
 * Overflow-safe: never computes addr + len. */
int validate_range(unsigned long addr, unsigned long len, long flash_size);
/* Fills in a zero length from the chip size and validates the result.
 * Returns 0 on success, -1 if the range is beyond the chip. */
int resolve_range(unsigned long addr, unsigned long *len, long flash_size);
int validate_block_alignment(unsigned long len, unsigned int bsize);
int validate_file_readable(const char *path);

#endif
