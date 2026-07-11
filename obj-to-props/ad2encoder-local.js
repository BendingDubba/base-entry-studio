// AD2 Binary Encoder for AdvDupe2 format (Revision 5)
const LZMA = require('lzma');

const REVISION = 5;

class AD2Encoder {
    constructor() {
        this.reset();
    }

    reset() {
        this.buffer = [];
        this.tables = new Map(); // object -> reference index (1-based)
        this.tableCount = 0;
    }

    writeByte(b) {
        this.buffer.push(b & 0xFF);
    }

    writeShort(n) {
        const buf = Buffer.alloc(2);
        buf.writeInt16LE(n, 0);
        this.buffer.push(buf[0], buf[1]);
    }

    writeULong(n) {
        const buf = Buffer.alloc(4);
        buf.writeUInt32LE(n >>> 0, 0);
        this.buffer.push(buf[0], buf[1], buf[2], buf[3]);
    }

    writeDouble(n) {
        const buf = Buffer.alloc(8);
        buf.writeDoubleLE(n, 0);
        for (let i = 0; i < 8; i++) this.buffer.push(buf[i]);
    }

    writeBytes(bytes) {
        for (const b of bytes) this.buffer.push(b);
    }

    writeString(str) {
        const bytes = Buffer.from(String(str), 'utf8');
        const len = bytes.length;

        if (len === 0) {
            this.writeByte(0); // empty string (type 0)
        } else if (len < 246) {
            this.writeByte(len); // 1..245: short string
            this.writeBytes(bytes);
        } else {
            this.writeByte(248); // long string
            this.writeULong(len);
            this.writeBytes(bytes);
        }
    }

    // Only allow the types that the GLua codec actually serializes
    isEncodableValue(v) {
        if (v === null || v === undefined) return false;
        const t = typeof v;
        if (t === 'boolean' || t === 'number' || t === 'string') return true;
        if (t === 'object') return true; // vectors, angles, tables
        return false;
    }

    // Check if this is a Vector object (has _type marker)
    isVector(value) {
        return value && typeof value === 'object' && value._type === 'Vector';
    }

    // Check if this is an Angle object (has _type marker)
    isAngle(value) {
        return value && typeof value === 'object' && value._type === 'Angle';
    }

    // Match Lua's idea of an array: 1..n integer keys, contiguous
    isArray(obj) {
        if (Array.isArray(obj)) return true;
        if (!obj || typeof obj !== 'object') return false;
        if (this.isVector(obj) || this.isAngle(obj)) return false;

        const keys = Object.keys(obj).filter(k => !k.startsWith('_'));
        if (keys.length === 0) return false;

        const nums = keys.map(k => Number(k));
        if (!nums.every(n => Number.isInteger(n) && n >= 1)) return false;

        nums.sort((a, b) => a - b);
        if (nums[0] !== 1) return false;
        for (let i = 1; i < nums.length; i++) {
            if (nums[i] !== nums[i - 1] + 1) return false;
        }

        return true;
    }

    write(value) {
        if (!this.isEncodableValue(value)) {
            return;
        }

        const type = typeof value;

        if (type === 'boolean') {
            this.writeByte(value ? 253 : 252);
            return;
        }

        if (type === 'number') {
            this.writeByte(251);
            this.writeDouble(value);
            return;
        }

        if (type === 'string') {
            this.writeString(value);
            return;
        }

        if (type === 'object') {
            // Vector - MUST check before table reference!
            if (this.isVector(value)) {
                this.writeByte(250);
                this.writeDouble(value.x || 0);
                this.writeDouble(value.y || 0);
                this.writeDouble(value.z || 0);
                return;
            }

            // Angle - MUST check before table reference!
            if (this.isAngle(value)) {
                this.writeByte(249);
                this.writeDouble(value.p || 0);
                this.writeDouble(value.y || 0);
                this.writeDouble(value.r || 0);
                return;
            }

            // Table reference (for regular tables only)
            if (this.tables.has(value)) {
                this.writeByte(247);
                this.writeShort(this.tables.get(value));
                return;
            }

            // New table - register it
            this.tableCount++;
            this.tables.set(value, this.tableCount);

            if (this.isArray(value)) {
                this.writeByte(254); // array
                let arr;
                if (Array.isArray(value)) {
                    arr = value;
                } else {
                    const numericKeys = Object.keys(value)
                        .filter(k => !k.startsWith('_'))
                        .map(k => Number(k))
                        .sort((a, b) => a - b);
                    arr = numericKeys.map(k => value[String(k)]);
                }

                for (const v of arr) {
                    if (!this.isEncodableValue(v)) continue;
                    this.write(v);
                }
                this.writeByte(246); // terminator
            } else {
                this.writeByte(255); // table
                for (const [k, v] of Object.entries(value)) {
                    if (!this.isEncodableValue(v)) continue;
                    if (typeof k === 'string' && k.startsWith('_')) continue;

                    // numeric-like string keys -> numbers for Lua compatibility
                    let keyVal = k;
                    if (/^\d+$/.test(k)) keyVal = parseInt(k, 10);

                    this.write(keyVal);
                    this.write(v);
                }
                this.writeByte(246); // terminator
            }
            return;
        }
    }

    getBuffer() {
        return Buffer.from(this.buffer);
    }
}

// Helpers - these create objects with _type markers so encoder knows to use type 250/249
function Vector(x, y, z) {
    return { _type: 'Vector', x: x || 0, y: y || 0, z: z || 0 };
}

function Angle(p, y, r) {
    return { _type: 'Angle', p: p || 0, y: y || 0, r: r || 0 };
}

// Info block: key \x01 value \x01 ... \x02
function makeInfoBlock(info) {
    let result = '';
    for (const [key, value] of Object.entries(info)) {
        result += String(key) + '\x01' + String(value) + '\x01';
    }
    return result + '\x02';
}

// Main encode function
function encodeAD2(dupeData, info = {}) {
    const now = new Date();

    const fullInfo = {
        name: info.name || 'Untitled',
        time: info.time || now.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
        }),
        date: info.date || now.toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'long',
            year: 'numeric'
        }),
        timezone: info.timezone || '+0000',
        check: '\r\n\t\n', // corruption check - must match GLua codec
        ...info
    };

    // Serialize the dupe data
    const encoder = new AD2Encoder();
    encoder.write(dupeData);
    const serialized = encoder.getBuffer();

    console.log('Serialized size:', serialized.length, 'bytes');

    // LZMA compress (lzma module returns array of bytes in standard LZMA1 format)
    const compressedArray = LZMA.compress(serialized, 6);
    const compressed = Buffer.from(compressedArray);

    console.log('Compressed size:', compressed.length, 'bytes');

    // Update size in info
    fullInfo.size = compressed.length;

    // Build file: AD2F + revision + \n + infoBlock + \n + compressed
    const header = Buffer.from('AD2F', 'ascii');
    const revisionByte = Buffer.from([REVISION]);
    const newline = Buffer.from('\n', 'ascii');
    const infoBlock = Buffer.from(makeInfoBlock(fullInfo), 'utf8');

    const result = Buffer.concat([
        header,
        revisionByte,
        newline,
        infoBlock,
        newline,
        compressed
    ]);

    console.log('Final AD2 file size:', result.length, 'bytes');

    return result;
}

module.exports = {
    encodeAD2,
    Vector,
    Angle,
    AD2Encoder,
    REVISION
};
