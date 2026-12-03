/*
 * src/hal/spi_controller.c
 * Copyright (C) 2025-2026 Paul Philippov <paul@themactep.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

/**
 * @file spi_controller.c
 * @brief SPI bus controller abstraction layer
 *
 * This module provides standardized SPI operations:
 * - Chip select management (CS high/low)
 * - Byte-level read/write operations
 * - Multi-byte data transfers
 * - Manual mode enable/disable
 *
 * All operations dispatch through a function pointer table set at init time,
 * eliminating runtime programmer_type branching.
 */

#include "spi_controller.h"
#include "ch341a_spi.h"
#include "ch347_spi.h"
#include "ezp2019_spi.h"
#if !defined(__EMSCRIPTEN__) && !defined(SCRIBA_NO_SERPROG)
#include "serprog_spi.h"
#endif

PROGRAMMER_TYPE_T programmer_type = PROGRAMMER_AUTO;

static unsigned int speed_khz = 0;
static unsigned int options = 0;

struct spi_backend {
  SPI_CONTROLLER_RTN_T (*write_one_byte)(u8 data);
  SPI_CONTROLLER_RTN_T (*write_nbyte)(u8 *ptr_data, u32 len);
  SPI_CONTROLLER_RTN_T (*read_nbyte)(u8 *ptr_rtn_data, u32 len);
  SPI_CONTROLLER_RTN_T (*write_read_nbyte)(u8 *ptr_data, u32 writelen,
                                           u8 *ptr_rtn_data, u32 readlen);
  SPI_CONTROLLER_RTN_T (*chip_select_low)(void);
  SPI_CONTROLLER_RTN_T (*chip_select_high)(void);
  void (*set_flash_params)(uint32_t size, uint16_t pagesize, uint16_t protocol);
  int (*reinit)(void);
  int (*can_program)(void);
  int (*program)(const u8 *buf, unsigned long addr, unsigned long len,
                 int addr_bytes, unsigned int page);
};

