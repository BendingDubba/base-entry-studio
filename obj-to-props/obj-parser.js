// OBJ + MTL File Parser
// Parses Wavefront OBJ files into vertices, normals, face data, and material colors

const fs = require('fs');
const path = require('path');

class OBJParser {
    /**
     * Parse MTL file for diffuse colors
     * @param {string} mtlText - Raw MTL file content
     * @returns {Map<string, number[]>} Material name -> [r, g, b] (0-255)
     */
    static parseMTL(mtlText) {
        const materials = new Map();
        let currentName = null;

        for (const raw of mtlText.split('\n')) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;

            const parts = line.split(/\s+/);

            if (parts[0] === 'newmtl') {
                currentName = parts.slice(1).join(' ');
                materials.set(currentName, [200, 200, 200]); // default grey
            } else if (parts[0] === 'Kd' && currentName) {
                // Diffuse color (0-1 float range -> 0-255)
                materials.set(currentName, [
                    Math.round((parseFloat(parts[1]) || 0) * 255),
                    Math.round((parseFloat(parts[2]) || 0) * 255),
                    Math.round((parseFloat(parts[3]) || 0) * 255)
                ]);
            }
        }

        return materials;
    }

    /**
     * Parse an OBJ file string into mesh data with material colors
     * @param {string} text - Raw OBJ file content
     * @param {string} [objDir] - Directory of the OBJ file (for finding MTL files)
     * @returns {{ vertices, normals, faces, bounds, materials, triangleColors }}
     */
    static parse(text, objDir) {
        const vertices = [];
        const normals = [];
        const texcoords = [];
        const faces = [];
        let materials = new Map();
        let currentMaterial = null;
        const facesMaterial = []; // parallel to faces: material name per triangle

        const lines = text.split('\n');

        for (const raw of lines) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;

            const parts = line.split(/\s+/);
            const cmd = parts[0];

            switch (cmd) {
                case 'v':
                    vertices.push([
                        parseFloat(parts[1]) || 0,
                        parseFloat(parts[2]) || 0,
                        parseFloat(parts[3]) || 0
                    ]);
                    break;

                case 'vn':
                    normals.push([
                        parseFloat(parts[1]) || 0,
                        parseFloat(parts[2]) || 0,
                        parseFloat(parts[3]) || 0
                    ]);
                    break;

                case 'vt':
                    texcoords.push([
                        parseFloat(parts[1]) || 0,
                        parseFloat(parts[2]) || 0
                    ]);
                    break;

                case 'mtllib':
                    // Load material library
                    if (objDir) {
                        const mtlName = parts.slice(1).join(' ');
                        const mtlPath = path.join(objDir, mtlName);
                        try {
                            if (fs.existsSync(mtlPath)) {
                                const mtlText = fs.readFileSync(mtlPath, 'utf-8');
                                materials = this.parseMTL(mtlText);
                            }
                        } catch (e) {
                            console.warn('Could not load MTL:', mtlPath, e.message);
                        }
                    }
                    break;

                case 'usemtl':
                    currentMaterial = parts.slice(1).join(' ');
                    break;

                case 'f':
                    const face = [];
                    for (let i = 1; i < parts.length; i++) {
                        const indices = parts[i].split('/');
                        face.push({
                            v: parseInt(indices[0]) - 1,
                            vt: indices[1] ? parseInt(indices[1]) - 1 : -1,
                            vn: indices[2] ? parseInt(indices[2]) - 1 : -1
                        });
                    }
                    // Triangulate (fan)
                    for (let i = 1; i < face.length - 1; i++) {
                        faces.push([face[0], face[i], face[i + 1]]);
                        facesMaterial.push(currentMaterial);
                    }
                    break;
            }
        }

        // Compute bounding box
        const bounds = {
            min: [Infinity, Infinity, Infinity],
            max: [-Infinity, -Infinity, -Infinity]
        };

        for (const v of vertices) {
            for (let i = 0; i < 3; i++) {
                bounds.min[i] = Math.min(bounds.min[i], v[i]);
                bounds.max[i] = Math.max(bounds.max[i], v[i]);
            }
        }

        bounds.size = [
            bounds.max[0] - bounds.min[0],
            bounds.max[1] - bounds.min[1],
            bounds.max[2] - bounds.min[2]
        ];

        bounds.center = [
            (bounds.min[0] + bounds.max[0]) / 2,
            (bounds.min[1] + bounds.max[1]) / 2,
            (bounds.min[2] + bounds.max[2]) / 2
        ];

        // Build per-triangle color array [r, g, b] (0-255)
        const defaultColor = [200, 200, 200];
        const triangleColors = facesMaterial.map(matName => {
            if (matName && materials.has(matName)) {
                return materials.get(matName);
            }
            return defaultColor;
        });

        return { vertices, normals, texcoords, faces, bounds, materials, triangleColors };
    }

    /**
     * Get triangles with their colors
     * @param {object} parsed - Output from parse()
     * @returns {{ triangles: number[][][], colors: number[][] }}
     */
    static getTrianglesWithColors(parsed) {
        const triangles = [];
        const colors = [];
        const defaultColor = [200, 200, 200];

        for (let i = 0; i < parsed.faces.length; i++) {
            const face = parsed.faces[i];
            const tri = [];
            for (const idx of face) {
                if (idx.v >= 0 && idx.v < parsed.vertices.length) {
                    tri.push(parsed.vertices[idx.v]);
                }
            }
            if (tri.length === 3) {
                triangles.push(tri);
                colors.push(parsed.triangleColors[i] || defaultColor);
            }
        }
        return { triangles, colors };
    }

    /**
     * Get triangles as flat arrays (legacy, no colors)
     */
    static getTriangles(parsed) {
        return this.getTrianglesWithColors(parsed).triangles;
    }
}

module.exports = OBJParser;
