/*
 * web/src/app.js — Scriba Web Flasher application logic.
 * Copyright (C) 2025-2026 Josh at WLTechBlog <wltechblog@wanderlounge.net>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

/**
 * Scriba Web Flasher - Application Logic
 *
 * Loads the WASM module, drives the scriba C API from JS,
 * and manages the UI state machine.
 */

/* ------------------------------------------------------------------ */
/*  State                                                              */
/* ------------------------------------------------------------------ */

var Module = null;
var scribaReady = false;
var currentState = 'idle';
var firmwareData = null;
var firmwareFileName = '';
var flashSize = 0;
var wasmBusy = false;
var logEntries = [];
var hadFlashOp = false;

/* The programmer: 'usb' (WebUSB) or 'backpack' (a thingino backpack over the
 * network, POST /api/spi). */
/* Storage can be blocked, and throws then: the settings last for the visit. */
function loadSetting(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}
function saveSetting(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* this visit only */ }
}
/* Without WebUSB (Chrome on Android, Firefox, Safari) only a backpack works. */
var hasWebUsb = !!navigator.usb;
var backend = loadSetting('scriba_backend') === 'backpack' || !hasWebUsb ? 'backpack' : 'usb';
var backpackHost = loadSetting('scriba_backpack_host') || '';
var PROGRAMMER_SERPROG = 4;  /* SCRIBA_PROGRAMMER_SERPROG */

var BUSY_STATES = ['connecting', 'detecting', 'disconnecting', 'reading', 'writing', 'erasing'];
var FLASH_OP_STATES = ['reading', 'writing', 'erasing'];

function isBusy() { return BUSY_STATES.indexOf(currentState) !== -1; }
function isFlashOp() { return FLASH_OP_STATES.indexOf(currentState) !== -1; }

/* Prevent accidental navigation during active operations */
window.addEventListener('beforeunload', function(e) {
    if (isFlashOp()) {
        e.preventDefault();
        e.returnValue = 'A flash operation is in progress. Are you sure?';
    }
});

async function wasmCall(name, returnType, argTypes, args) {
    var deadline = Date.now() + 10000;
    while (wasmBusy) {
        if (Date.now() > deadline) {
            wasmBusy = false;
            log('WASM call timed out waiting for previous operation', 'error');
            throw new Error('wasmCall timeout - previous operation hung');
        }
        await new Promise(function(r) { setTimeout(r, 50); });
    }
    wasmBusy = true;
    try {
        return await Module.ccall(name, returnType, argTypes, args, {async: true});
    } finally {
        wasmBusy = false;
    }
}

/* ------------------------------------------------------------------ */
/*  Logging                                                            */
/* ------------------------------------------------------------------ */

/* Wall-clock HH:MM:SS.mmm, so operation times can be read off the log */
function timestamp() {
    var d = new Date();
    function pad(n, w) { return String(n).padStart(w || 2, '0'); }
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' +
        pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
}

function log(msg, level) {
    level = level || 'info';
    msg = String(msg).replace(/^\r+/, '');   /* C progress lines start with \r */
    logEntries.push({ time: new Date().toISOString(), level: level, msg: msg });
    appendToLog(document.getElementById('log'), msg, level);
}

function appendToLog(el, msg, level) {
    if (!el) return;
    msg.split('\n').forEach(function(part) {
        var line = document.createElement('div');
        line.className = level;
        if (part.trim()) {
            var span = document.createElement('span');
            span.className = 'ts';
            span.textContent = timestamp() + '  ';
            line.appendChild(span);
        }
        line.appendChild(document.createTextNode(part));
        el.appendChild(line);
    });
    el.scrollTop = el.scrollHeight;
}

function toggleEraseDebug() {
    window.__eraseDebug = !window.__eraseDebug;
    var els = ['btn-erase-debug'];
    for (var i = 0; i < els.length; i++) {
        var btn = document.getElementById(els[i]);
        if (!btn) continue;
        if (window.__eraseDebug) {
            btn.classList.remove('btn-outline-secondary');
            btn.classList.add('btn-warning');
        } else {
            btn.classList.remove('btn-warning');
            btn.classList.add('btn-outline-secondary');
        }
    }
    if (window.__eraseDebug)
        log('USB debug logging ENABLED', 'warn');
    else
        log('USB debug logging disabled', 'info');
}

Object.assign(window, { toggleEraseDebug: toggleEraseDebug });

/* Route USB debug messages from browser console to the visible log */
(function() {
    var origLog = console.log;
    console.log = function() {
        var text = Array.prototype.join.call(arguments, ' ');
        origLog.apply(console, arguments);
        if (text.indexOf('[USB-DBG]') !== -1 || text.indexOf('[ERASE-DBG]') !== -1)
            log(text, 'debug');
    };
})();

function saveLog() {
    var text = logEntries.map(function(e) { return e.time + ' [' + e.level + '] ' + e.msg; }).join('\n');
    var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'scriba-log.txt';
    a.click();
    URL.revokeObjectURL(url);
    log('Log saved to scriba-log.txt', 'info');
}

/* ------------------------------------------------------------------ */
/*  Progress                                                           */
/* ------------------------------------------------------------------ */

function setProgress(elId, percent, label) {
    var fill = document.getElementById(elId + '-fill');
    var lbl = document.getElementById(elId + '-label');
    if (fill) fill.style.width = percent + '%';
    if (lbl) lbl.textContent = label || '';
}

