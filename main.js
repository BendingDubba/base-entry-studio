const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { encodeAD2, Vector, Angle } = require('./ad2encoder');
const { VPKReader, scanVPKs } = require('./vpkreader');

let mainWindow;
let modelServer = null;
let modelServerPort = 8847;
let loadedVPKs = []; // Store loaded VPK readers

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        },
        title: 'GMod Dupe Editor'
    });

    mainWindow.loadFile('index.html');
    mainWindow.webContents.openDevTools();
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
    if (modelServer) modelServer.close();
    if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ============================================
// FILE OPERATIONS
// ============================================
ipcMain.handle('save-dupe', async (event, dupeData) => {
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Dupe',
        defaultPath: 'my_dupe.json',
        filters: [{ name: 'Dupe JSON', extensions: ['json'] }]
    });
    
    if (!result.canceled && result.filePath) {
        fs.writeFileSync(result.filePath, JSON.stringify(dupeData, null, 2));
        return { success: true, path: result.filePath };
    }
    return { success: false };
});

ipcMain.handle('load-dupe', async (event) => {
    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Load Dupe',
        filters: [{ name: 'Dupe JSON', extensions: ['json'] }],
        properties: ['openFile']
    });
    
    if (!result.canceled && result.filePaths.length > 0) {
        const data = fs.readFileSync(result.filePaths[0], 'utf-8');
        return { success: true, data: JSON.parse(data) };
    }
    return { success: false };
});

ipcMain.handle('export-ad2', async (event, dupeData) => {
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Export as AD2 File',
        defaultPath: 'my_dupe.txt',
        filters: [{ name: 'AD2 Dupe', extensions: ['txt'] }]
    });
    
    if (!result.canceled && result.filePath) {
        try {
            // Convert to AD2 format
            const ad2Data = convertToAD2Format(dupeData);
            
            // Encode to binary AD2
            const encoded = encodeAD2(ad2Data, {
                name: dupeData.name || 'DupeEditor Export',
                creator: 'DupeEditor',
                description: dupeData.description || ''
            });
            
            fs.writeFileSync(result.filePath, encoded);
            return { success: true, path: result.filePath };
        } catch (err) {
            console.error('Export error:', err);
            return { success: false, error: err.message };
        }
    }
    return { success: false };
});

// ============================================
// VPK OPERATIONS
// ============================================
ipcMain.handle('scan-vpks', async (event, gmodPath) => {
    try {
        console.log('scan-vpks called with:', gmodPath);
        loadedVPKs = [];
        const allModels = [];
        const logs = [];
        
        // List all folders in gmodPath to find where content is
        console.log('Contents of GMod folder:');
        try {
            const gmodContents = fs.readdirSync(gmodPath);
            console.log('  ', gmodContents.join(', '));
        } catch (e) {}
        
        // Check sourceengine folder
        const sourceEnginePath = path.join(gmodPath, 'sourceengine');
        if (fs.existsSync(sourceEnginePath)) {
            console.log('Contents of sourceengine folder:');
            try {
                const seContents = fs.readdirSync(sourceEnginePath);
                console.log('  ', seContents.join(', '));
            } catch (e) {}
        }
        
        // Scan GMod's VPK files
        const vpkDirs = [
            path.join(gmodPath, 'garrysmod'),
            // HL2 content is directly in sourceengine folder (not subfolders!)
            path.join(gmodPath, 'sourceengine'),
            // Also check platform folder
            path.join(gmodPath, 'platform'),
        ];
        
        // Also scan Steam's common HL2 folders if they exist
        const steamappsPath = path.dirname(path.dirname(gmodPath));
        const hl2Paths = [
            path.join(steamappsPath, 'common', 'Half-Life 2', 'hl2'),
            path.join(steamappsPath, 'common', 'Half-Life 2', 'episodic'),
            path.join(steamappsPath, 'common', 'Half-Life 2', 'ep2'),
            path.join(steamappsPath, 'common', 'Counter-Strike Source', 'cstrike'),
        ];
        
        for (const hl2Path of hl2Paths) {
            if (fs.existsSync(hl2Path)) {
                vpkDirs.push(hl2Path);
            }
        }
        
        for (const dir of vpkDirs) {
            console.log('Checking VPK dir:', dir, 'exists:', fs.existsSync(dir));
            if (!fs.existsSync(dir)) continue;
            
            logs.push('Scanning VPKs in: ' + dir);
            const result = scanVPKs(dir);
            
            for (const vpk of result.vpks) {
                loadedVPKs.push(vpk.reader);
                logs.push('  Loaded: ' + vpk.name + ' (' + vpk.reader.files.size + ' files)');
                console.log('  Loaded VPK:', vpk.name, 'with', vpk.reader.files.size, 'files');
            }
            
            allModels.push(...result.models);
        }
        
        // Remove duplicates and sort
        const uniqueModels = [...new Set(allModels)].sort();
        
        logs.push('Total VPK models found: ' + uniqueModels.length);
        console.log('Total VPK models:', uniqueModels.length);
        console.log('Loaded VPKs count:', loadedVPKs.length);
        
        return { success: true, models: uniqueModels, logs };
    } catch (err) {
        console.error('VPK scan error:', err);
        return { success: false, error: err.message, models: [], logs: [] };
    }
});

