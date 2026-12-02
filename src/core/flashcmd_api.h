/*
 * flashcmd_api.h
 * Copyright (C) 2018-2021 McMCC <mcmcc@mail.ru>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef __FLASHCMD_API_H__
#define __FLASHCMD_API_H__

#include "nandcmd_api.h"
#include "snorcmd_api.h"
#ifdef EEPROM_SUPPORT
#include "i2c_eeprom_api.h"
#include "mw_eeprom_api.h"
#include "spi_eeprom_api.h"
#endif

struct flash_cmd {
  int (*flash_read)(unsigned char *buf, unsigned long from, unsigned long len);
  int (*flash_erase)(unsigned long offs, unsigned long len);
  int (*flash_write)(unsigned char *buf, unsigned long to, unsigned long len);
};

/* Flash protocols to try when detecting a chip. AUTO probes NOR first, then
 * NAND; the others restrict detection to one protocol. */
#define FLASH_PROTO_AUTO 0
#define FLASH_PROTO_NOR 1
#define FLASH_PROTO_NAND 2

long flash_cmd_init(struct flash_cmd *cmd, int proto);
void support_flash_list(void);
int flashcmd_verify(struct flash_cmd *cmd, const unsigned char *data,
                    unsigned long addr, unsigned long len,
                    unsigned long file_len);

#endif /* __FLASHCMD_API_H__ */
