// ============================================================================
// lib/md5.js —— 纯 JS MD5（BGI 的 ClearScript 引擎不提供 node crypto）
//
// 只用于米游社 DS 签名：md5("salt=..&t=..&r=..&b=..&q=..")
// 输入一律走 UTF-8 编码，输出小写 32 位 hex。
// 没有用到的能力（HMAC、增量 update）不实现，减少出错面。
// ============================================================================

var MD5 = (function () {
    function safeAdd(x, y) {
        var lsw = (x & 0xffff) + (y & 0xffff);
        var msw = (x >> 16) + (y >> 16) + (lsw >> 16);
        return (msw << 16) | (lsw & 0xffff);
    }
    function rol(num, cnt) { return (num << cnt) | (num >>> (32 - cnt)); }
    function cmn(q, a, b, x, s, t) { return safeAdd(rol(safeAdd(safeAdd(a, q), safeAdd(x, t)), s), b); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }

    // 字符串 → UTF-8 字节数组。注意 \uD800-\uDFFF 的代理对要合成 4 字节。
    function utf8Bytes(str) {
        var out = [], i, c, c2;
        for (i = 0; i < str.length; i++) {
            c = str.charCodeAt(i);
            if (c < 0x80) { out.push(c); }
            else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
            else if (c >= 0xd800 && c <= 0xdbff) {
                c2 = str.charCodeAt(i + 1);
                if (c2 >= 0xdc00 && c2 <= 0xdfff) {
                    var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                    out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
                    i++;
                } else { out.push(0xef, 0xbf, 0xbd); } // 孤立代理 → U+FFFD
            }
            else if (c >= 0xdc00 && c <= 0xdfff) { out.push(0xef, 0xbf, 0xbd); }
            else { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
        }
        return out;
    }

    function toHex(bytes) {
        var s = '', i;
        for (i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        return s;
    }

    return function md5(str) {
        var bytes = utf8Bytes(String(str));
        var len = bytes.length;
        var bitLen = len * 8;

        // 补位：0x80 + 0x00... 直到长度 ≡ 56 (mod 64)，再附 8 字节小端位长
        var padded = bytes.slice();
        padded.push(0x80);
        while (padded.length % 64 !== 56) padded.push(0);
        // 位长用 64 位小端表示；JS 数字精度只到 2^53，但字符串长度远达不到，高 32 位保守填 0
        var hi = Math.floor(bitLen / 0x100000000);
        var lo = bitLen >>> 0;
        padded.push(lo & 0xff, (lo >>> 8) & 0xff, (lo >>> 16) & 0xff, (lo >>> 24) & 0xff);
        padded.push(hi & 0xff, (hi >>> 8) & 0xff, (hi >>> 16) & 0xff, (hi >>> 24) & 0xff);

        var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;

        for (var off = 0; off < padded.length; off += 64) {
            var M = [], j;
            for (j = 0; j < 16; j++) {
                M[j] = padded[off + j * 4] | (padded[off + j * 4 + 1] << 8) |
                       (padded[off + j * 4 + 2] << 16) | (padded[off + j * 4 + 3] << 24);
            }
            var a = a0, b = b0, c = c0, d = d0;

            a = ff(a, b, c, d, M[0], 7, -680876936);
            d = ff(d, a, b, c, M[1], 12, -389564586);
            c = ff(c, d, a, b, M[2], 17, 606105819);
            b = ff(b, c, d, a, M[3], 22, -1044525330);
            a = ff(a, b, c, d, M[4], 7, -176418897);
            d = ff(d, a, b, c, M[5], 12, 1200080426);
            c = ff(c, d, a, b, M[6], 17, -1473231341);
            b = ff(b, c, d, a, M[7], 22, -45705983);
            a = ff(a, b, c, d, M[8], 7, 1770035416);
            d = ff(d, a, b, c, M[9], 12, -1958414417);
            c = ff(c, d, a, b, M[10], 17, -42063);
            b = ff(b, c, d, a, M[11], 22, -1990404162);
            a = ff(a, b, c, d, M[12], 7, 1804603682);
            d = ff(d, a, b, c, M[13], 12, -40341101);
            c = ff(c, d, a, b, M[14], 17, -1502002290);
            b = ff(b, c, d, a, M[15], 22, 1236535329);

            a = gg(a, b, c, d, M[1], 5, -165796510);
            d = gg(d, a, b, c, M[6], 9, -1069501632);
            c = gg(c, d, a, b, M[11], 14, 643717713);
            b = gg(b, c, d, a, M[0], 20, -373897302);
            a = gg(a, b, c, d, M[5], 5, -701558691);
            d = gg(d, a, b, c, M[10], 9, 38016083);
            c = gg(c, d, a, b, M[15], 14, -660478335);
            b = gg(b, c, d, a, M[4], 20, -405537848);
            a = gg(a, b, c, d, M[9], 5, 568446438);
            d = gg(d, a, b, c, M[14], 9, -1019803690);
            c = gg(c, d, a, b, M[3], 14, -187363961);
            b = gg(b, c, d, a, M[8], 20, 1163531501);
            a = gg(a, b, c, d, M[13], 5, -1444681467);
            d = gg(d, a, b, c, M[2], 9, -51403784);
            c = gg(c, d, a, b, M[7], 14, 1735328473);
            b = gg(b, c, d, a, M[12], 20, -1926607734);

            a = hh(a, b, c, d, M[5], 4, -378558);
            d = hh(d, a, b, c, M[8], 11, -2022574463);
            c = hh(c, d, a, b, M[11], 16, 1839030562);
            b = hh(b, c, d, a, M[14], 23, -35309556);
            a = hh(a, b, c, d, M[1], 4, -1530992060);
            d = hh(d, a, b, c, M[4], 11, 1272893353);
            c = hh(c, d, a, b, M[7], 16, -155497632);
            b = hh(b, c, d, a, M[10], 23, -1094730640);
            a = hh(a, b, c, d, M[13], 4, 681279174);
            d = hh(d, a, b, c, M[0], 11, -358537222);
            c = hh(c, d, a, b, M[3], 16, -722521979);
            b = hh(b, c, d, a, M[6], 23, 76029189);
            a = hh(a, b, c, d, M[9], 4, -640364487);
            d = hh(d, a, b, c, M[12], 11, -421815835);
            c = hh(c, d, a, b, M[15], 16, 530742520);
            b = hh(b, c, d, a, M[2], 23, -995338651);

            a = ii(a, b, c, d, M[0], 6, -198630844);
            d = ii(d, a, b, c, M[7], 10, 1126891415);
            c = ii(c, d, a, b, M[14], 15, -1416354905);
            b = ii(b, c, d, a, M[5], 21, -57434055);
            a = ii(a, b, c, d, M[12], 6, 1700485571);
            d = ii(d, a, b, c, M[3], 10, -1894986606);
            c = ii(c, d, a, b, M[10], 15, -1051523);
            b = ii(b, c, d, a, M[1], 21, -2054922799);
            a = ii(a, b, c, d, M[8], 6, 1873313359);
            d = ii(d, a, b, c, M[15], 10, -30611744);
            c = ii(c, d, a, b, M[6], 15, -1560198380);
            b = ii(b, c, d, a, M[13], 21, 1309151649);
            a = ii(a, b, c, d, M[4], 6, -145523070);
            d = ii(d, a, b, c, M[11], 10, -1120210379);
            c = ii(c, d, a, b, M[2], 15, 718787259);
            b = ii(b, c, d, a, M[9], 21, -343485551);

            a0 = safeAdd(a0, a); b0 = safeAdd(b0, b); c0 = safeAdd(c0, c); d0 = safeAdd(d0, d);
        }

        function wordLE(v) {
            return [(v & 0xff), (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
        }
        return toHex(wordLE(a0).concat(wordLE(b0), wordLE(c0), wordLE(d0)));
    };
})();

export default MD5;
export { MD5 };