// Read file from VPK
ipcMain.handle('read-vpk-file', async (event, filePath) => {
    for (const vpk of loadedVPKs) {
        if (vpk.hasFile(filePath)) {
            const data = vpk.readFile(filePath);
            if (data) {
                return { success: true, data: data.toString('base64') };
            }
        }
    }
    return { success: false, error: 'File not found in any VPK' };
});

// ============================================
// LOCAL HTTP SERVER FOR MODELS
// ============================================
ipcMain.handle('start-model-server', async (event, gmodPath) => {
    return new Promise((resolve) => {
        try {
            if (modelServer) {
                modelServer.close();
                modelServer = null;
            }
            
            console.log('Starting model server for path:', gmodPath);
            
            modelServer = http.createServer((req, res) => {
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Access-Control-Allow-Methods', 'GET');
                
                let filePath = decodeURIComponent(req.url);
                if (filePath.startsWith('/')) filePath = filePath.substring(1);
                
                console.log('Request for:', filePath);
                
                // Try multiple locations
                const possiblePaths = [
                    // Download folder (from servers)
                    path.join(gmodPath, 'garrysmod', 'download', filePath),
                    // Direct in garrysmod
                    path.join(gmodPath, 'garrysmod', filePath),
                    // Root
                    path.join(gmodPath, filePath),
                ];
                
                // Check in legacy addons
                const addonsPath = path.join(gmodPath, 'garrysmod', 'addons');
                if (fs.existsSync(addonsPath)) {
                    try {
                        const addons = fs.readdirSync(addonsPath, { withFileTypes: true });
                        for (const addon of addons) {
                            if (addon.isDirectory()) {
                                possiblePaths.push(path.join(addonsPath, addon.name, filePath));
                            }
                        }
                    } catch (e) {
                        console.log('Error reading addons:', e.message);
                    }
                }
                
                // Check in Workshop folder
                const steamappsPath = path.dirname(path.dirname(gmodPath));
                const workshopPath = path.join(steamappsPath, 'workshop', 'content', '4000');
                if (fs.existsSync(workshopPath)) {
                    try {
                        const workshopItems = fs.readdirSync(workshopPath, { withFileTypes: true });
                        for (const item of workshopItems) {
                            if (item.isDirectory()) {
                                possiblePaths.push(path.join(workshopPath, item.name, filePath));
                            }
                        }
                    } catch (e) {
                        console.log('Error reading workshop:', e.message);
                    }
                }
                
                let fullPath = null;
                for (const p of possiblePaths) {
                    try {
                        if (fs.existsSync(p)) {
                            const stat = fs.statSync(p);
                            if (stat.isFile()) {
                                fullPath = p;
                                console.log('Found at:', p);
                                break;
                            }
                        }
                    } catch (e) {
                        // Skip errors
                    }
                }
                
                console.log('Loose file search result:', fullPath ? 'found' : 'not found');
                
                if (!fullPath) {
                    // Try reading from loaded VPKs
                    console.log('Checking', loadedVPKs.length, 'loaded VPKs for:', filePath);
                    
                    // Debug: show some sample paths from VPK
                    if (loadedVPKs.length > 0 && filePath.includes('oildrum')) {
                        const vpk = loadedVPKs[1]; // garrysmod_dir.vpk
                        const allPaths = vpk.getFileList();
                        const mdlPaths = allPaths.filter(p => p.includes('oildrum'));
                        console.log('VPK paths containing oildrum:', mdlPaths.slice(0, 5));
                    }
                    
                    let vpkData = null;
                    for (const vpk of loadedVPKs) {
                        if (vpk.hasFile(filePath)) {
                            vpkData = vpk.readFile(filePath);
                            if (vpkData) {
                                console.log('Found in VPK:', filePath, 'size:', vpkData.length);
                                break;
                            }
                        }
                    }
                    
                    if (vpkData) {
                        const ext = path.extname(filePath).toLowerCase();
                        const types = {
                            '.mdl': 'application/octet-stream',
                            '.vvd': 'application/octet-stream',
                            '.vtx': 'application/octet-stream',
                            '.vmt': 'text/plain',
                            '.vtf': 'application/octet-stream',
                        };
                        res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
                        res.end(vpkData);
                        return;
                    }
                    
                    console.log('Not found:', filePath);
                    res.writeHead(404);
                    res.end('Not found');
                    return;
                }
                
                const ext = path.extname(fullPath).toLowerCase();
                const types = {
                    '.mdl': 'application/octet-stream',
                    '.vvd': 'application/octet-stream',
                    '.vtx': 'application/octet-stream',
                    '.vmt': 'text/plain',
                    '.vtf': 'application/octet-stream',
                };
                
                fs.readFile(fullPath, (err, data) => {
                    if (err) {
                        console.log('Read error for', fullPath, ':', err.message);
                        res.writeHead(500);
                        res.end('Error reading file: ' + err.message);
                        return;
                    }
                    console.log('Serving file:', fullPath, 'size:', data.length);
                    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
                    res.end(data);
                });
            });
            
            modelServer.on('error', (err) => {
                console.error('Server error:', err.message);
                if (err.code === 'EADDRINUSE') {
                    modelServerPort++;
                    console.log('Port in use, trying:', modelServerPort);
                    modelServer.listen(modelServerPort, '127.0.0.1');
                } else {
                    resolve({ success: false, error: err.message });
                }
            });
            
            modelServer.listen(modelServerPort, '127.0.0.1', () => {
                console.log(`Model server running on http://127.0.0.1:${modelServerPort}`);
                resolve({ success: true, port: modelServerPort });
            });
            
        } catch (err) {
            console.error('Failed to start server:', err.message);
            resolve({ success: false, error: err.message });
        }
    });
});

