// AD2 Binary Decoder for AdvDupe2 format
// Based on wiremod/advdupe2 sh_codec.lua (Revision 5)

const LZMA = require('lzma');

class AD2Decoder {
    constructor(buffer) {
        this.buffer = buffer;
        this.pos = 0;
        this.tables = {};
        this.tableCount = 0;
    }

    // Read a single byte
    readByte() {
        if (this.pos >= this.buffer.length) {
            throw new Error('Unexpected EOF');
        }
        return this.buffer[this.pos++];
    }

    // Read a 16-bit signed short (little-endian)
    readShort() {
        const buf = this.buffer.slice(this.pos, this.pos + 2);
        this.pos += 2;
        return buf.readInt16LE(0);
    }

    // Read a 32-bit unsigned long (little-endian)
    readULong() {
        const buf = this.buffer.slice(this.pos, this.pos + 4);
        this.pos += 4;
        return buf.readUInt32LE(0);
    }

    // Read a 64-bit double (little-endian)
    readDouble() {
        const buf = this.buffer.slice(this.pos, this.pos + 8);
        this.pos += 8;
        return buf.readDoubleLE(0);
    }

    // Read N bytes
    readBytes(n) {
        const bytes = this.buffer.slice(this.pos, this.pos + n);
        this.pos += n;
        return bytes;
    }

    // Read any value based on type byte
    read() {
        const typeByte = this.readByte();

        // String of length 0
        if (typeByte === 0) {
            return '';
        }

        // String of length 1-245
        if (typeByte >= 1 && typeByte <= 245) {
            return this.readBytes(typeByte).toString('utf8');
        }

        switch (typeByte) {
            case 246: // nil / terminator
                return undefined;

            case 247: // Table reference
                const refIndex = this.readShort();
                return this.tables[refIndex];

            case 248: // Long string (length > 245)
                const strLen = this.readULong();
                return this.readBytes(strLen).toString('utf8');

            case 249: // Angle
                return {
                    _type: 'Angle',
                    p: this.readDouble(),
                    y: this.readDouble(),
                    r: this.readDouble()
                };

            case 250: // Vector
                return {
                    _type: 'Vector',
                    x: this.readDouble(),
                    y: this.readDouble(),
                    z: this.readDouble()
                };

            case 251: // Number
                return this.readDouble();

            case 252: // false
                return false;

            case 253: // true
                return true;

            case 254: // Array
                this.tableCount++;
                const arr = [];
                this.tables[this.tableCount] = arr;
                
                while (true) {
                    const value = this.read();
                    if (value === undefined) break;
                    arr.push(value);
                }
                return arr;

            case 255: // Table
                this.tableCount++;
                const tbl = {};
                this.tables[this.tableCount] = tbl;
                
                while (true) {
                    const key = this.read();
                    if (key === undefined) break;
                    const value = this.read();
                    tbl[key] = value;
                }
                return tbl;

            default:
                throw new Error(`Unknown type byte: ${typeByte}`);
        }
    }
}

// Parse info block
function parseInfoBlock(str) {
    const lastIdx = str.indexOf('\x02');
    if (lastIdx === -1) {
        throw new Error('Malformed info block - missing terminator');
    }

    const info = {};
    const pairs = str.slice(0, lastIdx);
    // s flag: values can contain newlines (the corruption-check value is "\r\n\t\n")
    const regex = /(.*?)\x01(.*?)\x01/gs;
    let match;
    while ((match = regex.exec(pairs)) !== null) {
        info[match[1]] = match[2];
    }

    // Validate corruption check
    if (info.check !== '\r\n\t\n') {
        if (info.check === '\n\t\n') {
            throw new Error('AD2 file corrupted - newlines homogenized (FTP transfer in ASCII mode?)');
        } else if (info.check) {
            throw new Error('AD2 file corrupted - newline replacements detected');
        }
    }

    return { info, bodyStart: lastIdx + 2 }; // +2 for \x02 and \n
}

