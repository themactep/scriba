/*
 * web/src/serprog-http.js: serprog to a thingino backpack, over HTTP.
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * A browser cannot open a socket to a serprog programmer, but it can POST to a
 * backpack's /api/spi: the body is serprog commands, the response their answers.
 * The page is on HTTPS and the backpack on plain HTTP on the local network, which
 * Chrome allows only for a fetch marked targetAddressSpace 'local' (Local Network
 * Access): it asks the viewer once.
 *
 * No Content-Type: the backpack does not need one, and without it the request is
 * a simple one, which needs no CORS preflight.
 */
mergeInto(LibraryManager.library, {
    /* Hosts that have answered once. Until one has, the request may be waiting on
     * Chrome's local network prompt, so it gets longer. */
    $serprogAnswered: {},
    serprog_http_exchange__deps: ['$serprogAnswered'],
    serprog_http_exchange__async: true,
    serprog_http_exchange: function(url_ptr, out_ptr, out_len, in_ptr, in_cap, err_ptr, err_cap) {
        return Asyncify.handleAsync(async function() {
            var url = UTF8ToString(url_ptr);
            var host = url.replace(/^http:\/\//, '').replace(/\/api\/spi.*$/, '');
            var fail = function(msg) { stringToUTF8(msg, err_ptr, err_cap); return -1; };
            var body = HEAPU8.slice(out_ptr, out_ptr + out_len);
            var resp, answer;
            var seconds = serprogAnswered[host] ? 60 : 120;
            var abort = new AbortController();
            var timer = setTimeout(function() { abort.abort(); }, seconds * 1000);
            try {
                try {
                    resp = await fetch(url, {
                        method: 'POST',
                        body: body,
                        cache: 'no-store',
                        targetAddressSpace: 'local',
                        signal: abort.signal,
                    });
                } catch (e) {
                    if (abort.signal.aborted)
                        return fail('the backpack at ' + host + ' did not answer within ' + seconds + ' s');
                    return fail('cannot reach the backpack at ' + host +
                        ': check the address, and allow the local network access Chrome asks for');
                }
                serprogAnswered[host] = true;
                if (!resp.ok) {
                    /* The backpack says why: busy with flashrom or scriba, the camera
                     * cannot be parked, or this page may not use it. */
                    var why = '';
                    try { why = (await resp.json()).error || ''; } catch (e) { /* not JSON */ }
                    return fail('the backpack at ' + host + ' answered ' + resp.status + (why ? ': ' + why : ''));
                }
                var declared = resp.headers && resp.headers.get('content-length');
                if (declared !== null && declared !== undefined &&
                    parseInt(declared, 10) > in_cap)
                    return fail('the backpack answered more than expected');
                try {
                    if (resp.body && resp.body.getReader) {
                        /* Read it bounded: never hold more than the caller's cap. */
                        var reader = resp.body.getReader(), chunks = [], total = 0;
                        for (;;) {
                            var part = await reader.read();
                            if (part.done) break;
                            total += part.value.length;
                            if (total > in_cap) {
                                try { await reader.cancel(); } catch (e) { /* gone */ }
                                return fail('the backpack answered more than expected');
                            }
                            chunks.push(part.value);
                        }
                        answer = new Uint8Array(total);
                        var at = 0;
                        for (var i = 0; i < chunks.length; i++) {
                            answer.set(chunks[i], at);
                            at += chunks[i].length;
                        }
                    } else {
                        answer = new Uint8Array(await resp.arrayBuffer());
                    }
                } catch (e) {
                    if (abort.signal.aborted)
                        return fail('the backpack at ' + host + ' stopped answering for ' + seconds + ' s');
                    return fail('the connection to the backpack broke: ' + e.message);
                }
            } finally {
                clearTimeout(timer);
            }
            if (answer.length > in_cap)
                return fail('the backpack answered more than expected');
            HEAPU8.set(answer, in_ptr);
            return answer.length;
        });
    },
});