// ============================================
// GMOD FOLDER OPERATIONS
// ============================================
ipcMain.handle('select-gmod-folder', async (event) => {
    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Select GMod Installation Folder',
        properties: ['openDirectory'],
        defaultPath: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\GarrysMod'
    });
    
    if (!result.canceled && result.filePaths.length > 0) {
        return { success: true, path: result.filePaths[0] };
    }
    return { success: false };
});

ipcMain.handle('file-exists', async (event, filePath) => {
    return fs.existsSync(filePath);
});

ipcMain.handle('list-models', async (event, dirPath) => {
    try {
        const models = [];
        
        function scanDir(dir, basePath = '', depth = 0) {
            if (!fs.existsSync(dir)) return;
            if (depth > 10) return; // Prevent infinite recursion
            
            try {
                const items = fs.readdirSync(dir, { withFileTypes: true });
                for (const item of items) {
                    const fullPath = path.join(dir, item.name);
                    const relativePath = path.join(basePath, item.name);
                    
                    if (item.isDirectory()) {
                        scanDir(fullPath, relativePath, depth + 1);
                    } else if (item.name.toLowerCase().endsWith('.mdl')) {
                        models.push(relativePath.replace(/\\/g, '/'));
                    }
                }
            } catch (e) {
                // Skip directories we can't read
            }
        }
        
        scanDir(dirPath);
        return { success: true, models };
    } catch (err) {
        return { success: false, error: err.message, models: [] };
    }
});

ipcMain.handle('list-addon-models', async (event, addonsPath) => {
    try {
        const models = [];
        
        if (!fs.existsSync(addonsPath)) {
            return { success: false, error: 'Addons folder not found', models: [] };
        }
        
        const addons = fs.readdirSync(addonsPath, { withFileTypes: true });
        
        for (const addon of addons) {
            if (!addon.isDirectory()) continue;
            
            const addonModelsPath = path.join(addonsPath, addon.name, 'models');
            if (!fs.existsSync(addonModelsPath)) continue;
            
            function scanDir(dir, basePath = '') {
                try {
                    const items = fs.readdirSync(dir, { withFileTypes: true });
                    for (const item of items) {
                        const fullPath = path.join(dir, item.name);
                        const relativePath = path.join(basePath, item.name);
                        
                        if (item.isDirectory()) {
                            scanDir(fullPath, relativePath);
                        } else if (item.name.toLowerCase().endsWith('.mdl')) {
                            models.push('models/' + relativePath.replace(/\\/g, '/'));
                        }
                    }
                } catch (e) {
                    // Skip directories we can't read
                }
            }
            
            scanDir(addonModelsPath);
        }
        
        return { success: true, models };
    } catch (err) {
        return { success: false, error: err.message, models: [] };
    }
});

