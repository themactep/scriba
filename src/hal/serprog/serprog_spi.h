/*
 * src/hal/serprog/serprog_spi.h
 * serprog over TCP: the thingino backpack, or any serprog programmer.
 *
 * Derived from the serprog_net driver proposed in scriba PR #9.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef __SERPROG_SPI_H__
#define __SERPROG_SPI_H__

#define SERPROG_DEFAULT_PORT "8888"

/* host, host:port, [IPv6]:port or a bare IPv6 address; 0 on success. */
int serprog_set_host(const char *spec);
int serprog_has_host(void);

int serprog_spi_init(void);
int serprog_spi_shutdown(void);
int serprog_spi_reinit(void);
int serprog_spi_send_command(unsigned int writecnt, unsigned int readcnt,
                             const unsigned char *writearr,
                             unsigned char *readarr);
int serprog_cs_select(void);
int serprog_cs_deselect(void);

/* The backpack's O_PROGRAM command, for programmers that offer it. */
int serprog_can_program(void);
int serprog_program(const unsigned char *buf, unsigned long addr,
                    unsigned long len, int addr_bytes, unsigned int page);

#endif /* __SERPROG_SPI_H__ */