function showProgress(percent, label) {
    var c = document.getElementById('progress');
    if (c) c.classList.remove('d-none');
    setProgress('progress', percent, label);
    var fill = document.getElementById('progress-fill');
    if (fill) {
        fill.classList.toggle('bg-success', percent === 100);
        fill.classList.toggle('bg-warning', percent !== 100);
    }
}

function hideProgress() {
    var c = document.getElementById('progress');
    if (c) c.classList.add('d-none');
    var fill = document.getElementById('progress-fill');
    if (fill) {
        fill.style.width = '0%';
        fill.classList.remove('bg-success');
        fill.classList.add('bg-warning');
    }
}

/* Log overall progress at every 10% step. The C flash layers only see one
 * 64 KB chunk per call, so the page is the only place that knows the
 * overall position; with timestamps the lines also show the transfer rate. */
function progressLogger(label, total) {
    var lastStep = 0;
    return function(done) {
        var step = total > 0 ? Math.floor(done * 10 / total) : 0;
        if (step > lastStep) {
            lastStep = step;
            log(label + ' ' + (step * 10) + '% (' + formatSize(done) + ' / ' +
                formatSize(total) + ')');
        }
    };
}

function hexAddr(n) {
    return '0x' + n.toString(16).toUpperCase().padStart(6, '0');
}

/* Where the data in an image is, by 256-byte page: the ranges of pages that
 * are not all 0xFF, how many pages are blank, and where the last non-0xFF
 * byte is. The NOR layer skips programming exactly these blank pages
 * (programming 0xFF changes nothing). */
var PAGE_SIZE = 256;

function imageExtent(data) {
    var pages = Math.ceil(data.length / PAGE_SIZE), blank = 0, ranges = [], start = -1;
    for (var p = 0; p < pages; p++) {
        var s = p * PAGE_SIZE, e = Math.min(s + PAGE_SIZE, data.length), isBlank = true;
        for (var i = s; i < e; i++) {
            if (data[i] !== 0xFF) { isBlank = false; break; }
        }
        if (isBlank) {
            blank++;
            if (start >= 0) { ranges.push([start, s]); start = -1; }
        } else if (start < 0) {
            start = s;
        }
    }
    if (start >= 0) ranges.push([start, data.length]);
    var dataEnd = 0;
    for (var j = data.length - 1; j >= 0; j--) {
        if (data[j] !== 0xFF) { dataEnd = j + 1; break; }
    }
    return { pages: pages, blank: blank, ranges: ranges, dataEnd: dataEnd };
}

function rangeText(r) {
    return hexAddr(r[0]) + '-' + hexAddr(r[1] - 1);
}

/* "7.3 MB of data in 29881 of 65536 pages" */
function extentAmount(x) {
    var used = x.pages - x.blank;
    return formatSize(used * PAGE_SIZE) + ' of data in ' + used + ' of ' + x.pages + ' pages';
}

/* "last data byte at 0xFF000B, then a 64.0 KB blank (0xFF) tail" */
function extentTail(x, len) {
    return 'last data byte at ' + hexAddr(x.dataEnd - 1) + (x.dataEnd < len ?
        ', then a ' + formatSize(len - x.dataEnd) + ' blank (0xFF) tail' : '');
}

/* Log where an image holds data, in lines that fit the log's width: the
 * amount, the ranges (three per line, or first to last when fragmented)
 * and where the blank tail starts. */
function logImageExtent(label, data) {
    var x = imageExtent(data), n = x.ranges.length;
    if (!n) {
        log(label + ' is entirely blank (0xFF)');
        return x;
    }
    log(label + ': ' + extentAmount(x) + ', in ' + n + (n === 1 ? ' range' : ' ranges'));
    if (n <= 6) {
        for (var i = 0; i < n; i += 3)
            log('  ' + x.ranges.slice(i, i + 3).map(rangeText).join(', '));
    } else {
        log('  from ' + hexAddr(x.ranges[0][0]) + ' to ' + hexAddr(x.ranges[n - 1][1] - 1));
    }
    log('  ' + extentTail(x, data.length));
    return x;
}

/* Partition sizes as mtdparts writes them */
function partSize(v) {
    return v % 1024 ? v + ' B' : (v / 1024) + ' KB';
}

/* Fill the Partitions card from the layout C produced, and the image's data
 * extent. */
function renderLayout(title, layout, extent, len) {
    document.getElementById('layout-image').textContent = title;
    var note = document.getElementById('layout-note');
    note.textContent = layout.note ? 'Note: ' + layout.note : '';
    note.classList.toggle('d-none', !layout.note);
    document.getElementById('layout-source').textContent = layout.parts.length ?
        'Layout from ' + layout.source : 'No partitions found (' + layout.source + ')';

    var rows = document.getElementById('layout-rows');
    rows.textContent = '';
    layout.parts.forEach(function(p) {
        var tr = document.createElement('tr');
        if (/^(blank|not in this image)/.test(p.what)) tr.className = 'dim';
        [['range', hexAddr(p.start) + '-' + hexAddr(p.start + p.size - 1)],
         ['size', partSize(p.size)],
         ['name', p.name || '-'],
         ['what', p.what]].forEach(function(c) {
            var td = document.createElement('td');
            td.className = c[0];
            td.textContent = c[1];
            tr.appendChild(td);
        });
        rows.appendChild(tr);
    });

    document.getElementById('layout-extent').textContent = !extent.ranges.length ?
        'Entirely blank (0xFF)' :
        extentAmount(extent) + ' (' + extent.ranges.length +
        (extent.ranges.length === 1 ? ' range); ' : ' ranges); ') + extentTail(extent, len);
    document.getElementById('layout-card').classList.remove('d-none');
}