ipcMain.handle('list-workshop-models', async (event, workshopPath) => {
    try {
        const models = [];
        const logs = [];
        
        if (!fs.existsSync(workshopPath)) {
            return { success: false, error: 'Workshop folder not found: ' + workshopPath, models: [], logs: [] };
        }
        
        logs.push('Scanning workshop path: ' + workshopPath);
        const workshopItems = fs.readdirSync(workshopPath, { withFileTypes: true });
        logs.push('Found ' + workshopItems.length + ' workshop items');
        
        function scanModelsDir(dir, basePath, modelList) {
            try {
                const items = fs.readdirSync(dir, { withFileTypes: true });
                for (const f of items) {
                    const fullPath = path.join(dir, f.name);
                    const relativePath = path.join(basePath, f.name);
                    
                    if (f.isDirectory()) {
                        scanModelsDir(fullPath, relativePath, modelList);
                    } else if (f.name.toLowerCase().endsWith('.mdl')) {
                        modelList.push('models/' + relativePath.replace(/\\/g, '/'));
                    }
                }
            } catch (e) {}
        }
        
        let scannedCount = 0;
        for (const item of workshopItems) {
            if (item.isDirectory()) {
                const itemPath = path.join(workshopPath, item.name);
                try {
                    const contents = fs.readdirSync(itemPath, { withFileTypes: true });
                    const contentNames = contents.map(c => c.name);
                    
                    // Only log first 10 addons to avoid spam
                    if (scannedCount < 10) {
                        logs.push('Addon ' + item.name + ': ' + contentNames.slice(0, 5).join(', ') + (contentNames.length > 5 ? '...' : ''));
                    }
                    
                    for (const content of contents) {
                        const contentPath = path.join(itemPath, content.name);
                        
                        if (content.isDirectory() && content.name.toLowerCase() === 'models') {
                            logs.push('Found models folder in addon ' + item.name);
                            scanModelsDir(contentPath, '', models);
                        } else if (content.name.endsWith('.gma')) {
                            if (scannedCount < 10) {
                                logs.push('Addon ' + item.name + ' has GMA (compressed)');
                            }
                        }
                    }
                    scannedCount++;
                } catch (e) {
                    logs.push('Error reading addon ' + item.name + ': ' + e.message);
                }
            }
        }
        
        logs.push('Workshop scan found ' + models.length + ' models total');
        return { success: true, models, logs };
    } catch (err) {
        return { success: false, error: err.message, models: [], logs: [] };
    }
});

// ============================================
// CROWBAR INTEGRATION
// ============================================
ipcMain.handle('select-crowbar', async (event) => {
    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Select Crowbar.exe',
        filters: [{ name: 'Executable', extensions: ['exe'] }],
        properties: ['openFile']
    });
    
    if (!result.canceled && result.filePaths.length > 0) {
        return { success: true, path: result.filePaths[0] };
    }
    return { success: false };
});

// ============================================
// AD2 FORMAT CONVERSION
// ============================================
function convertToAD2Format(dupeData) {
    const entities = {};
    const constraints = [];
    
    let headEntIndex = 1;
    let headEntPos = Vector(0, 0, 0);
    
    dupeData.entities.forEach((ent, idx) => {
        const entIndex = idx + 1;
        if (idx === 0) {
            headEntIndex = entIndex;
            headEntPos = Vector(ent.position.x, ent.position.y, ent.position.z);
        }
        
        entities[entIndex] = {
            Class: ent.class || 'prop_physics',
            Model: ent.model,
            Pos: Vector(ent.position.x, ent.position.y, ent.position.z),
            Angle: Angle(ent.rotation.x, ent.rotation.y, ent.rotation.z),
            Skin: ent.skin || 0,
            CollisionGroup: ent.collisionGroup || 0,
            PhysicsObjects: {
                0: {
                    Pos: Vector(ent.position.x, ent.position.y, ent.position.z),
                    Angle: Angle(ent.rotation.x, ent.rotation.y, ent.rotation.z),
                    Frozen: ent.frozen !== false
                }
            }
        };
    });
    
    dupeData.constraints.forEach(con => {
        constraints.push({
            Type: con.type,
            Ent1: con.ent1,
            Ent2: con.ent2,
            Bone1: con.bone1 || 0,
            Bone2: con.bone2 || 0,
            ...con.data
        });
    });
    
    return {
        Entities: entities,
        Constraints: constraints,
        HeadEnt: {
            Index: headEntIndex,
            Pos: headEntPos,
            Z: headEntPos.z || 0
        }
    };
}
