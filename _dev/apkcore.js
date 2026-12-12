/* ============================================================
 * APKCore  -  零依赖纯前端 APK 静态分析引擎
 * 作者: Hex / WorkBuddy
 * 功能: ZIP/DEFLATE 解压、AXML 解析、加固识别、文件统计、URL 深度提取
 * 所有解析均在本地内存完成，不上传任何数据
 * ============================================================ */
(function (global) {
'use strict';

/* ---------------- 通用工具 ---------------- */
function u16(dv, p) { return dv.getUint16(p, true); }
function u32(dv, p) { return dv.getUint32(p, true); }
function bytesToLatinFast(b) {
  var parts = [], CH = 8192;
  for (var i = 0; i < b.length; i += CH) {
    var sub = b.subarray(i, Math.min(i + CH, b.length));
    parts.push(String.fromCharCode.apply(null, sub));
  }
  return parts.join('');
}
function bytesToUtf16LE(b) {
  var parts = [], CH = 4096;
  for (var i = 0; i + 1 < b.length; i += CH * 2) {
    var end = Math.min(i + CH * 2, b.length - (b.length % 2));
    var arr = new Array((end - i) / 2);
    for (var j = 0, k = i; k < end; j++, k += 2) arr[j] = b[k] | (b[k + 1] << 8);
    parts.push(String.fromCharCode.apply(null, arr));
  }
  return parts.join('');
}
function decodeUtf8(b) {
  try { return new TextDecoder('utf-8').decode(b); }
  catch (e) { return bytesToLatinFast(b); }
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(2) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function extOf(name) {
  var b = name.split('/').pop();
  var i = b.lastIndexOf('.');
  if (i <= 0) return '(无扩展名)';
  return b.slice(i + 1).toLowerCase();
}
function nextTick() { return new Promise(function (r) { setTimeout(r, 0); }); }

/* CRC32 */
var CRC_TABLE = null;
function crc32(b) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var c = i;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[i] = c >>> 0;
    }
  }
  var crc = 0xFFFFFFFF;
  for (var j = 0; j < b.length; j++) crc = CRC_TABLE[(crc ^ b[j]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/* ---------------- DEFLATE (raw) 解压 ---------------- */
function inflateRaw(input, expectedSize) {
  var pos = 0, bitBuf = 0, bitCnt = 0;
  function bits(n) {
    while (bitCnt < n) {
      if (pos >= input.length) throw new Error('DEFLATE 数据提前结束');
      bitBuf |= input[pos++] << bitCnt;
      bitCnt += 8;
    }
    var v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n; bitCnt -= n;
    return v;
  }
  var out = new Uint8Array(Math.max(1024, expectedSize || 0));
  var outLen = 0;
  function ensure(extra) {
    if (outLen + extra <= out.length) return;
    var cap = out.length || 1024;
    while (cap < outLen + extra) cap *= 2;
    var no = new Uint8Array(cap);
    no.set(out.subarray(0, outLen));
    out = no;
  }
  function put(byte) { ensure(1); out[outLen++] = byte; }
  function buildHuff(lengths) {
    var max = 0, i;
    for (i = 0; i < lengths.length; i++) if (lengths[i] > max) max = lengths[i];
    var counts = new Int32Array(max + 1);
    for (i = 0; i < lengths.length; i++) counts[lengths[i]]++;
    counts[0] = 0;
    var next = new Int32Array(max + 1), code = 0;
    for (var l = 1; l <= max; l++) { code = (code + counts[l - 1]) << 1; next[l] = code; }
    var table = new Map();
    for (var sym = 0; sym < lengths.length; sym++) {
      var len = lengths[sym];
      if (!len) continue;
      var c = next[len]++;
      var rev = 0;
      for (var j = 0; j < len; j++) rev = (rev << 1) | ((c >>> j) & 1);
      table.set((len << 16) | rev, sym);
    }
    return { max: max, table: table };
  }
  function decode(h) {
    var code = 0;
    for (var len = 1; len <= h.max; len++) {
      code |= bits(1) << (len - 1);
      var s = h.table.get((len << 16) | code);
      if (s !== undefined) return s;
    }
    throw new Error('Huffman 编码错误');
  }
  var LB = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  var LE = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  var DB = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  var DE = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];

  var fixedLit = null, fixedDist = null;
  function fixedTables() {
    if (fixedLit) return;
    var ll = new Uint8Array(288), dl = new Uint8Array(32), i;
    for (i = 0; i <= 143; i++) ll[i] = 8;
    for (i = 144; i <= 255; i++) ll[i] = 9;
    for (i = 256; i <= 279; i++) ll[i] = 7;
    for (i = 280; i <= 287; i++) ll[i] = 8;
    for (i = 0; i < 32; i++) dl[i] = 5;
    fixedLit = buildHuff(ll); fixedDist = buildHuff(dl);
  }
  var CODE_LEN_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  while (true) {
    var final = bits(1), type = bits(2);
    if (type === 0) {
      bitBuf = 0; bitCnt = 0;
      var len = u16le(input, pos), nlen = u16le(input, pos + 2);
      pos += 4;
      if ((len ^ 0xFFFF) !== nlen) throw new Error('DEFLATE stored 块长度校验失败');
      ensure(len);
      out.set(input.subarray(pos, pos + len), outLen);
      outLen += len; pos += len;
    } else if (type === 1 || type === 2) {
      var lit, dist;
      if (type === 1) { fixedTables(); lit = fixedLit; dist = fixedDist; }
      else {
        var hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        var cl = new Uint8Array(19), i;
        for (i = 0; i < hclen; i++) cl[CODE_LEN_ORDER[i]] = bits(3);
        var clh = buildHuff(cl);
        var all = new Uint8Array(hlit + hdist), n = 0;
        while (n < all.length) {
          var sym = decode(clh);
          if (sym < 16) all[n++] = sym;
          else if (sym === 16) { var r = bits(2) + 3, v = all[n - 1]; while (r--) all[n++] = v; }
          else if (sym === 17) { var r2 = bits(3) + 3; while (r2--) all[n++] = 0; }
          else { var r3 = bits(7) + 11; while (r3--) all[n++] = 0; }
        }
        lit = buildHuff(all.subarray(0, hlit));
        dist = buildHuff(all.subarray(hlit));
      }
      while (true) {
        var s = decode(lit);
        if (s < 256) { put(s); continue; }
        if (s === 256) break;
        var li = s - 257;
        if (li >= LB.length) throw new Error('长度码越界');
        var length = LB[li] + bits(LE[li]);
        var ds = decode(dist);
        if (ds >= DB.length) throw new Error('距离码越界');
        var distance = DB[ds] + bits(DE[ds]);
        if (distance > outLen) throw new Error('距离超出输出范围');
        ensure(length);
        var from = outLen - distance;
        for (var q = 0; q < length; q++) out[outLen++] = out[from++];
      }
    } else throw new Error('DEFLATE 保留块类型');
    if (final) break;
  }
  return out.subarray(0, outLen);
}
function u16le(b, p) { return b[p] | (b[p + 1] << 8); }

/* ---------------- ZIP 读取 ---------------- */
function readZip(u8) {
  var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length < 22) throw new Error('文件太小，不是有效 APK/ZIP');
  var min = Math.max(0, u8.length - 22 - 65535), eocd = -1;
  for (var i = u8.length - 22; i >= min; i--) {
    if (u32(dv, i) === 0x06054b50) {
      var clen = u16(dv, i + 20);
      if (i + 22 + clen <= u8.length) { eocd = i; break; }
    }
  }
  if (eocd < 0) throw new Error('未找到 ZIP 结束目录（EOCD），文件可能不是 APK');
  var count = u16(dv, eocd + 10), cdOff = u32(dv, eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff) throw new Error('暂不支持 ZIP64 格式 APK');
  var entries = [], p = cdOff;
  for (var n = 0; n < count; n++) {
    if (p + 46 > u8.length || u32(dv, p) !== 0x02014b50) break;
    var flags = u16(dv, p + 8), method = u16(dv, p + 10);
    var crc = u32(dv, p + 16), csize = u32(dv, p + 20), usize = u32(dv, p + 24);
    var nameLen = u16(dv, p + 28), extraLen = u16(dv, p + 30), cmtLen = u16(dv, p + 32);
    var localOff = u32(dv, p + 42);
    var nameBytes = u8.subarray(p + 46, p + 46 + nameLen);
    var name;
    if (flags & 0x800) name = decodeUtf8(nameBytes);
    else {
      name = decodeUtf8(nameBytes);
      if (name.indexOf('\ufffd') >= 0) name = bytesToLatinFast(nameBytes);
    }
    entries.push({
      name: name, dir: name.charAt(name.length - 1) === '/', method: method,
      crc: crc, compressedSize: csize, size: usize, localOff: localOff,
      flags: flags, extraLen: extraLen
    });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  function read(entry) {
    if (entry.dir) return new Uint8Array(0);
    var lp = entry.localOff;
    if (lp + 30 > u8.length || u32(dv, lp) !== 0x04034b50) throw new Error('局部头损坏: ' + entry.name);
    var nl = u16(dv, lp + 26), el = u16(dv, lp + 28);
    var ds = lp + 30 + nl + el;
    var raw = u8.subarray(ds, ds + entry.compressedSize);
    if (raw.length < entry.compressedSize) throw new Error('数据截断: ' + entry.name);
    if (entry.method === 0) return raw.slice();
    if (entry.method === 8) return inflateRaw(raw, entry.size);
    throw new Error('不支持的压缩算法 ' + entry.method + ': ' + entry.name);
  }
  return { entries: entries, read: read, comment: eocd >= 0 ? decodeUtf8(u8.subarray(eocd + 22, eocd + 22 + u16(dv, eocd + 20))) : '' };
}

/* ---------------- AXML (Android 二进制 XML) 解析 ---------------- */
function decLen8(b, p) { var v = b[p++]; if (v & 0x80) v = ((v & 0x7f) << 8) | b[p++]; return [v, p]; }
function parseStringPool(u8, pos, size) {
  var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  var count = u32(dv, pos + 8), flags = u32(dv, pos + 16), stringsStart = u32(dv, pos + 20);
  var utf8 = !!(flags & 0x100), out = [];
  for (var i = 0; i < count && i < 200000; i++) {
    try {
      var off = pos + stringsStart + u32(dv, pos + 28 + i * 4);
      if (utf8) {
        var r = decLen8(u8, off), q = r[1];
        var r2 = decLen8(u8, q), byteLen = r2[0], q2 = r2[1];
        out.push(decodeUtf8(u8.subarray(q2, q2 + byteLen)));
      } else {
        var l = u16(dv, off), wide = !!(l & 0x8000);
        if (wide) l = ((l & 0x7fff) << 16) | u16(dv, off + 2);
        var st = off + (wide ? 4 : 2), arr = [];
        for (var k = 0; k < l; k++) arr.push(String.fromCharCode(u16(dv, st + k * 2)));
        out.push(arr.join(''));
      }
    } catch (e) { out.push(''); }
  }
  return out;
}
function parseAXML(u8) {
  var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length < 8 || u16(dv, 0) !== 0x0003) throw new Error('不是二进制 AndroidManifest.xml');
  var pos = 8, strings = [], nodes = [], depth = 0;
  while (pos + 8 <= u8.length) {
    var type = u16(dv, pos), size = u32(dv, pos + 4);
    if (size < 8 || pos + size > u8.length) break;
    if (type === 0x0001) strings = parseStringPool(u8, pos, size);
    else if (type === 0x0102) {
      var nameIdx = u32(dv, pos + 20);
      var attrStart = u16(dv, pos + 24), attrSize = u16(dv, pos + 26), attrCount = u16(dv, pos + 28);
      var tag = strings[nameIdx] || '';
      var attrs = {};
      for (var a = 0; a < attrCount && attrSize >= 20; a++) {
        var ap = pos + 16 + attrStart + a * attrSize;
        if (ap + 20 > u8.length) break;
        var key = strings[u32(dv, ap + 4)] || ('attr_' + a);
        var raw = u32(dv, ap + 8), dt = dv.getUint8(ap + 15), data = u32(dv, ap + 16);
        var val = '';
        if (raw !== 0xffffffff && strings[raw] !== undefined) val = strings[raw];
        else if (dt === 0x03 && strings[data] !== undefined) val = strings[data];
        else if (dt === 0x12) val = data ? 'true' : 'false';
        else if (dt === 0x10 || dt === 0x1c) val = String(data);
        else if (dt === 0x11) val = data ? '1' : '0';
        else if (dt === 0x01 || dt === 0x02) val = '@0x' + data.toString(16);
        else if (data !== 0xffffffff) val = String(data);
        if (key.indexOf(':') >= 0) key = key.split(':').pop();
        attrs[key] = val;
      }
      nodes.push({ tag: tag, attrs: attrs, depth: depth });
      depth++;
    } else if (type === 0x0103) depth = Math.max(0, depth - 1);
    pos += size;
  }
  return { strings: strings, nodes: nodes };
}
function manifestFromAXML(u8) {
  var ax = parseAXML(u8);
  var m = null, app = null;
  for (var i = 0; i < ax.nodes.length; i++) {
    if (ax.nodes[i].tag === 'manifest' && !m) m = ax.nodes[i];
    if (ax.nodes[i].tag === 'application' && !app) app = ax.nodes[i];
  }
  if (!m) throw new Error('未找到 manifest 节点');
  var comps = { activity: [], service: [], receiver: [], provider: [] };
  Object.keys(comps).forEach(function (k) {
    ax.nodes.forEach(function (n) { if (n.tag === k || n.tag === k + '-alias') comps[k].push(n.attrs.name || '(未命名)'); });
  });
  var perms = [];
  ax.nodes.forEach(function (n) { if (n.tag === 'uses-permission' || n.tag === 'uses-permission-sdk-23') perms.push(n.attrs.name); });
  var features = [];
  ax.nodes.forEach(function (n) { if (n.tag === 'uses-feature') features.push(n.attrs.name); });
  return {
    binary: true,
    package: m.attrs.package || '',
    versionName: m.attrs.versionName || '',
    versionCode: m.attrs.versionCode || '',
    minSdk: m.attrs.minSdkVersion || '',
    targetSdk: m.attrs.targetSdkVersion || '',
    compileSdk: m.attrs.compileSdkVersion || '',
    label: (app && app.attrs.label) || '',
    debuggable: !!(app && app.attrs.debuggable === 'true'),
    allowBackup: !(app && app.attrs.allowBackup === 'false'),
    permissions: perms.filter(Boolean),
    features: features.filter(Boolean),
    components: comps,
    nodeCount: ax.nodes.length,
    stringCount: ax.strings.length
  };
}
function manifestFromText(u8) {
  var t = decodeUtf8(u8);
  function grab(attr) { var m = t.match(new RegExp(attr + '\\s*=\\s*"([^"]*)"')); return m ? m[1] : ''; }
  var comps = { activity: [], service: [], receiver: [], provider: [] };
  Object.keys(comps).forEach(function (k) {
    var re = new RegExp('<' + k + '[^>]*android:name\\s*=\\s*"([^"]*)"', 'gi'), m;
    while ((m = re.exec(t))) comps[k].push(m[1]);
  });
  var perms = [], re2 = /<uses-permission[^>]*android:name\s*=\s*"([^"]*)"/gi, m2;
  while ((m2 = re2.exec(t))) perms.push(m2[1]);
  return {
    binary: false, package: grab('package'), versionName: grab('android:versionName'),
    versionCode: grab('android:versionCode'), minSdk: grab('android:minSdkVersion'),
    targetSdk: grab('android:targetSdkVersion'), compileSdk: '', label: grab('android:label'),
    debuggable: /android:debuggable\s*=\s*"true"/.test(t), allowBackup: !/android:allowBackup\s*=\s*"false"/.test(t),
    permissions: perms, features: [], components: comps, nodeCount: 0, stringCount: 0
  };
}

