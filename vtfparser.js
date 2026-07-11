// VTF (Valve Texture Format) Parser
// Supports basic VTF formats used in Source engine

const VTF_SIGNATURE = 0x00465456; // "VTF\0"

// Image formats
const IMAGE_FORMAT = {
    NONE: -1,
    RGBA8888: 0,
    ABGR8888: 1,
    RGB888: 2,
    BGR888: 3,
    RGB565: 4,
    I8: 5,
    IA88: 6,
    P8: 7,
    A8: 8,
    RGB888_BLUESCREEN: 9,
    BGR888_BLUESCREEN: 10,
    ARGB8888: 11,
    BGRA8888: 12,
    DXT1: 13,
    DXT3: 14,
    DXT5: 15,
    BGRX8888: 16,
    BGR565: 17,
    BGRX5551: 18,
    BGRA4444: 19,
    DXT1_ONEBITALPHA: 20,
    BGRA5551: 21,
    UV88: 22,
    UVWQ8888: 23,
    RGBA16161616F: 24,
    RGBA16161616: 25,
    UVLX8888: 26,
};

function parseVTF(buffer) {
    const view = new DataView(buffer);
    let offset = 0;
    
    // Check signature
    const signature = view.getUint32(0, true);
    if (signature !== VTF_SIGNATURE) {
        console.warn('Invalid VTF signature:', signature.toString(16));
        return null;
    }
    
    const versionMajor = view.getUint32(4, true);
    const versionMinor = view.getUint32(8, true);
    const headerSize = view.getUint32(12, true);
    
    const width = view.getUint16(16, true);
    const height = view.getUint16(18, true);
    const flags = view.getUint32(20, true);
    const frames = view.getUint16(24, true);
    const firstFrame = view.getUint16(26, true);
    
    // Skip padding (4 bytes)
    const reflectivityR = view.getFloat32(32, true);
    const reflectivityG = view.getFloat32(36, true);
    const reflectivityB = view.getFloat32(40, true);
    
    // Skip padding (4 bytes)
    const bumpScale = view.getFloat32(48, true);
    const highResImageFormat = view.getUint32(52, true);
    const mipmapCount = view.getUint8(56);
    const lowResImageFormat = view.getUint32(57, true);
    const lowResImageWidth = view.getUint8(61);
    const lowResImageHeight = view.getUint8(62);
    
    // Version 7.2+
    let depth = 1;
    if (versionMajor >= 7 && versionMinor >= 2) {
        depth = view.getUint16(63, true);
    }
    
    console.log(`VTF: ${width}x${height}, format: ${highResImageFormat}, mipmaps: ${mipmapCount}`);
    
    // Calculate data offset
    let dataOffset = headerSize;
    
    // Skip low-res image if present
    if (lowResImageFormat !== IMAGE_FORMAT.NONE && lowResImageWidth > 0 && lowResImageHeight > 0) {
        const lowResSize = getImageSize(lowResImageFormat, lowResImageWidth, lowResImageHeight);
        dataOffset += lowResSize;
    }
    
    // Skip to highest mipmap (last one in file, largest)
    // Mipmaps are stored smallest to largest
    for (let mip = mipmapCount - 1; mip > 0; mip--) {
        const mipWidth = Math.max(1, width >> mip);
        const mipHeight = Math.max(1, height >> mip);
        const mipSize = getImageSize(highResImageFormat, mipWidth, mipHeight);
        dataOffset += mipSize * frames * depth;
    }
    
    // Read the highest resolution mipmap
    const imageSize = getImageSize(highResImageFormat, width, height);
    const imageData = new Uint8Array(buffer, dataOffset, imageSize);
    
    // Decode to RGBA
    const rgba = decodeImage(imageData, highResImageFormat, width, height);
    
    return {
        width,
        height,
        data: rgba
    };
}