/* Show the partition layout of an image in the Partitions card, from
 * core/flash_layout.c as JSON. ptr: the image already in WASM memory, or 0
 * to copy `data` in. Skipped while a USB call is suspended, and on an older
 * cached WASM build. */
function showLayout(title, ptr, len, data, extent) {
    if (typeof Module['_scriba_layout_json'] !== 'function' || wasmBusy || !len) return;
    var own = !ptr, outLen = 32768, out = Module._malloc(outLen), layout = null;
    if (!out) return;
    try {
        if (own) {
            ptr = Module._malloc(len);
            if (!ptr) return;
            Module.HEAPU8.set(data, ptr);
        }
        var n = Module.ccall('scriba_layout_json', 'number',
            ['number', 'number', 'number', 'number', 'number'],
            [ptr, len, flashSize > 0 ? flashSize : 0, out, outLen]);
        if (n > 0) layout = JSON.parse(Module.UTF8ToString(out, n));
    } finally {
        if (own && ptr) Module._free(ptr);
        Module._free(out);
    }
    if (!layout) return;
    renderLayout(title, layout, extent, len);
    log('Layout: ' + layout.parts.length + (layout.parts.length === 1 ? ' partition' : ' partitions') +
        ' from ' + layout.source);
    if (layout.note) log('Layout note: ' + layout.note, 'warn');
}

/* ------------------------------------------------------------------ */
/*  UI State                                                           */
/* ------------------------------------------------------------------ */

function setState(state) {
    currentState = state;
    var badge = document.getElementById('status-badge');

    var labels = {
        idle: ['Idle', 'secondary'],
        connecting: ['Connecting...', 'warning'],
        detecting: ['Detecting...', 'warning'],
        disconnecting: ['Disconnecting...', 'warning'],
        reading: ['Reading...', 'warning'],
        writing: ['Writing...', 'warning'],
        erasing: ['Erasing...', 'warning'],
        done: ['Ready', 'success'],
        error: ['Error', 'danger'],
    };
    var info = labels[state] || ['Unknown', 'secondary'];
    badge.textContent = info[0];
    badge.className = 'badge bg-' + info[1] + ' ms-auto';

    var busy = isBusy();
    var flashOp = isFlashOp();
    if (flashOp) hadFlashOp = true;
    var warn = document.getElementById('op-warning');
    if (busy) warn.classList.remove('d-none');
    else warn.classList.add('d-none');

    var saveBtn = document.getElementById('btn-save-log');
    if (state === 'idle') {
        hadFlashOp = false;
        if (saveBtn) saveBtn.classList.add('d-none');
    } else if ((state === 'done' || state === 'error') && hadFlashOp) {
        if (saveBtn) saveBtn.classList.remove('d-none');
    }

    document.getElementById('btn-connect').disabled = busy;
    document.getElementById('btn-settings').disabled = busy;
    document.getElementById('btn-read-id').disabled = busy;
    document.getElementById('btn-read').disabled = busy || state === 'idle';
    document.getElementById('btn-write').disabled = busy || state === 'idle';
    document.getElementById('btn-erase').disabled = busy || state === 'idle';
    var startBtn = document.getElementById('btn-start-write');
    if (startBtn) startBtn.disabled = busy;
    var fileInput = document.getElementById('firmware-file');
    if (fileInput) fileInput.disabled = busy;
}

function showChipInfo(name, size, programmer) {
    document.getElementById('chip-disconnected').classList.add('d-none');
    document.getElementById('chip-info').classList.remove('d-none');
    document.getElementById('info-chip').textContent = name || 'Unknown';
    document.getElementById('info-size').textContent = size ? formatSize(size) : 'Unknown';
    var progNames = {0: 'CH341A', 1: 'EZP2019', 2: 'Auto', 3: 'CH347', 4: 'thingino backpack'};
    document.getElementById('info-programmer').textContent = progNames[programmer] || 'Unknown';
}

function formatSize(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
}

/* ------------------------------------------------------------------ */
/*  CH347 SPI clock and chip-select flags                              */
/* ------------------------------------------------------------------ */

var lastSpiSpeed = '15000';

function spiSpeedKhz() {
    return parseInt(document.getElementById('spi-speed').value, 10) || 0;
}

/* wasm/scriba.js keeps one name across builds, so a browser can pair this
 * script with a cached older WASM build that lacks the export; ccall would
 * then abort the whole page. Warn and carry on at the default clock. */
function applySpiSpeed() {
    if (typeof Module['_scriba_set_spi_speed_khz'] !== 'function') {
        log('Old cached WASM build without SPI clock control: reload with Ctrl+Shift+R', 'warn');
        return false;
    }
    Module.ccall('scriba_set_spi_speed_khz', null, ['number'], [spiSpeedKhz()]);
    return true;
}

async function spiSpeedChanged(sel) {
    if (!scribaReady) return;
    if (isBusy()) {
        sel.value = lastSpiSpeed;
        log('Wait for the current operation to finish before changing the SPI clock', 'warn');
        return;
    }
    lastSpiSpeed = sel.value;
    if (!applySpiSpeed()) return;
    if (currentState === 'idle') return;
    if (Module.ccall('scriba_get_programmer_type', 'number', [], []) !== 3) return;
    var r = await wasmCall('scriba_reinit', 'number', [], []);
    if (r !== 0)
        log('Failed to apply the new SPI clock', 'error');
    else
        log('Click Detect to re-detect at the new clock');
}