/* ---------------- DEX 摘要 ---------------- */
function parseDex(b) {
  if (b.length < 0x70) return null;
  var s = bytesToLatinFast(b.subarray(0, 8));
  if (s.slice(0, 3) !== 'dex') return null;
  var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return {
    version: s.slice(4, 7),
    stringIds: u32(dv, 0x38), typeIds: u32(dv, 0x40), protoIds: u32(dv, 0x48),
    fieldIds: u32(dv, 0x50), methodIds: u32(dv, 0x58), classDefs: u32(dv, 0x60)
  };
}

/* ---------------- 加固特征库 ---------------- */
var PACKER_RULES = [
  { name: '360 加固（Qihoo 360）', pat: /libjiagu|libqprotect|com\/qihoo\/util|com\/qihoo\/360|jiagu\.(so|dat)/i },
  { name: '梆梆加固（Bangcle）', pat: /libsecexe|libsecmain|com\/secneo|bangcle|libbangcle/i },
  { name: '爱加密（iJiami）', pat: /libexec(main)?\.so|com\/ijiami|ijiami|libexec\.so/i },
  { name: '腾讯乐固（Legu）', pat: /libshella|libshellx|libshell\.so|com\/tencent\/stubshell|tencent\/legu|libmix\.so/i },
  { name: '网易易盾（Yidun）', pat: /libnesec|com\/netease\/nis|nesec/i },
  { name: '百度加固', pat: /libbaiduprotect|com\/baidu\/protect|baiduprotect/i },
  { name: '阿里聚安全（Alibaba）', pat: /libmobisec|com\/ali\/mobisec|libaliclasses|aliprotect/i },
  { name: 'DexProtector', pat: /libdp\.so|dexprotector|com\/dexprotector/i },
  { name: 'DexGuard（GuardSquare）', pat: /libdexguard|dexguard/i },
  { name: '顶象加固', pat: /libdxsec|dingxiang|libdingxiang/i },
  { name: '娜迦加固', pat: /libnaga|com\.naga|libnagasec/i },
  { name: '几维加固', pat: /libkewei|libkwsec/i },
  { name: '通付盾', pat: /libtfs|com\/tfsec/i },
  { name: '盛大/ largesec', pat: /liblargesec|snda\/sec/i }
];