static SPI_CONTROLLER_RTN_T ch_write_one_byte(u8 data) {
  return (SPI_CONTROLLER_RTN_T)ch341a_spi_send_command(1, 0, &data, NULL);
}
static SPI_CONTROLLER_RTN_T ch_write_nbyte(u8 *ptr_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)ch341a_spi_send_command(len, 0, ptr_data, NULL);
}
static SPI_CONTROLLER_RTN_T ch_read_nbyte(u8 *ptr_rtn_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)ch341a_spi_send_command(0, len, NULL,
                                                       ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T ch_write_read_nbyte(u8 *ptr_data, u32 writelen,
                                                u8 *ptr_rtn_data, u32 readlen) {
  return (SPI_CONTROLLER_RTN_T)ch341a_spi_send_command(writelen, readlen,
                                                       ptr_data, ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T ch_chip_select_low(void) {
  return SPI_CONTROLLER_RTN_NO_ERROR;
}
static SPI_CONTROLLER_RTN_T ch_chip_select_high(void) {
  return SPI_CONTROLLER_RTN_NO_ERROR;
}
static void ch_set_flash_params(uint32_t size, uint16_t pagesize,
                                uint16_t protocol) {
  (void)size;
  (void)pagesize;
  (void)protocol;
}

static SPI_CONTROLLER_RTN_T ezp_write_one_byte(u8 data) {
  return (SPI_CONTROLLER_RTN_T)ezp2019_spi_send_command(1, 0, &data, NULL);
}
static SPI_CONTROLLER_RTN_T ezp_write_nbyte(u8 *ptr_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)ezp2019_spi_send_command(len, 0, ptr_data, NULL);
}
static SPI_CONTROLLER_RTN_T ezp_read_nbyte(u8 *ptr_rtn_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)ezp2019_spi_send_command(0, len, NULL,
                                                        ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T ezp_write_read_nbyte(u8 *ptr_data, u32 writelen,
                                                 u8 *ptr_rtn_data,
                                                 u32 readlen) {
  return (SPI_CONTROLLER_RTN_T)ezp2019_spi_send_command(writelen, readlen,
                                                        ptr_data, ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T ezp_chip_select_low(void) {
  return (SPI_CONTROLLER_RTN_T)ezp_enable_pins(true);
}
static SPI_CONTROLLER_RTN_T ezp_chip_select_high(void) {
  return (SPI_CONTROLLER_RTN_T)ezp_enable_pins(false);
}
static void ezp_set_flash_params(uint32_t size, uint16_t pagesize,
                                 uint16_t protocol) {
  ezp_set_chip_params(size, pagesize, protocol);
}

static SPI_CONTROLLER_RTN_T c347_write_one_byte(u8 data) {
  return (SPI_CONTROLLER_RTN_T)ch347_spi_send_command(1, 0, &data, NULL);
}
static SPI_CONTROLLER_RTN_T c347_write_nbyte(u8 *ptr_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)ch347_spi_send_command(len, 0, ptr_data, NULL);
}
static SPI_CONTROLLER_RTN_T c347_read_nbyte(u8 *ptr_rtn_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)ch347_spi_send_command(0, len, NULL,
                                                      ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T c347_write_read_nbyte(u8 *ptr_data, u32 writelen,
                                                  u8 *ptr_rtn_data,
                                                  u32 readlen) {
  return (SPI_CONTROLLER_RTN_T)ch347_spi_send_command(writelen, readlen,
                                                      ptr_data, ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T c347_chip_select_low(void) {
  return (SPI_CONTROLLER_RTN_T)ch347_cs_select();
}
static SPI_CONTROLLER_RTN_T c347_chip_select_high(void) {
  return (SPI_CONTROLLER_RTN_T)ch347_cs_deselect();
}
static void c347_set_flash_params(uint32_t size, uint16_t pagesize,
                                  uint16_t protocol) {
  (void)size;
  (void)pagesize;
  (void)protocol;
}

static const struct spi_backend ch341a_backend = {
    .write_one_byte = ch_write_one_byte,
    .write_nbyte = ch_write_nbyte,
    .read_nbyte = ch_read_nbyte,
    .write_read_nbyte = ch_write_read_nbyte,
    .chip_select_low = ch_chip_select_low,
    .chip_select_high = ch_chip_select_high,
    .set_flash_params = ch_set_flash_params,
#ifdef __EMSCRIPTEN__
    .reinit = ch341a_spi_reinit,
#endif
};

static const struct spi_backend ezp2019_backend = {
    .write_one_byte = ezp_write_one_byte,
    .write_nbyte = ezp_write_nbyte,
    .read_nbyte = ezp_read_nbyte,
    .write_read_nbyte = ezp_write_read_nbyte,
    .chip_select_low = ezp_chip_select_low,
    .chip_select_high = ezp_chip_select_high,
    .set_flash_params = ezp_set_flash_params,
};

static const struct spi_backend ch347_backend = {
    .write_one_byte = c347_write_one_byte,
    .write_nbyte = c347_write_nbyte,
    .read_nbyte = c347_read_nbyte,
    .write_read_nbyte = c347_write_read_nbyte,
    .chip_select_low = c347_chip_select_low,
    .chip_select_high = c347_chip_select_high,
    .set_flash_params = c347_set_flash_params,
    .reinit = ch347_spi_reinit,
};

#if !defined(__EMSCRIPTEN__) && !defined(SCRIBA_NO_SERPROG)
static SPI_CONTROLLER_RTN_T serprog_write_one_byte(u8 data) {
  return (SPI_CONTROLLER_RTN_T)serprog_spi_send_command(1, 0, &data, NULL);
}
static SPI_CONTROLLER_RTN_T serprog_write_nbyte(u8 *ptr_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)serprog_spi_send_command(len, 0, ptr_data, NULL);
}
static SPI_CONTROLLER_RTN_T serprog_read_nbyte(u8 *ptr_rtn_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)serprog_spi_send_command(0, len, NULL,
                                                        ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T serprog_write_read_nbyte(u8 *ptr_data, u32 writelen,
                                                     u8 *ptr_rtn_data,
                                                     u32 readlen) {
  return (SPI_CONTROLLER_RTN_T)serprog_spi_send_command(writelen, readlen,
                                                        ptr_data, ptr_rtn_data);
}
static SPI_CONTROLLER_RTN_T serprog_chip_select_low(void) {
  return (SPI_CONTROLLER_RTN_T)serprog_cs_select();
}
static SPI_CONTROLLER_RTN_T serprog_chip_select_high(void) {
  return (SPI_CONTROLLER_RTN_T)serprog_cs_deselect();
}
static void serprog_set_flash_params(uint32_t size, uint16_t pagesize,
                                     uint16_t protocol) {
  (void)size;
  (void)pagesize;
  (void)protocol;
}

static const struct spi_backend serprog_backend = {
    .write_one_byte = serprog_write_one_byte,
    .write_nbyte = serprog_write_nbyte,
    .read_nbyte = serprog_read_nbyte,
    .write_read_nbyte = serprog_write_read_nbyte,
    .chip_select_low = serprog_chip_select_low,
    .chip_select_high = serprog_chip_select_high,
    .set_flash_params = serprog_set_flash_params,
    .reinit = serprog_spi_reinit,
    .can_program = serprog_can_program,
    .program = serprog_program,
};
#endif

static const struct spi_backend *active_backend = &ch341a_backend;

void SPI_CONTROLLER_Init(PROGRAMMER_TYPE_T type) {
  programmer_type = type;
  if (type == PROGRAMMER_EZP2019)
    active_backend = &ezp2019_backend;
  else if (type == PROGRAMMER_CH347)
    active_backend = &ch347_backend;
#if !defined(__EMSCRIPTEN__) && !defined(SCRIBA_NO_SERPROG)
  else if (type == PROGRAMMER_SERPROG)
    active_backend = &serprog_backend;
#endif
  else
    active_backend = &ch341a_backend;
}

void SPI_CONTROLLER_Set_Speed_Khz(unsigned int khz) {
  speed_khz = khz;
}

unsigned int SPI_CONTROLLER_Get_Speed_Khz(void) {
  return speed_khz;
}

void SPI_CONTROLLER_Set_Options(unsigned int opts) {
  options = opts;
}

unsigned int SPI_CONTROLLER_Get_Options(void) {
  return options;
}

int SPI_CONTROLLER_Reinit(void) {
  if (!active_backend->reinit)
    return -1;
  return active_backend->reinit();
}

/**
 * Enable SPI Controller Manual Mode
 * @return SPI_CONTROLLER_RTN_NO_ERROR
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_Enable_Manual_Mode(void) {
  return 0;
}

/**
 * Write one byte to SPI bus
 * @param data Byte to write
 * @return SPI_CONTROLLER_RTN_NO_ERROR on success
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_Write_One_Byte(u8 data) {
  return (SPI_CONTROLLER_RTN_T)active_backend->write_one_byte(data);
}

/**
 * Set chip select high (deselect flash)
 * @return SPI_CONTROLLER_RTN_NO_ERROR on success
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_Chip_Select_High(void) {
  return (SPI_CONTROLLER_RTN_T)active_backend->chip_select_high();
}

/**
 * Set chip select low (select flash)
 * @return SPI_CONTROLLER_RTN_NO_ERROR on success
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_Chip_Select_Low(void) {
  return (SPI_CONTROLLER_RTN_T)active_backend->chip_select_low();
}

/**
 * Read N bytes from SPI bus
 * @param ptr_rtn_data Buffer to receive data
 * @param len Number of bytes to read
 * @return SPI_CONTROLLER_RTN_NO_ERROR on success
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_Read_NByte(u8 *ptr_rtn_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)active_backend->read_nbyte(ptr_rtn_data, len);
}

/**
 * Write N bytes then read N bytes in one SPI transaction
 * @param ptr_data Buffer of data to write
 * @param writelen Number of bytes to write
 * @param ptr_rtn_data Buffer to receive read data
 * @param readlen Number of bytes to read
 * @return SPI_CONTROLLER_RTN_NO_ERROR on success
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_WriteRead_NByte(u8 *ptr_data, u32 writelen,
                                                    u8 *ptr_rtn_data,
                                                    u32 readlen) {
  return (SPI_CONTROLLER_RTN_T)active_backend->write_read_nbyte(
      ptr_data, writelen, ptr_rtn_data, readlen);
}

/**
 * Write N bytes to SPI bus
 * @param ptr_data Buffer containing data to write
 * @param len Number of bytes to write
 * @return SPI_CONTROLLER_RTN_NO_ERROR on success
 */
SPI_CONTROLLER_RTN_T SPI_CONTROLLER_Write_NByte(u8 *ptr_data, u32 len) {
  return (SPI_CONTROLLER_RTN_T)active_backend->write_nbyte(ptr_data, len);
}

void SPI_CONTROLLER_Set_Flash_Params(uint32_t size, uint16_t pagesize,
                                     uint16_t protocol) {
  if (active_backend->set_flash_params)
    active_backend->set_flash_params(size, pagesize, protocol);
}

/**
 * Whether the active programmer can program pages itself.
 * @return 1 when it can, 0 otherwise
 */
int SPI_CONTROLLER_Can_Program(void) {
  return active_backend->can_program && active_backend->can_program();
}

/**
 * Hand a run of pages to the active programmer.
 * @param buf Data to program
 * @param addr Start address
 * @param len Number of bytes
 * @param addr_bytes 3 or 4 byte addresses
 * @param page Page size
 * @return 0 on success, -2 when the programmer cannot do it
 */
int SPI_CONTROLLER_Program(const u8 *buf, unsigned long addr, unsigned long len,
                           int addr_bytes, unsigned int page) {
  if (!SPI_CONTROLLER_Can_Program())
    return -2;
  return active_backend->program(buf, addr, len, addr_bytes, page);
}