function applyOptions() {
    if (typeof Module['_scriba_set_options'] !== 'function') {
        log('Old cached WASM build without CH347 options: reload with Ctrl+Shift+R', 'warn');
        return false;
    }
    var fast = document.getElementById('ch347-csflags').checked;
    Module.ccall('scriba_set_options', null, ['number'], [fast ? 0 : 1]);
    return true;
}

async function csFlagsChanged(box) {
    if (!scribaReady) return;
    if (isBusy()) {
        box.checked = !box.checked;
        log('Wait for the current operation to finish before changing Fast CS', 'warn');
        return;
    }
    if (!applyOptions()) return;
    if (currentState === 'idle') return;
    if (Module.ccall('scriba_get_programmer_type', 'number', [], []) !== 3) return;
    var r = await wasmCall('scriba_reinit', 'number', [], []);
    if (r !== 0)
        log('Failed to apply the Fast CS change - reconnect the programmer', 'error');
}

/* The clock selector and Fast CS only apply to a CH347: show them once one
 * is connected, hide them otherwise. Their values are sent at every Connect. */
function showCh347Controls(show) {
    document.getElementById('ch347-controls').hidden = !show;
}

Object.assign(window, { spiSpeedChanged: spiSpeedChanged, csFlagsChanged: csFlagsChanged });

/* ------------------------------------------------------------------ */
/*  WASM Module Init                                                   */
/* ------------------------------------------------------------------ */

async function initModule() {
    console.log('Loading Scriba WASM module...');

    try {
        Module = await createScribaModule({
            /* Version the module URLs so a new release never reuses a cached
             * scriba.js/scriba.wasm (they keep stable names across builds). */
            locateFile: function(path, prefix) {
                return prefix + path + '?v=' + __SCRIBA_VERSION__;
            },
            printErr: function(text) {
                if (typeof text === 'string') {
                    if (text.indexOf('[ERASE-DBG]') !== -1) log(text, 'warn');
                    else if (text.startsWith('[DEBUG]')) log(text, 'debug');
                    else if (text.startsWith('[WARN]') || text.startsWith('[EZP]')) log(text, 'warn');
                    else if (text.startsWith('[ERROR]')) log(text, 'error');
                    else log(text, 'info');
                }
            },
            print: function(text) {
                if (typeof text === 'string') log(text, 'info');
            },
        });

        console.log('WASM module loaded (' +
            (Module.HEAPU8.length / 1024 / 1024).toFixed(1) + ' MB heap)');

        var version = Module.ccall('scriba_get_version', 'string', [], []);
        var versionEl = document.getElementById('version-number');
        if (versionEl && version) versionEl.textContent = 'v' + version;

        scribaReady = true;
        log('Ready - click Connect to select your SPI programmer');
    } catch (e) {
        log('Failed to initialize - check console for details', 'error');
        console.error(e);
    }
}

/* ------------------------------------------------------------------ */
/*  Connect                                                            */
/* ------------------------------------------------------------------ */

async function connectDevice() {
    if (!scribaReady) {
        log('Module not ready', 'warn');
        return;
    }
    if (backend === 'backpack') return connectBackpack();

    setState('connecting');
    log('Requesting USB device...');

    try {
        var filters = [
            { vendorId: 0x1A86, productId: 0x5512 },
            { vendorId: 0x1A86, productId: 0x55DB },  // CH347T, mode 1
            { vendorId: 0x1A86, productId: 0x55DE },  // CH347F
            { vendorId: 0x1FC8, productId: 0x310B },
            { vendorId: 0x1FC8, productId: 0x310C },
            { vendorId: 0x1FC8, productId: 0x310D },
        ];

        var device;
        try {
            device = await navigator.usb.requestDevice({ filters: filters });
        } catch (e) {
            log('No device selected', 'warn');
            setState('idle');
            return;
        }

        if (!window._webusb_devices) window._webusb_devices = [];
        var already = window._webusb_devices.some(function(d) { return d === device; });
        if (!already) window._webusb_devices.push(device);

        console.log('Device selected: VID=0x' + device.vendorId.toString(16) +
            ' PID=0x' + device.productId.toString(16));

        log('Connecting to programmer...');
        applySpiSpeed();
        applyOptions();
        var result = await wasmCall('scriba_init', 'number', [], []);
        if (result !== 0) {
            log('Failed to connect to programmer', 'error');
            setState('error');
            return;
        }

        log('Programmer connected');
        showCh347Controls(Module.ccall('scriba_get_programmer_type', 'number', [], []) === 3);
        await detectAfterConnect();
    } catch (e) {
        log('Connection error: ' + e.message, 'error');
        console.error(e);
        hideProgress();
        setState('error');
    }
}

/* A thingino backpack on the network: no device to pick, an address instead.
 * The backpack lends the chip on the first request and takes it back a few
 * seconds after the last, so there is nothing to hold open between operations. */