function getImageSize(format, width, height) {
    switch (format) {
        case IMAGE_FORMAT.DXT1:
        case IMAGE_FORMAT.DXT1_ONEBITALPHA:
            return Math.max(1, Math.floor((width + 3) / 4)) * Math.max(1, Math.floor((height + 3) / 4)) * 8;
        case IMAGE_FORMAT.DXT3:
        case IMAGE_FORMAT.DXT5:
            return Math.max(1, Math.floor((width + 3) / 4)) * Math.max(1, Math.floor((height + 3) / 4)) * 16;
        case IMAGE_FORMAT.RGBA8888:
        case IMAGE_FORMAT.ABGR8888:
        case IMAGE_FORMAT.ARGB8888:
        case IMAGE_FORMAT.BGRA8888:
        case IMAGE_FORMAT.BGRX8888:
        case IMAGE_FORMAT.UVWQ8888:
        case IMAGE_FORMAT.UVLX8888:
            return width * height * 4;
        case IMAGE_FORMAT.RGB888:
        case IMAGE_FORMAT.BGR888:
        case IMAGE_FORMAT.RGB888_BLUESCREEN:
        case IMAGE_FORMAT.BGR888_BLUESCREEN:
            return width * height * 3;
        case IMAGE_FORMAT.RGB565:
        case IMAGE_FORMAT.BGR565:
        case IMAGE_FORMAT.BGRX5551:
        case IMAGE_FORMAT.BGRA5551:
        case IMAGE_FORMAT.BGRA4444:
        case IMAGE_FORMAT.IA88:
        case IMAGE_FORMAT.UV88:
            return width * height * 2;
        case IMAGE_FORMAT.I8:
        case IMAGE_FORMAT.P8:
        case IMAGE_FORMAT.A8:
            return width * height;
        case IMAGE_FORMAT.RGBA16161616F:
        case IMAGE_FORMAT.RGBA16161616:
            return width * height * 8;
        default:
            return width * height * 4;
    }
}

function decodeImage(data, format, width, height) {
    const rgba = new Uint8Array(width * height * 4);
    
    switch (format) {
        case IMAGE_FORMAT.RGBA8888:
            for (let i = 0; i < width * height; i++) {
                rgba[i * 4 + 0] = data[i * 4 + 0];
                rgba[i * 4 + 1] = data[i * 4 + 1];
                rgba[i * 4 + 2] = data[i * 4 + 2];
                rgba[i * 4 + 3] = data[i * 4 + 3];
            }
            break;
            
        case IMAGE_FORMAT.BGRA8888:
        case IMAGE_FORMAT.BGRX8888:
            for (let i = 0; i < width * height; i++) {
                rgba[i * 4 + 0] = data[i * 4 + 2]; // R
                rgba[i * 4 + 1] = data[i * 4 + 1]; // G
                rgba[i * 4 + 2] = data[i * 4 + 0]; // B
                rgba[i * 4 + 3] = format === IMAGE_FORMAT.BGRX8888 ? 255 : data[i * 4 + 3];
            }
            break;
            
        case IMAGE_FORMAT.RGB888:
            for (let i = 0; i < width * height; i++) {
                rgba[i * 4 + 0] = data[i * 3 + 0];
                rgba[i * 4 + 1] = data[i * 3 + 1];
                rgba[i * 4 + 2] = data[i * 3 + 2];
                rgba[i * 4 + 3] = 255;
            }
            break;
            
        case IMAGE_FORMAT.BGR888:
            for (let i = 0; i < width * height; i++) {
                rgba[i * 4 + 0] = data[i * 3 + 2];
                rgba[i * 4 + 1] = data[i * 3 + 1];
                rgba[i * 4 + 2] = data[i * 3 + 0];
                rgba[i * 4 + 3] = 255;
            }
            break;
            
        case IMAGE_FORMAT.DXT1:
        case IMAGE_FORMAT.DXT1_ONEBITALPHA:
            decodeDXT1(data, rgba, width, height);
            break;
            
        case IMAGE_FORMAT.DXT5:
            decodeDXT5(data, rgba, width, height);
            break;
            
        case IMAGE_FORMAT.DXT3:
            decodeDXT3(data, rgba, width, height);
            break;
            
        default:
            // Fallback: fill with gray
            console.warn('Unsupported VTF format:', format);
            for (let i = 0; i < width * height; i++) {
                rgba[i * 4 + 0] = 128;
                rgba[i * 4 + 1] = 128;
                rgba[i * 4 + 2] = 128;
                rgba[i * 4 + 3] = 255;
            }
    }
    
    return rgba;
}

