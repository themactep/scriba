/*
 * web/src/serprog-http.js: serprog to a thingino backpack, over HTTP.
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * A browser cannot open a socket to a serprog programmer, but it can POST to a
 * backpack's /api/spi: the body is serprog commands, the response their answers.
 * The page is on HTTPS and the backpack on plain HTTP on the local network, which
 * Chrome allows only for a fetch marked targetAddressSpace 'local' (Local Network
 * Access): it asks the viewer once.
 */
mergeInto(LibraryManager.library, {
    serprog_http_exchange__async: true,
    serprog_http_exchange: function(url_ptr, out_ptr, out_len, in_ptr, in_cap, err_ptr, err_cap) {
        return Asyncify.handleAsync(async function() {
            var url = UTF8ToString(url_ptr);
            var host = url.replace(/^http:\/\//, '').replace(/\/api\/spi.*$/, '');
            var fail = function(msg) { stringToUTF8(msg, err_ptr, err_cap); return -1; };
            var body = HEAPU8.slice(out_ptr, out_ptr + out_len);
            var resp;
            try {
                resp = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: body,
                    cache: 'no-store',
                    targetAddressSpace: 'local',
                });
            } catch (e) {
                return fail('cannot reach the backpack at ' + host +
                    ': check the address, and allow the local network access Chrome asks for');
            }
            if (!resp.ok) {
                /* The backpack says why: busy with flashrom or scriba, the camera
                 * cannot be parked, or this page may not use it. */
                var why = '';
                try { why = (await resp.json()).error || ''; } catch (e) { /* not JSON */ }
                return fail('the backpack at ' + host + ' answered ' + resp.status + (why ? ': ' + why : ''));
            }
            var answer;
            try {
                answer = new Uint8Array(await resp.arrayBuffer());
            } catch (e) {
                return fail('the connection to the backpack broke: ' + e.message);
            }
            if (answer.length > in_cap)
                return fail('the backpack answered more than expected');
            HEAPU8.set(answer, in_ptr);
            return answer.length;
        });
    },
});