async function connectBackpack() {
    if (!backpackHost) {
        log('Enter the backpack\'s address in Settings first.', 'warn');
        openSettings();
        return;
    }
    setState('connecting');
    log('Connecting to the backpack at ' + backpackHost + '...');
    try {
        if (Module.ccall('scriba_set_host', 'number', ['string'], [backpackHost]) !== 0) {
            log('Not an address: ' + backpackHost, 'error');
            setState('error');
            return;
        }
        var result = await wasmCall('scriba_init_programmer', 'number', ['number'], [PROGRAMMER_SERPROG]);
        if (result !== 0) {
            log('The backpack did not lend its flash chip (see above)', 'error');
            setState('error');
            return;
        }
        log('Backpack connected');
        showCh347Controls(false);
        await detectAfterConnect();
    } catch (e) {
        log('Connection error: ' + e.message, 'error');
        console.error(e);
        hideProgress();
        setState('error');
    }
}

/* After any programmer has connected: find the flash chip. */
async function detectAfterConnect() {
    try {
        setState('detecting');
        showProgress(50, 'Detecting flash chip...');

        var detectResult = await wasmCall('scriba_detect_chip', 'number', [], []);
        if (detectResult !== 0) {
            log('No flash chip detected - check wiring', 'error');
            hideProgress();
            setState('error');
            return;
        }

        flashSize = Module.ccall('scriba_get_flash_size', 'number', [], []);
        var namePtr = Module.ccall('scriba_get_chip_name', 'number', [], []);
        var chipName = namePtr ? Module.UTF8ToString(namePtr) : 'Unknown';
        var progType = Module.ccall('scriba_get_programmer_type', 'number', [], []);

        showChipInfo(chipName, flashSize, progType);
        log('Detected: ' + chipName + ' (' + formatSize(flashSize) + ')');

        showProgress(100, 'Detection complete');
        setTimeout(hideProgress, 1000);
        setState('done');
    } catch (e) {
        log('Connection error: ' + e.message, 'error');
        console.error(e);
        hideProgress();
        setState('error');
    }
}

/* ------------------------------------------------------------------ */
/*  Read Chip ID                                                       */
/* ------------------------------------------------------------------ */

async function readChipId() {
    if (!scribaReady) return;

    if (currentState === 'idle') {
        await connectDevice();
        return;
    }

    setState('detecting');
    log('Re-detecting flash chip...');

    try {
        var detectResult = await wasmCall('scriba_detect_chip', 'number', [], []);
        if (detectResult !== 0) {
            log('No flash chip detected', 'error');
            setState('error');
            return;
        }

        flashSize = Module.ccall('scriba_get_flash_size', 'number', [], []);
        var namePtr = Module.ccall('scriba_get_chip_name', 'number', [], []);
        var chipName = namePtr ? Module.UTF8ToString(namePtr) : 'Unknown';
        var progType = Module.ccall('scriba_get_programmer_type', 'number', [], []);

        showChipInfo(chipName, flashSize, progType);
        log('Detected: ' + chipName + ' (' + formatSize(flashSize) + ')');
        setState('done');
    } catch (e) {
        log('Detection error: ' + e.message, 'error');
        console.error(e);
        setState('error');
    }
}

/* ------------------------------------------------------------------ */
/*  Read Flash                                                         */
/* ------------------------------------------------------------------ */

/* Read the whole chip, 64 KB at a time, into WASM memory at dest(offset).
 * after(offset, len), when given, runs after each chunk. The progress bar
 * covers [pctFrom, pctTo]. Returns false, having logged why, on a read
 * error. */
async function readPass(label, pctFrom, pctTo, dest, after) {
    var chunkSize = 65536, offset = 0;
    var logProgress = progressLogger(label, flashSize);
    while (offset < flashSize) {
        var len = Math.min(chunkSize, flashSize - offset);
        var done = Math.round((offset / flashSize) * 100);
        showProgress(Math.round(pctFrom + (pctTo - pctFrom) * offset / flashSize),
            label + '... ' + done + '% (' + formatSize(offset) + ' / ' + formatSize(flashSize) + ')');

        var result = await wasmCall('scriba_read_flash', 'number',
            ['number', 'number', 'number'], [dest(offset), offset, len]);
        if (result < 0) {
            log('Read failed at offset 0x' + offset.toString(16) + ': error ' + result, 'error');
            return false;
        }
        if (after) after(offset, len);
        offset += len;
        logProgress(offset);
    }
    return true;
}

/* Lowercase hex SHA-256 of data, or '' when the browser cannot compute one
 * (no WebCrypto, or the digest fails). A dump that has already been saved
 * must not be reported as a failed read because of a missing hash. */
