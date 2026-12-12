# -*- coding: utf-8 -*-
"""生成一个结构完整的测试 APK（含二进制 AndroidManifest.xml、DEX、URL、加固特征）"""
import struct, zipfile, os

class Pool:
    def __init__(self):
        self.s = []
        self.i = {}
    def add(self, x):
        if x not in self.i:
            self.i[x] = len(self.s)
            self.s.append(x)
        return self.i[x]
    @staticmethod
    def varint(n):
        return bytes([n]) if n < 0x80 else bytes([0x80 | (n >> 8), n & 0xFF])
    def build(self):
        offs, data = [], b''
        for x in self.s:
            b = x.encode('utf-8')
            offs.append(len(data))
            data += self.varint(len(x)) + self.varint(len(b)) + b + b'\x00'
        start = 28 + 4 * len(offs)
        out = struct.pack('<HHI', 1, 28, start + len(data))
        out += struct.pack('<IIII', len(offs), 0, 0x100, start)
        out += struct.pack('<I', 0)
        out += b''.join(struct.pack('<I', o) for o in offs)
        out += data
        while len(out) % 4:
            out += b'\x00'
        out = bytearray(out)
        out[4:8] = struct.pack('<I', len(out))
        return bytes(out)

def start(tag, attrs):
    # attrs: list of (name_idx, value_idx)
    size = 36 + 20 * len(attrs)
    b = struct.pack('<HHI', 0x0102, 16, size)
    b += struct.pack('<II', 1, 0xFFFFFFFF)
    b += struct.pack('<II', 0xFFFFFFFF, tag)
    b += struct.pack('<HHH', 20, 20, len(attrs))
    b += struct.pack('<HHH', 0, 0, 0)  # idIndex / classIndex / styleIndex
    for name, val in attrs:
        b += struct.pack('<III', 0xFFFFFFFF, name, val)
        b += struct.pack('<HBBI', 20, 0, 0x03, val)
    return b

def end(tag):
    return struct.pack('<HHI', 0x0103, 16, 24) + struct.pack('<II', 1, 0xFFFFFFFF) + struct.pack('<II', 0xFFFFFFFF, tag)

pool = Pool()
nodes = []

def elem(tag, attrs):
    t = pool.add(tag)
    pairs = [(pool.add(k), pool.add(v)) for k, v in attrs]
    nodes.append(start(t, pairs))
    nodes.append(end(t))

# manifest 根（先构造后回填属性）
manifest_attrs = [('package', 'com.example.demoapp'), ('versionCode', '88'),
                  ('versionName', '3.2.1'), ('minSdkVersion', '21'), ('targetSdkVersion', '34')]
mt = pool.add('manifest')
mpairs = [(pool.add(k), pool.add(v)) for k, v in manifest_attrs]
nodes.append(start(mt, mpairs))

elem('uses-permission', [('name', 'android.permission.INTERNET')])
elem('uses-permission', [('name', 'android.permission.ACCESS_NETWORK_STATE')])
elem('uses-permission', [('name', 'android.permission.READ_PHONE_STATE')])
elem('uses-feature', [('name', 'android.hardware.camera')])

at = pool.add('application')
apairs = [(pool.add(k), pool.add(v)) for k, v in [('label', '测试演示应用'), ('debuggable', 'false'), ('allowBackup', 'true')]]
nodes.append(start(at, apairs))
for comp, name in [('activity', '.MainActivity'), ('activity', '.WebActivity'),
                   ('service', '.SyncService'), ('receiver', '.BootReceiver'), ('provider', '.DataProvider')]:
    t = pool.add(comp)
    nodes.append(start(t, [(pool.add('name'), pool.add(name))]))
    nodes.append(end(t))
nodes.append(end(at))
nodes.append(end(mt))

xml = bytearray(struct.pack('<HHI', 3, 8, 0) + pool.build() + b''.join(nodes))
xml[4:8] = struct.pack('<I', len(xml))
xml = bytes(xml)

dex = bytearray(b'dex\n035\x00' + b'\x00' * 0x60)
dex[0x38:0x3c] = struct.pack('<I', 120)   # stringIds
dex[0x40:0x44] = struct.pack('<I', 40)
dex[0x48:0x4c] = struct.pack('<I', 25)
dex[0x50:0x54] = struct.pack('<I', 60)
dex[0x58:0x5c] = struct.pack('<I', 300)
dex[0x60:0x64] = struct.pack('<I', 18)
dex += b'\x00' * 200
dex += (b'https://api.test-domain.com/v1/config\x00'
        b'https://api.test-domain.com/v1/user/info\x00'
        b'http://track.analytics-xyz.com/collect?app=demo\x00'
        b'wss://push.test-domain.com/ws\x00'
        b'https://cdn.test-domain.com/img/logo.png\x00'
        b'https:\\/\\/escape.example.org/path\x00')

config = b'''{
  "api": "https://www.example-shop.com/api/user/login",
  "debug": "http://192.168.1.100:8080/debug",
  "pay": "https://pay.test-domain.com/order/create",
  "home": "https://www.example-shop.com/index.html"
}'''

arsc = b'\x02\x00\x0c\x00' + struct.pack('<I', 300) + b'\x00'*4 + b'\x00'*256
arsc += b'https://resource.test-domain.com/res/app.json\x00'

utf16 = 'https://utf16.test-domain.com/secret'.encode('utf-16le')
so = b'\x7fELF' + b'\x00'*64 + b'libjiagu.so\x00com/qihoo/util\x00' + b'\x00'*256

out = 'test_sample.apk'
with zipfile.ZipFile(out, 'w') as z:
    z.writestr(zipfile.ZipInfo('AndroidManifest.xml'), xml, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr(zipfile.ZipInfo('classes.dex'), bytes(dex), compress_type=zipfile.ZIP_DEFLATED)
    z.writestr(zipfile.ZipInfo('classes2.dex'), b'\x00'*500, compress_type=zipfile.ZIP_STORED)
    z.writestr(zipfile.ZipInfo('resources.arsc'), arsc, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr(zipfile.ZipInfo('assets/config.json'), config, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr(zipfile.ZipInfo('assets/data/payload.utf16'), utf16, compress_type=zipfile.ZIP_STORED)
    z.writestr(zipfile.ZipInfo('lib/armeabi-v7a/libjiagu.so'), so, compress_type=zipfile.ZIP_STORED)
    z.writestr(zipfile.ZipInfo('res/drawable/icon.png'), b'\x89PNG\r\n\x1a\n' + b'fake'*100, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr(zipfile.ZipInfo('META-INF/CERT.RSA'), b'fakesignature', compress_type=zipfile.ZIP_STORED)
    z.writestr(zipfile.ZipInfo('META-INF/CERT.SF'), b'sf', compress_type=zipfile.ZIP_STORED)
    z.writestr(zipfile.ZipInfo('META-INF/MANIFEST.MF'), b'mf', compress_type=zipfile.ZIP_STORED)
print(out, os.path.getsize(out))