function decodeDXT1(data, rgba, width, height) {
    const blocksX = Math.ceil(width / 4);
    const blocksY = Math.ceil(height / 4);
    
    let blockOffset = 0;
    for (let by = 0; by < blocksY; by++) {
        for (let bx = 0; bx < blocksX; bx++) {
            const c0 = data[blockOffset] | (data[blockOffset + 1] << 8);
            const c1 = data[blockOffset + 2] | (data[blockOffset + 3] << 8);
            const bits = data[blockOffset + 4] | (data[blockOffset + 5] << 8) | 
                        (data[blockOffset + 6] << 16) | (data[blockOffset + 7] << 24);
            blockOffset += 8;
            
            const colors = [];
            colors[0] = rgb565ToRgba(c0);
            colors[1] = rgb565ToRgba(c1);
            
            if (c0 > c1) {
                colors[2] = interpolateColor(colors[0], colors[1], 1/3);
                colors[3] = interpolateColor(colors[0], colors[1], 2/3);
            } else {
                colors[2] = interpolateColor(colors[0], colors[1], 1/2);
                colors[3] = [0, 0, 0, 0]; // Transparent
            }
            
            for (let py = 0; py < 4; py++) {
                for (let px = 0; px < 4; px++) {
                    const x = bx * 4 + px;
                    const y = by * 4 + py;
                    if (x >= width || y >= height) continue;
                    
                    const idx = (py * 4 + px) * 2;
                    const colorIdx = (bits >> idx) & 0x3;
                    const color = colors[colorIdx];
                    
                    const offset = (y * width + x) * 4;
                    rgba[offset + 0] = color[0];
                    rgba[offset + 1] = color[1];
                    rgba[offset + 2] = color[2];
                    rgba[offset + 3] = color[3];
                }
            }
        }
    }
}

function decodeDXT3(data, rgba, width, height) {
    const blocksX = Math.ceil(width / 4);
    const blocksY = Math.ceil(height / 4);
    
    let blockOffset = 0;
    for (let by = 0; by < blocksY; by++) {
        for (let bx = 0; bx < blocksX; bx++) {
            // Read alpha values (8 bytes)
            const alphas = [];
            for (let i = 0; i < 16; i++) {
                const byteIdx = Math.floor(i / 2);
                const nibble = (i % 2 === 0) ? 
                    (data[blockOffset + byteIdx] & 0x0F) : 
                    ((data[blockOffset + byteIdx] >> 4) & 0x0F);
                alphas[i] = nibble * 17; // Scale 0-15 to 0-255
            }
            blockOffset += 8;
            
            // Read color data (same as DXT1)
            const c0 = data[blockOffset] | (data[blockOffset + 1] << 8);
            const c1 = data[blockOffset + 2] | (data[blockOffset + 3] << 8);
            const bits = data[blockOffset + 4] | (data[blockOffset + 5] << 8) | 
                        (data[blockOffset + 6] << 16) | (data[blockOffset + 7] << 24);
            blockOffset += 8;
            
            const colors = [];
            colors[0] = rgb565ToRgba(c0);
            colors[1] = rgb565ToRgba(c1);
            colors[2] = interpolateColor(colors[0], colors[1], 1/3);
            colors[3] = interpolateColor(colors[0], colors[1], 2/3);
            
            for (let py = 0; py < 4; py++) {
                for (let px = 0; px < 4; px++) {
                    const x = bx * 4 + px;
                    const y = by * 4 + py;
                    if (x >= width || y >= height) continue;
                    
                    const idx = (py * 4 + px) * 2;
                    const colorIdx = (bits >> idx) & 0x3;
                    const color = colors[colorIdx];
                    
                    const offset = (y * width + x) * 4;
                    rgba[offset + 0] = color[0];
                    rgba[offset + 1] = color[1];
                    rgba[offset + 2] = color[2];
                    rgba[offset + 3] = alphas[py * 4 + px];
                }
            }
        }
    }
}