// Main decode function
function decodeAD2(fileBuffer) {
    // Check signature
    const sig = fileBuffer.slice(0, 4).toString('ascii');
    if (sig !== 'AD2F') {
        // Check for AD1 format
        if (sig === '[Inf') {
            throw new Error('This is an Advanced Duplicator 1 file, not AD2');
        }
        throw new Error('Unknown duplication format');
    }

    // Get revision
    const revision = fileBuffer[4];
    if (revision > 5) {
        throw new Error(`Newer codec needed (have rev 5, need rev ${revision})`);
    }
    if (revision < 4) {
        throw new Error(`Old format revision ${revision} not supported by this decoder`);
    }

    console.log('AD2 Revision:', revision);

    // Skip "AD2F" + revision + "\n" = 6 bytes
    const infoStart = 6;
    
    // Find the end of info block (look for \x02)
    let infoEnd = infoStart;
    while (infoEnd < fileBuffer.length && fileBuffer[infoEnd] !== 0x02) {
        infoEnd++;
    }
    if (infoEnd >= fileBuffer.length) {
        throw new Error('Malformed info block');
    }

    // Parse info
    const infoStr = fileBuffer.slice(infoStart, infoEnd + 1).toString('utf8');
    const { info } = parseInfoBlock(infoStr);
    console.log('Info:', info);

    // Body starts after \x02\n
    const bodyStart = infoEnd + 2;

    // The body is a standard LZMA "alone" stream, exactly what GMod's
    // util.Compress produces: 5 properties bytes, then the 8-byte
    // uncompressed size (little-endian), then the compressed data.
    const body = fileBuffer.slice(bodyStart);
    if (body.length < 13) {
        throw new Error('AD2 body truncated');
    }

    // Low 32 bits of the size field inside the LZMA header (sanity check)
    const uncompressedSize = body.readUInt32LE(5);
    console.log('Uncompressed size:', uncompressedSize);
    console.log('Compressed body size:', body.length);

    // Decompress with LZMA (the whole body - the header is part of the stream)
    const decompressed = Buffer.from(LZMA.decompress(body));
    console.log('Decompressed size:', decompressed.length);

    if (decompressed.length !== uncompressedSize) {
        console.warn(`Size mismatch: expected ${uncompressedSize}, got ${decompressed.length}`);
    }

    // Deserialize
    const decoder = new AD2Decoder(decompressed);
    const dupeData = decoder.read();

    // Validate dupe structure
    if (!dupeData.HeadEnt) throw new Error('Missing HeadEnt table');
    if (!dupeData.Entities) throw new Error('Missing Entities table');
    if (!dupeData.Constraints) throw new Error('Missing Constraints table');

    return {
        success: true,
        dupe: dupeData,
        info: info,
        revision: revision
    };
}

// Test function to verify round-trip
function testRoundTrip() {
    const { encodeAD2, Vector, Angle } = require('./ad2encoder');

    const makeEntity = (model, pos, ang) => ({
        Class: 'prop_physics',
        Model: model,
        Skin: 0,
        CollisionGroup: 0,
        Pos: Vector(pos.x, pos.y, pos.z),
        Angle: Angle(ang.pitch, ang.yaw, ang.roll),
        PhysicsObjects: {
            0: {
                Pos: Vector(pos.x, pos.y, pos.z),
                Angle: Angle(ang.pitch, ang.yaw, ang.roll),
                Frozen: true
            }
        }
    });

    const ad2Format = {
        Entities: {
            1: makeEntity('models/props_c17/oildrum001.mdl', { x: 0, y: 0, z: 0 }, { pitch: 0, yaw: 0, roll: 0 }),
            2: makeEntity('models/props_c17/oildrum001.mdl', { x: 100, y: 0, z: 0 }, { pitch: 0, yaw: 45, roll: 0 })
        },
        Constraints: {
            1: { Type: 'Weld', Ent1: 1, Ent2: 2, Bone1: 0, Bone2: 0, forcelimit: 0 }
        },
        HeadEnt: {
            Index: 1,
            Pos: Vector(0, 0, 0),
            Z: 0
        }
    };

    const encoded = encodeAD2(ad2Format, { name: 'Test Dupe' });
    console.log('\nEncoded size:', encoded.length, 'bytes');

    // Decode
    const decoded = decodeAD2(encoded);
    console.log('\nDecoded successfully!');
    console.log('Entities:', Object.keys(decoded.dupe.Entities).length);
    console.log('Constraints:', Object.keys(decoded.dupe.Constraints).length);

    return decoded;
}

module.exports = {
    decodeAD2,
    AD2Decoder,
    testRoundTrip
};