async function sha256Hex(data) {
    if (!window.crypto || !crypto.subtle) return '';
    try {
        var d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        return Array.prototype.map.call(d, function(b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    } catch (e) {
        log('Could not compute the SHA-256: ' + e.message, 'warn');
        return '';
    }
}

async function doRead() {
    if (!scribaReady || flashSize <= 0) return;

    /* Read twice: like the CLI's -R, read the chip a second time and save
     * only if both reads match. The second read compares 64 KB at a time,
     * so it needs no second full-size buffer. */
    var twice = document.getElementById('read-twice').checked;
    setState('reading');
    log('Reading flash (' + formatSize(flashSize) + ')' + (twice ? ' twice, to compare' : '') + '...');

    var bufPtr = 0, chunkPtr = 0;
    try {
        bufPtr = Module._malloc(flashSize);
        chunkPtr = twice ? Module._malloc(65536) : 0;
        if (!bufPtr || (twice && !chunkPtr)) {
            log('Failed to allocate memory', 'error');
            hideProgress();
            setState('error');
            return;
        }

        var ok = await readPass(twice ? 'Read 1/2' : 'Read', 0, twice ? 47 : 95,
            function(offset) { return bufPtr + offset; });

        var diffBytes = 0, diffBlocks = 0, firstDiff = -1;
        if (ok && twice) {
            ok = await readPass('Read 2/2', 47, 95,
                function() { return chunkPtr; },
                function(offset, len) {
                    var heap = Module.HEAPU8, before = diffBytes;
                    for (var i = 0; i < len; i++) {
                        if (heap[bufPtr + offset + i] !== heap[chunkPtr + i]) {
                            if (firstDiff < 0) firstDiff = offset + i;
                            diffBytes++;
                        }
                    }
                    if (diffBytes > before) diffBlocks++;
                });
        }
        if (!ok) {
            hideProgress();
            setState('error');
            return;
        }
        if (diffBytes) {
            log('The two reads differ: ' + diffBytes + (diffBytes === 1 ? ' byte' : ' bytes') +
                ' in ' + diffBlocks + ' of ' + Math.ceil(flashSize / 65536) +
                ' blocks of 64 KB, first at ' + hexAddr(firstDiff), 'error');
            log('Nothing saved. Re-seat the clip (CH347: try a lower clock) and read again.', 'error');
            hideProgress();
            setState('error');
            return;
        }
        if (twice) log('Both reads match');

        showProgress(95, 'Preparing download...');

        var data = Module.HEAPU8.slice(bufPtr, bufPtr + flashSize);

        /* Trimming the blank tail loses nothing for a later write: the page's
         * write erases the whole chip first, which leaves the tail blank
         * again. Offsets are unchanged; blank gaps inside stay. */
        var extent = logImageExtent('Flash', data);
        showLayout('Flash read at ' + timestamp().slice(0, 8), bufPtr, flashSize, null, extent);
        var name = 'flash_dump.bin';
        if (document.getElementById('trim-tail').checked && extent.dataEnd > 0 &&
            extent.dataEnd < data.length) {
            data = data.slice(0, extent.dataEnd);
            name = 'flash_dump_trimmed.bin';
        }

        var blob = new Blob([data], { type: 'application/octet-stream' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        URL.revokeObjectURL(url);

        showProgress(100, 'Read complete');
        log('Flash read complete - downloaded as ' + name + ' (' + formatSize(data.length) +
            (data.length < flashSize ? ', blank tail trimmed' : '') + ')');
        var hash = await sha256Hex(data);
        if (hash) log('  SHA-256 ' + hash);
        setTimeout(hideProgress, 1500);
        setState('done');
    } catch (e) {
        log('Read error: ' + e.message, 'error');
        console.error(e);
        hideProgress();
        setState('error');
    } finally {
        if (chunkPtr) Module._free(chunkPtr);
        if (bufPtr) Module._free(bufPtr);
    }
}

/* ------------------------------------------------------------------ */
/*  Write Flash                                                        */
/* ------------------------------------------------------------------ */

function selectFirmware() {
    document.getElementById('firmware-file').click();
}

function firmwareSelected(input) {
    if (!input.files || !input.files[0]) return;

    var file = input.files[0];

    if (flashSize > 0 && file.size > flashSize) {
        firmwareData = null;
        firmwareFileName = '';
        document.getElementById('file-info').textContent = '';
        document.getElementById('btn-start-write').classList.add('d-none');
        input.value = '';
        log('Firmware (' + formatSize(file.size) + ') is larger than flash (' +
            formatSize(flashSize) + '); refusing.', 'error');
        return;
    }

    firmwareFileName = file.name;

    var reader = new FileReader();
    reader.onload = function(e) {
        firmwareData = new Uint8Array(e.target.result);
        var sizeMB = (firmwareData.length / (1024 * 1024)).toFixed(2);
        document.getElementById('file-info').textContent =
            firmwareFileName + ' (' + sizeMB + ' MB)';
        log('Firmware loaded: ' + firmwareFileName + ' (' + sizeMB + ' MB)');
        var extent = logImageExtent('Image', firmwareData);
        showLayout(firmwareFileName, 0, firmwareData.length, firmwareData, extent);

        document.getElementById('btn-start-write').classList.remove('d-none');
    };
    reader.onerror = function() {
        firmwareData = null;
        log('Failed to read ' + firmwareFileName, 'error');
    };
    reader.readAsArrayBuffer(file);
}

async function doWrite() {
    if (!scribaReady || !firmwareData) {
        log('No firmware file selected', 'warn');
        return;
    }

    if (flashSize <= 0) {
        log('Flash size is unknown; detect a chip first.', 'error');
        return;
    }
    if (!firmwareData.length) {
        log('Firmware file is empty.', 'error');
        return;
    }
    if (firmwareData.length > flashSize) {
        log('Firmware (' + formatSize(firmwareData.length) +
            ') is larger than flash (' + formatSize(flashSize) +
            '); refusing to write.', 'error');
        return;
    }

    if (!confirm('Write ' + firmwareFileName + ' to flash?\nThis will erase and overwrite the selected region.')) return;

    document.getElementById('btn-start-write').classList.add('d-none');

    var writeLen = Math.min(firmwareData.length, flashSize);

    setState('erasing');
    showProgress(0, 'Erasing flash...');
    log('Erasing flash (' + formatSize(writeLen) + ')...');

    try {
        log('Erasing entire chip...');
        var eraseResult = await wasmCall('scriba_erase_flash', 'number',
            ['number', 'number'],
            [0, flashSize]);

        if (eraseResult !== 0) {
            log('Erase failed: error ' + eraseResult, 'error');
            hideProgress();
            setState('error');
            return;
        }
        log('Erase complete');

        setState('writing');
        var writeExtent = imageExtent(firmwareData.subarray(0, writeLen));
        var isNor = document.getElementById('info-chip').textContent.indexOf('NOR') === 0;
        log('Writing ' + firmwareFileName + ' (' + formatSize(writeLen) + ')...');
        if (isNor && writeExtent.blank)
            log('  programming ' + (writeExtent.pages - writeExtent.blank) + ' pages, skipping ' +
                writeExtent.blank + ' blank (0xFF) pages');

        var dataPtr = Module._malloc(writeLen);
        if (!dataPtr) {
            log('Failed to allocate WASM memory', 'error');
            hideProgress();
            setState('error');
            return;
        }
        Module.HEAPU8.set(firmwareData.subarray(0, writeLen), dataPtr);

        var writeChunk = 65536;
        var writeOffset = 0;
        var writeProgress = progressLogger('Written', writeLen);

        while (writeOffset < writeLen) {
            var len = Math.min(writeChunk, writeLen - writeOffset);
            var pct = Math.round((writeOffset / writeLen) * 100);
            showProgress(pct, 'Writing... ' + pct + '% (' + formatSize(writeOffset) + ' / ' + formatSize(writeLen) + ')');

            var writeResult = await wasmCall('scriba_write_flash', 'number',
                ['number', 'number', 'number'],
                [dataPtr + writeOffset, writeOffset, len]);

            if (writeResult <= 0) {
                log('Write failed at offset 0x' + writeOffset.toString(16) + ': error ' + writeResult, 'error');
                Module._free(dataPtr);
                hideProgress();
                setState('error');
                return;
            }
            writeOffset += len;
            writeProgress(writeOffset);
            await new Promise(function(r) { setTimeout(r, 10); });
        }

        Module._free(dataPtr);
        log('Write complete');

        showProgress(85, 'Verifying...');
        log('Verifying write...');

        var verifyBuf = Module._malloc(writeLen);
        if (!verifyBuf) {
            log('Failed to allocate the verify buffer; aborting.', 'error');
            hideProgress();
            setState('error');
            return;
        }

        var verifyOk = true;
        var verifyChunk = 65536;
        var verifyOffset = 0;
        var verifyProgress = progressLogger('Verified', writeLen);

        while (verifyOffset < writeLen && verifyOk) {
            var len = Math.min(verifyChunk, writeLen - verifyOffset);
            var pct = 85 + Math.round((verifyOffset / writeLen) * 14);
            showProgress(pct, 'Verifying... ' + Math.round((verifyOffset / writeLen) * 100) + '%');

            var readResult = await wasmCall('scriba_read_flash', 'number',
                ['number', 'number', 'number'],
                [verifyBuf + verifyOffset, verifyOffset, len]);

            if (readResult < 0) {
                log('Verify read failed at offset 0x' + verifyOffset.toString(16), 'error');
                verifyOk = false;
                break;
            }
            for (var i = 0; i < len; i++) {
                if (Module.HEAPU8[verifyBuf + verifyOffset + i] !== firmwareData[verifyOffset + i]) {
                    verifyOk = false;
                    log('Verify mismatch at offset 0x' + (verifyOffset + i).toString(16), 'error');
                    break;
                }
            }
            verifyOffset += len;
            verifyProgress(verifyOffset);
        }

        Module._free(verifyBuf);

        if (!verifyOk) {
            log('Verification failed; the flash does not match the image.', 'error');
            hideProgress();
            setState('error');
            return;
        }
        log('Verify: OK - data matches');

        showProgress(100, 'Write complete');
        log('Firmware written successfully!');
        setTimeout(hideProgress, 1500);
        setState('done');
    } catch (e) {
        log('Write error: ' + e.message, 'error');
        console.error(e);
        hideProgress();
        setState('error');
    }
}

/* ------------------------------------------------------------------ */
/*  Erase Flash                                                        */
/* ------------------------------------------------------------------ */

async function doErase() {
    if (!scribaReady || flashSize <= 0) return;

    if (!confirm('Erase the entire flash chip? This cannot be undone.')) return;

    setState('erasing');
    log('Erasing entire flash (' + formatSize(flashSize) + ')...');

    try {
        showProgress(0, 'Erasing entire chip (BE command)...');

        var eraseStart = Date.now();
        var result = await wasmCall('scriba_erase_flash', 'number',
            ['number', 'number'],
            [0, flashSize]);
        var eraseSec = (Date.now() - eraseStart) / 1000;

        if (result !== 0) {
            log('Full chip erase failed: error ' + result, 'error');
            hideProgress();
            setState('error');
            return;
        }

        /* A chip that did not take WREN returns from BE at once; the C side
         * checks and retries WEL once, and this catches what is left. */
        if (eraseSec < 3) {
            log('WARNING: Erase completed in ' + eraseSec.toFixed(1) +
                's which is too fast for this chip. The command may not have been accepted.' +
                ' Try re-seating the flash chip and reloading the page.', 'error');
            hideProgress();
            setState('error');
            return;
        }

        showProgress(100, 'Verifying erase...');
        var verifyLen = 65536;
        var verifyPtr = Module._malloc(verifyLen);
        if (verifyPtr) {
            var readResult = await wasmCall('scriba_read_flash', 'number',
                ['number', 'number', 'number'],
                [verifyPtr, 0, verifyLen]);
            if (readResult >= 0) {
                var allFF = true;
                var firstNonFF = -1;
                for (var i = 0; i < verifyLen; i++) {
                    if (Module.HEAPU8[verifyPtr + i] !== 0xFF) {
                        allFF = false;
                        if (firstNonFF < 0) firstNonFF = i;
                    }
                }
                if (allFF) {
                    log('Erase verified: first 64 KB are all 0xFF', 'success');
                } else {
                    log('Erase FAILED: byte ' + firstNonFF + ' is 0x' + Module.HEAPU8[verifyPtr + firstNonFF].toString(16) + ' (expected 0xFF)', 'error');
                    var hex = '';
                    for (var i = 0; i < 32; i++) hex += ('0' + Module.HEAPU8[verifyPtr + i].toString(16)).slice(-2) + ' ';
                    log('First 32 bytes: ' + hex.trim(), 'warn');
                }
            } else {
                log('Post-erase read failed', 'warn');
            }
            Module._free(verifyPtr);
        }

        showProgress(100, 'Erase complete');
        log('Flash erased successfully');
        setTimeout(hideProgress, 1500);
        setState('done');
    } catch (e) {
        log('Erase error: ' + e.message, 'error');
        console.error(e);
        hideProgress();
        setState('error');
    }
}

/* ------------------------------------------------------------------ */
/*  Settings: USB or a thingino backpack                               */
/* ------------------------------------------------------------------ */

/* The header badge, and the Connect button, follow the programmer chosen. */
function applyBackend() {
    var bp = backend === 'backpack';
    var ind = document.getElementById('mode-indicator');
    if (ind) ind.textContent = bp ? 'Backpack' : 'USB';
    var btn = document.getElementById('btn-connect');
    if (btn) btn.innerHTML = bp
        ? '<i class="bi bi-hdd-network me-1"></i> Connect Backpack'
        : '<i class="bi bi-usb-symbol me-1"></i> Connect Programmer';
    var note = document.getElementById('connect-note');
    if (note) note.textContent = bp
        ? (backpackHost ? 'thingino backpack at ' + backpackHost : 'Set the backpack\'s address in Settings')
        : 'WebUSB requires Chrome or Edge';
}

function toggleBackpackFields() {
    var on = document.getElementById('backend-backpack').checked;
    document.getElementById('backpack-fields').classList.toggle('d-none', !on);
}

function openSettings() {
    document.getElementById('backend-' + backend).checked = true;
    document.getElementById('backend-usb').disabled = !hasWebUsb;
    document.getElementById('backpack-host').value = backpackHost;
    toggleBackpackFields();
    document.getElementById('settings-overlay').classList.remove('d-none');
    document.getElementById(backend === 'backpack' ? 'backpack-host' : 'backend-usb').focus();
}

function closeSettings() {
    var overlay = document.getElementById('settings-overlay');
    if (overlay.classList.contains('d-none')) return;
    overlay.classList.add('d-none');
    document.getElementById('btn-settings').focus();
}

/* "http://thingino-backpack.local/" and the like, as an address. */
function cleanHost(text) {
    return text.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
}

/* A change of programmer drops the one connected: the next Connect uses the new. */
async function saveSettings() {
    var was = backend + ' ' + backpackHost;
    backend = document.getElementById('backend-backpack').checked ? 'backpack' : 'usb';
    backpackHost = cleanHost(document.getElementById('backpack-host').value);
    saveSetting('scriba_backend', backend);
    saveSetting('scriba_backpack_host', backpackHost);
    closeSettings();
    applyBackend();
    if (was === backend + ' ' + backpackHost) return;
    log('Programmer: ' + (backend === 'backpack' ? 'thingino backpack at ' + (backpackHost || '(no address)') : 'USB'));
    if (currentState !== 'idle' && scribaReady) {
        /* Through wasmCall: a backpack's shutdown is a request, which waits.
         * Busy while it does, so no operation starts against the old one. */
        setState('disconnecting');
        try { await wasmCall('scriba_shutdown', null, [], []); } catch (e) { /* none connected */ }
    }
    document.getElementById('chip-info').classList.add('d-none');
    document.getElementById('chip-disconnected').classList.remove('d-none');
    showCh347Controls(false);
    setState('idle');
}

/* ------------------------------------------------------------------ */
/*  Init                                                               */
/* ------------------------------------------------------------------ */

Object.assign(window, {
    connectDevice, readChipId, selectFirmware, firmwareSelected,
    doRead, doWrite, doErase, saveLog,
    openSettings, closeSettings, saveSettings, toggleBackpackFields
});

document.addEventListener('keydown', function(e) { if (e.key === 'Escape') closeSettings(); });

(function() {
    /* A backpack needs only fetch, so the page still runs: USB is what is missing. */
    if (!hasWebUsb)
        document.getElementById('browser-warning').classList.remove('d-none');

    if (hasWebUsb) navigator.usb.addEventListener('connect', function(e) {
        console.log('USB device connected: VID=0x' + e.device.vendorId.toString(16) +
            ' PID=0x' + e.device.productId.toString(16));
    });
    if (hasWebUsb) navigator.usb.addEventListener('disconnect', function(e) {
        console.log('USB device disconnected');
        wasmBusy = false;
        showCh347Controls(false);
    });

    applyBackend();
    setState('idle');
    initModule();
})();