function decodeDXT5(data, rgba, width, height) {
    const blocksX = Math.ceil(width / 4);
    const blocksY = Math.ceil(height / 4);
    
    let blockOffset = 0;
    for (let by = 0; by < blocksY; by++) {
        for (let bx = 0; bx < blocksX; bx++) {
            // Read alpha block
            const a0 = data[blockOffset];
            const a1 = data[blockOffset + 1];
            
            const alphaBits = 
                data[blockOffset + 2] | 
                (data[blockOffset + 3] << 8) | 
                (data[blockOffset + 4] << 16) |
                (data[blockOffset + 5] << 24) |
                (data[blockOffset + 6] * 0x100000000) |
                (data[blockOffset + 7] * 0x10000000000);
            blockOffset += 8;
            
            const alphas = [a0, a1];
            if (a0 > a1) {
                for (let i = 1; i <= 6; i++) {
                    alphas[i + 1] = Math.round(((7 - i) * a0 + i * a1) / 7);
                }
            } else {
                for (let i = 1; i <= 4; i++) {
                    alphas[i + 1] = Math.round(((5 - i) * a0 + i * a1) / 5);
                }
                alphas[6] = 0;
                alphas[7] = 255;
            }
            
            // Read color block (same as DXT1)
            const c0 = data[blockOffset] | (data[blockOffset + 1] << 8);
            const c1 = data[blockOffset + 2] | (data[blockOffset + 3] << 8);
            const bits = data[blockOffset + 4] | (data[blockOffset + 5] << 8) | 
                        (data[blockOffset + 6] << 16) | (data[blockOffset + 7] << 24);
            blockOffset += 8;
            
            const colors = [];
            colors[0] = rgb565ToRgba(c0);
            colors[1] = rgb565ToRgba(c1);
            colors[2] = interpolateColor(colors[0], colors[1], 1/3);
            colors[3] = interpolateColor(colors[0], colors[1], 2/3);
            
            for (let py = 0; py < 4; py++) {
                for (let px = 0; px < 4; px++) {
                    const x = bx * 4 + px;
                    const y = by * 4 + py;
                    if (x >= width || y >= height) continue;
                    
                    const pixelIdx = py * 4 + px;
                    const colorIdx = (bits >> (pixelIdx * 2)) & 0x3;
                    const alphaIdx = (alphaBits / Math.pow(8, pixelIdx)) & 0x7;
                    
                    const color = colors[colorIdx];
                    
                    const offset = (y * width + x) * 4;
                    rgba[offset + 0] = color[0];
                    rgba[offset + 1] = color[1];
                    rgba[offset + 2] = color[2];
                    rgba[offset + 3] = alphas[alphaIdx] || 255;
                }
            }
        }
    }
}

function rgb565ToRgba(c) {
    const r = ((c >> 11) & 0x1F) * 255 / 31;
    const g = ((c >> 5) & 0x3F) * 255 / 63;
    const b = (c & 0x1F) * 255 / 31;
    return [Math.round(r), Math.round(g), Math.round(b), 255];
}

function interpolateColor(c0, c1, t) {
    return [
        Math.round(c0[0] + (c1[0] - c0[0]) * t),
        Math.round(c0[1] + (c1[1] - c0[1]) * t),
        Math.round(c0[2] + (c1[2] - c0[2]) * t),
        255
    ];
}

module.exports = { parseVTF };
