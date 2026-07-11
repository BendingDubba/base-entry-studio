// VPK (Valve Pak) Reader
// Based on Valve Developer Community documentation

const fs = require('fs');
const path = require('path');

const VPK_SIGNATURE = 0x55aa1234;

class VPKReader {
    constructor(vpkDirPath) {
        this.vpkDirPath = vpkDirPath;
        this.basePath = vpkDirPath.replace(/_dir\.vpk$/i, '');
        this.files = new Map(); // path -> file entry
        this.version = 0;
        this.treeSize = 0;
        this.headerSize = 0;
    }
    
    // Read the VPK directory file
    read() {
        const buffer = fs.readFileSync(this.vpkDirPath);
        let offset = 0;
        
        // Check for header (version 1+)
        const possibleSignature = buffer.readUInt32LE(0);
        if (possibleSignature === VPK_SIGNATURE) {
            this.version = buffer.readUInt32LE(4);
            this.treeSize = buffer.readUInt32LE(8);
            
            if (this.version === 1) {
                this.headerSize = 12;
            } else if (this.version === 2) {
                // Version 2 has more header fields
                this.headerSize = 28;
            }
            offset = this.headerSize;
        } else {
            // No header, tree starts at beginning
            this.version = 0;
            this.headerSize = 0;
        }
        
        // Parse the directory tree
        this._parseTree(buffer, offset);
        
        return this;
    }
    
    // Parse the directory tree structure
    _parseTree(buffer, offset) {
        // Tree structure: Extension -> Path -> Filename
        while (offset < buffer.length) {
            // Read extension
            const ext = this._readString(buffer, offset);
            offset += ext.length + 1;
            
            if (ext.length === 0) break; // End of tree
            
            while (offset < buffer.length) {
                // Read path
                const dir = this._readString(buffer, offset);
                offset += dir.length + 1;
                
                if (dir.length === 0) break; // End of this extension
                
                while (offset < buffer.length) {
                    // Read filename
                    const filename = this._readString(buffer, offset);
                    offset += filename.length + 1;
                    
                    if (filename.length === 0) break; // End of this directory
                    
                    // Read file entry
                    const crc = buffer.readUInt32LE(offset); offset += 4;
                    const preloadBytes = buffer.readUInt16LE(offset); offset += 2;
                    const archiveIndex = buffer.readUInt16LE(offset); offset += 2;
                    const entryOffset = buffer.readUInt32LE(offset); offset += 4;
                    const entryLength = buffer.readUInt32LE(offset); offset += 4;
                    const terminator = buffer.readUInt16LE(offset); offset += 2;
                    
                    // Read preload data if present
                    let preloadData = null;
                    if (preloadBytes > 0) {
                        preloadData = buffer.slice(offset, offset + preloadBytes);
                        offset += preloadBytes;
                    }
                    
                    // Build full path
                    const fullPath = dir === ' ' 
                        ? `${filename}.${ext}`
                        : `${dir}/${filename}.${ext}`;
                    
                    this.files.set(fullPath, {
                        path: fullPath,
                        crc,
                        preloadBytes,
                        preloadData,
                        archiveIndex,
                        offset: entryOffset,
                        length: entryLength
                    });
                }
            }
        }
    }
    
    // Read null-terminated string
    _readString(buffer, offset) {
        let end = offset;
        while (end < buffer.length && buffer[end] !== 0) {
            end++;
        }
        return buffer.slice(offset, end).toString('ascii');
    }
    
    // Get list of all files
    getFileList() {
        return Array.from(this.files.keys());
    }
    
    // Get files matching a pattern
    findFiles(pattern) {
        const regex = new RegExp(pattern, 'i');
        return this.getFileList().filter(f => regex.test(f));
    }
    
    // Get all model files
    getModels() {
        return this.findFiles('\\.mdl$');
    }
    
    // Check if file exists
    hasFile(filePath) {
        // Normalize path
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        for (const [key] of this.files) {
            if (key.toLowerCase() === normalized) {
                return true;
            }
        }
        return false;
    }
    
    // Get file entry
    getFileEntry(filePath) {
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        for (const [key, entry] of this.files) {
            if (key.toLowerCase() === normalized) {
                return entry;
            }
        }
        return null;
    }
    
    // Read file data
    readFile(filePath) {
        const entry = this.getFileEntry(filePath);
        if (!entry) {
            return null;
        }
        
        const parts = [];
        
        // Add preload data if present
        if (entry.preloadData) {
            parts.push(entry.preloadData);
        }
        
        // Read from archive if there's more data
        if (entry.length > 0) {
            let archivePath;
            if (entry.archiveIndex === 0x7fff) {
                // Data is in the _dir.vpk file itself
                archivePath = this.vpkDirPath;
                // Offset is relative to end of tree
                const dirBuffer = fs.readFileSync(this.vpkDirPath);
                const dataOffset = this.headerSize + this.treeSize + entry.offset;
                parts.push(dirBuffer.slice(dataOffset, dataOffset + entry.length));
            } else {
                // Data is in a numbered archive file
                const archiveNum = entry.archiveIndex.toString().padStart(3, '0');
                archivePath = `${this.basePath}_${archiveNum}.vpk`;
                
                if (fs.existsSync(archivePath)) {
                    const fd = fs.openSync(archivePath, 'r');
                    const chunk = Buffer.alloc(entry.length);
                    fs.readSync(fd, chunk, 0, entry.length, entry.offset);
                    fs.closeSync(fd);
                    parts.push(chunk);
                } else {
                    console.warn('Archive not found:', archivePath);
                    return null;
                }
            }
        }
        
        return parts.length > 0 ? Buffer.concat(parts) : Buffer.alloc(0);
    }
}

// Scan a directory for VPK files and return combined file list
function scanVPKs(directory) {
    const vpks = [];
    const allModels = new Set();
    
    if (!fs.existsSync(directory)) {
        return { vpks: [], models: [] };
    }
    
    // Find all _dir.vpk files
    const files = fs.readdirSync(directory);
    for (const file of files) {
        if (file.endsWith('_dir.vpk')) {
            const vpkPath = path.join(directory, file);
            try {
                const vpk = new VPKReader(vpkPath);
                vpk.read();
                vpks.push({ name: file, reader: vpk });
                
                // Add models to combined list
                for (const model of vpk.getModels()) {
                    allModels.add(model);
                }
            } catch (e) {
                console.error('Error reading VPK:', vpkPath, e.message);
            }
        }
    }
    
    return {
        vpks,
        models: Array.from(allModels).sort()
    };
}

module.exports = { VPKReader, scanVPKs };