/* ---------------- URL 提取 ---------------- */
var URL_RE = /(?:https?|ftp|wss?):\/\/[A-Za-z0-9\u0080-\uFFFF\u00A1-\uFFFF](?:[A-Za-z0-9\u0080-\uFFFF\-._~%!$&'()*+,;=:@/?#\[\]])*/g;
var WWW_RE = /(?:^|[^\w@])(www\.[A-Za-z0-9][A-Za-z0-9\-.]*\.[A-Za-z]{2,}(?:[^\s"'<>\u0000-\u001F]{0,180}))/g;
var COMMON_HOSTS = /^(schemas\.android\.com|www\.w3\.org|android\.com|developer\.android\.com|source\.android\.com|commons\.apache\.org|www\.apache\.org|maven\.org|repo1\.maven\.org|jcenter\.bintray\.com|github\.com|raw\.githubusercontent\.com|cdn\.jsdelivr\.net|ajax\.googleapis\.com|fonts\.googleapis\.com|www\.googleapis\.com|www\.json\.org|xmlpull\.org|www\.bouncycastle\.org|www\.sqlite\.org|www\.gnu\.org|opensource\.org|www\.ietf\.org|localhost|127\.0\.0\.1|0\.0\.0\.0)/i;
function cleanUrl(u) {
  u = u.replace(/[)\]}>'",.;!?\\\x00-\x1F]+$/, '');
  if (/[。；，]$/.test(u)) u = u.slice(0, -1);
  return u;
}
function urlRecord(url, source, map, opts) {
  url = cleanUrl(url);
  if (url.length < 8) return;
  var host = '', scheme = '';
  var m = url.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^\/:?#\\]+)/);
  if (m) { scheme = m[1].toLowerCase(); host = m[2].toLowerCase(); }
  else { scheme = 'www'; host = url.toLowerCase(); }
  if (!host || host.length < 4) return;
  if (opts.filterCommon && COMMON_HOSTS.test(host)) return;
  if (opts.minLen && url.length < opts.minLen) return;
  var rec = map.get(url);
  if (!rec) {
    rec = { url: url, host: host, scheme: scheme, count: 0, files: [], tags: [] };
    map.set(url, rec);
  }
  rec.count++;
  if (rec.files.length < 20 && rec.files.indexOf(source) < 0) rec.files.push(source);
}
function scanUrls(text, source, map, opts) {
  if (!text || text.length < 6) return;
  var m;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(text))) urlRecord(m[0], source, map, opts);
  if (opts.includeWww) {
    WWW_RE.lastIndex = 0;
    while ((m = WWW_RE.exec(text))) {
      var v = m[1];
      var st = m.index + m[0].indexOf(v);
      var prev = st > 0 ? text.charAt(st - 1) : '';
      if (/[\w\/:.\-@]/.test(prev)) continue;   /* 已在 http(s):// 中，避免重复 */
      urlRecord('http://' + v, source, map, opts);
    }
  }
  /* DEX / JSON 中常见的转义斜杠形式 */
  if (text.indexOf(':\\/\\/') >= 0) {
    var esc = /((?:https?|ftp|wss?)):\\\/\\\/([^\s"'<>\\]{4,300})/g;
    while ((m = esc.exec(text))) urlRecord(m[1] + '://' + m[2], source, map, opts);
  }
}
function tagUrls(list) {
  list.forEach(function (r) {
    var u = r.url.toLowerCase();
    if (/^(\d{1,3}\.){3}\d{1,3}/.test(r.host)) r.tags.push('IP直连');
    if (/\/(api|v\d|gateway|service|rest|openapi)(\/|$)/.test(u) || /\.(php|aspx?|jsp|do|json)(\?|$)/.test(u)) r.tags.push('疑似接口');
    if (/(pay|payment|order|trade|alipay|weixin|wxpay)/.test(u)) r.tags.push('支付相关');
    if (/(ad|adv|analytics|track|stat|umeng|bugly|friends|mob|tap|chartboost|admob)/.test(r.host)) r.tags.push('统计/广告');
    if (/(cdn|static|img|image|pic|res|oss|cdnjs|qiniu|aliyun|myqcloud)/.test(r.host)) r.tags.push('CDN/静态资源');
    if (/wss?:/.test(u)) r.tags.push('长连接');
  });
}

/* ---------------- 主分析流程 ---------------- */
async function analyze(buffer, options, onProgress) {
  options = options || {};
  onProgress = onProgress || function () {};
  var opts = {
    includeWww: options.includeWww !== false,
    filterCommon: !!options.filterCommon,
    deepScan: options.deepScan !== false,
    utf16Scan: options.utf16Scan !== false,
    maxFileScan: options.maxFileScan || 80 * 1024 * 1024
  };
  var u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  onProgress({ pct: 5, phase: '读取 ZIP 目录结构' });
  var zip = readZip(u8);
  var entries = zip.entries;
  if (!entries.length) throw new Error('APK 中没有找到任何文件条目');

  var manifest = null, manifestError = '';
  var manEntry = entries.filter(function (e) { return e.name === 'AndroidManifest.xml'; })[0];
  if (manEntry) {
    onProgress({ pct: 12, phase: '解析 AndroidManifest.xml' });
    try {
      var mb = zip.read(manEntry);
      manifest = manifestFromAXML(mb);
    } catch (e) {
      try { manifest = manifestFromText(manEntry); }
      catch (e2) { manifestError = e.message; }
    }
  } else manifestError = '未找到 AndroidManifest.xml';
  if (!manifest) {
    manifest = { binary: false, package: '', versionName: '', versionCode: '', minSdk: '', targetSdk: '',
      compileSdk: '', label: '', debuggable: false, allowBackup: true, permissions: [], features: [],
      components: { activity: [], service: [], receiver: [], provider: [] }, nodeCount: 0, stringCount: 0 };
  }

  onProgress({ pct: 20, phase: '扫描 ' + entries.length + ' 个文件条目' });
  var urlMap = new Map();
  var files = [], packerHits = [], dexList = [], sigFiles = [], extStat = {}, dirStat = {};
  var totalRaw = 0, totalZip = 0, crcFail = 0, scanned = 0, skipped = 0;
  var allNames = entries.map(function (e) { return e.name; }).join('\n');
  PACKER_RULES.forEach(function (r) {
    var hit = allNames.match(new RegExp(r.pat.source, 'i'));
    if (hit) {
      var evidence = [];
      entries.forEach(function (e) { if (r.pat.test(e.name) && evidence.length < 6) evidence.push(e.name); });
      packerHits.push({ name: r.name, evidence: evidence, confidence: '高' });
    }
  });

  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    totalRaw += e.size; totalZip += e.compressedSize;
    var ext = e.dir ? '(目录)' : extOf(e.name);
    if (!extStat[ext]) extStat[ext] = { count: 0, size: 0 };
    extStat[ext].count++; extStat[ext].size += e.size;
    var top = e.name.split('/')[0] || '(根目录)';
    if (!dirStat[top]) dirStat[top] = { count: 0, size: 0 };
    dirStat[top].count++; dirStat[top].size += e.size;
    if (/^META-INF\/.*\.(RSA|DSA|EC|SF|MF)$/i.test(e.name)) sigFiles.push(e.name);

    if (e.dir) { files.push({ name: e.name, dir: true, size: 0, compressedSize: 0, method: '目录' }); continue; }

    var data = null, err = '';
    try { data = zip.read(e); }
    catch (ex) { err = ex.message; skipped++; }
    var info = {
      name: e.name, dir: false, size: e.size, compressedSize: e.compressedSize,
      method: e.method === 0 ? '存储' : (e.method === 8 ? 'Deflate' : '算法' + e.method),
      ext: ext, crcOk: null, error: err, ratio: e.size ? (e.compressedSize / e.size) : 0
    };
    if (data) {
      info.crcOk = (crc32(data) === e.crc);
      if (!info.crcOk) crcFail++;
      if (/\.dex$/i.test(e.name)) {
        var d = parseDex(data);
        if (d) { d.name = e.name; dexList.push(d); info.dex = d; }
      }
      if (opts.deepScan && !err && data.length <= opts.maxFileScan) {
        var latin = bytesToLatinFast(data);
        scanUrls(latin, e.name, urlMap, opts);
        if (opts.utf16Scan) {
          var u16t = bytesToUtf16LE(data);
          if (u16t.length > 12) scanUrls(u16t, e.name + ' (UTF-16)', urlMap, opts);
        }
        scanned++;
      } else if (opts.deepScan) skipped++;
    }
    files.push(info);
    if (i % 8 === 0) {
      onProgress({ pct: 20 + Math.round(55 * i / entries.length), phase: '扫描文件 ' + (i + 1) + '/' + entries.length + '：' + e.name.slice(0, 46) });
      await nextTick();
    }
  }

  /* 通用可疑特征：DEX 极小但存在加密 so / dat */
  var dexTotal = dexList.reduce(function (a, d) { return a + (files.filter(function (f) { return f.name === d.name; })[0] || { size: 0 }).size; }, 0);
  var suspiciousAssets = entries.filter(function (e) { return /^assets\//i.test(e.name) && /\.(dat|bin|enc|pak|zip|db)$/i.test(e.name) && e.size > 51200; });
  if (dexTotal > 0 && dexTotal < 80000 && suspiciousAssets.length) {
    packerHits.push({ name: '疑似资源加密/动态加载', evidence: suspiciousAssets.slice(0, 6).map(function (e) { return e.name; }), confidence: '中' });
  }

  onProgress({ pct: 80, phase: '汇总统计与域名归类' });
  var urls = Array.from(urlMap.values()).sort(function (a, b) { return b.count - a.count || a.url.localeCompare(b.url); });
  tagUrls(urls);
  var hostStat = {};
  urls.forEach(function (r) {
    if (!hostStat[r.host]) hostStat[r.host] = { host: r.host, count: 0, urls: 0 };
    hostStat[r.host].count += r.count; hostStat[r.host].urls++;
  });
  var hosts = Object.keys(hostStat).map(function (k) { return hostStat[k]; }).sort(function (a, b) { return b.count - a.count; });

  var extList = Object.keys(extStat).map(function (k) { return { ext: k, count: extStat[k].count, size: extStat[k].size }; }).sort(function (a, b) { return b.count - a.count; });
  var dirList = Object.keys(dirStat).map(function (k) { return { dir: k, count: dirStat[k].count, size: dirStat[k].size }; }).sort(function (a, b) { return b.size - a.size; });

  var result = {
    meta: {
      fileName: options.fileName || '', fileSize: u8.length, analyzedAt: new Date().toISOString(),
      engine: 'APKCore 1.0 / 纯本地解析', entryCount: entries.length,
      zipComment: zip.comment, hasManifest: !!manEntry, manifestError: manifestError
    },
    manifest: manifest,
    packers: packerHits,
    files: files,
    dex: dexList,
    signatures: sigFiles,
    urls: urls,
    hosts: hosts,
    stats: {
      totalRaw: totalRaw, totalZip: totalZip, compressionRatio: totalRaw ? (totalZip / totalRaw) : 0,
      fileCount: files.filter(function (f) { return !f.dir; }).length,
      dirCount: files.filter(function (f) { return f.dir; }).length,
      crcFail: crcFail, scannedBytes: scanned, skippedFiles: skipped,
      dexCount: dexList.length, soCount: files.filter(function (f) { return /\.so$/i.test(f.name); }).length,
      assetCount: files.filter(function (f) { return /^assets\//i.test(f.name); }).length,
      resCount: files.filter(function (f) { return /^res\//i.test(f.name); }).length,
      urlCount: urls.length, urlOccurrences: urls.reduce(function (a, r) { return a + r.count; }, 0),
      hostCount: hosts.length,
      permissionCount: manifest.permissions.length,
      componentCount: Object.keys(manifest.components).reduce(function (a, k) { return a + manifest.components[k].length; }, 0),
      extensions: extList, directories: dirList
    },
    find: {
      typeCounts: extList,
      activityCount: manifest.components.activity.length,
      serviceCount: manifest.components.service.length,
      receiverCount: manifest.components.receiver.length,
      providerCount: manifest.components.provider.length
    }
  };
  onProgress({ pct: 100, phase: '解析完成' });
  return result;
}

global.APKCore = {
  analyze: analyze, readZip: readZip, parseAXML: parseAXML,
  inflateRaw: inflateRaw, parseDex: parseDex, fmtSize: fmtSize,
  PACKER_RULES: PACKER_RULES
};
})(typeof window !== 'undefined' ? window : globalThis);
