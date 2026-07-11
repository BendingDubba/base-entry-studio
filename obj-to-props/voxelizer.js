// Mesh Voxelizer with Color and Normal Support
// Converts triangle mesh into a 3D voxel grid, storing color and surface normal per voxel.

class Voxelizer {
    /**
     * Voxelize a triangle mesh, storing color and normal per voxel
     * @param {number[][][]} triangles
     * @param {number[][]} colors - Per-triangle color [r,g,b] (0-255)
     * @param {object} bounds - { min: [x,y,z], max: [x,y,z] }
     * @param {number} voxelSize
     * @param {boolean} fillInterior
     * @returns {{ grid, colorGrid, normalGrid, dims, origin, voxelSize }}
     */
    static voxelize(triangles, colors, bounds, voxelSize, fillInterior = true) {
        // Handle legacy call without colors
        if (!Array.isArray(colors) || (colors.length > 0 && typeof colors[0] === 'number')) {
            fillInterior = voxelSize !== undefined ? voxelSize : true;
            voxelSize = bounds;
            bounds = colors;
            colors = null;
        }

        const pad = voxelSize;
        const origin = [
            bounds.min[0] - pad,
            bounds.min[1] - pad,
            bounds.min[2] - pad
        ];

        const dims = [
            Math.ceil((bounds.max[0] - bounds.min[0] + 2 * pad) / voxelSize) + 1,
            Math.ceil((bounds.max[1] - bounds.min[1] + 2 * pad) / voxelSize) + 1,
            Math.ceil((bounds.max[2] - bounds.min[2] + 2 * pad) / voxelSize) + 1
        ];

        const totalVoxels = dims[0] * dims[1] * dims[2];
        // Caller is expected to pick a voxel size that keeps the grid sane;
        // this guard prevents runaway allocations instead of silently
        // truncating the model like the old per-axis clamp did.
        if (totalVoxels > 100_000_000) {
            throw new Error(`Voxel grid too large (${dims.join('x')}) - increase voxel size`);
        }
        const grid = new Uint8Array(totalVoxels);
        const colorGrid = new Uint8Array(totalVoxels * 3);
        // Store accumulated normals per voxel (float, nx/ny/nz)
        const normalGrid = new Float32Array(totalVoxels * 3);

        const idx = (x, y, z) => x + y * dims[0] + z * dims[0] * dims[1];

        // Step 1: Rasterize triangles, storing color and normal
        for (let ti = 0; ti < triangles.length; ti++) {
            const tri = triangles[ti];
            const color = colors ? colors[ti] : [200, 200, 200];

            // Compute face normal
            const v0 = tri[0], v1 = tri[1], v2 = tri[2];
            const ax = v1[0] - v0[0], ay = v1[1] - v0[1], az = v1[2] - v0[2];
            const bx = v2[0] - v0[0], by = v2[1] - v0[1], bz = v2[2] - v0[2];
            let nx = ay * bz - az * by;
            let ny = az * bx - ax * bz;
            let nz = ax * by - ay * bx;
            const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
            nx /= len; ny /= len; nz /= len;

            this._rasterizeTriangle(tri, color, [nx, ny, nz], grid, colorGrid, normalGrid, dims, origin, voxelSize, idx);
        }

        if (fillInterior) {
            this._floodFillExterior(grid, dims, idx);

            for (let i = 0; i < totalVoxels; i++) {
                if (grid[i] === 0) {
                    grid[i] = 2; // interior
                } else if (grid[i] === 3) {
                    grid[i] = 0; // exterior -> empty
                }
            }

            this._propagateColors(grid, colorGrid, dims, idx);
        }

        return { grid, colorGrid, normalGrid, dims, origin, voxelSize };
    }

    static _rasterizeTriangle(tri, color, normal, grid, colorGrid, normalGrid, dims, origin, voxelSize, idx) {
        const minV = [Infinity, Infinity, Infinity];
        const maxV = [-Infinity, -Infinity, -Infinity];

        for (const v of tri) {
            for (let i = 0; i < 3; i++) {
                const vc = (v[i] - origin[i]) / voxelSize;
                minV[i] = Math.min(minV[i], vc);
                maxV[i] = Math.max(maxV[i], vc);
            }
        }

        const startX = Math.max(0, Math.floor(minV[0]));
        const startY = Math.max(0, Math.floor(minV[1]));
        const startZ = Math.max(0, Math.floor(minV[2]));
        const endX = Math.min(dims[0] - 1, Math.ceil(maxV[0]));
        const endY = Math.min(dims[1] - 1, Math.ceil(maxV[1]));
        const endZ = Math.min(dims[2] - 1, Math.ceil(maxV[2]));

        for (let z = startZ; z <= endZ; z++) {
            for (let y = startY; y <= endY; y++) {
                for (let x = startX; x <= endX; x++) {
                    const cx = origin[0] + (x + 0.5) * voxelSize;
                    const cy = origin[1] + (y + 0.5) * voxelSize;
                    const cz = origin[2] + (z + 0.5) * voxelSize;

                    if (this._triangleBoxOverlap([cx, cy, cz], voxelSize / 2, tri)) {
                        const i = idx(x, y, z);
                        grid[i] = 1;
                        colorGrid[i * 3] = color[0];
                        colorGrid[i * 3 + 1] = color[1];
                        colorGrid[i * 3 + 2] = color[2];
                        // Accumulate normal (will average later)
                        normalGrid[i * 3] += normal[0];
                        normalGrid[i * 3 + 1] += normal[1];
                        normalGrid[i * 3 + 2] += normal[2];
                    }
                }
            }
        }
    }

    static _triangleBoxOverlap(center, halfSize, tri) {
        const v0 = [tri[0][0] - center[0], tri[0][1] - center[1], tri[0][2] - center[2]];
        const v1 = [tri[1][0] - center[0], tri[1][1] - center[1], tri[1][2] - center[2]];
        const v2 = [tri[2][0] - center[0], tri[2][1] - center[1], tri[2][2] - center[2]];
        const h = halfSize;

        for (let i = 0; i < 3; i++) {
            const triMin = Math.min(v0[i], v1[i], v2[i]);
            const triMax = Math.max(v0[i], v1[i], v2[i]);
            if (triMin > h || triMax < -h) return false;
        }

        const e0 = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]];
        const e1 = [v2[0] - v1[0], v2[1] - v1[1], v2[2] - v1[2]];
        const n = [
            e0[1] * e1[2] - e0[2] * e1[1],
            e0[2] * e1[0] - e0[0] * e1[2],
            e0[0] * e1[1] - e0[1] * e1[0]
        ];

        const d = n[0] * v0[0] + n[1] * v0[1] + n[2] * v0[2];
        const r = h * (Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]));
        if (d > r || d < -r) return false;

        const edges = [e0, e1, [v0[0] - v2[0], v0[1] - v2[1], v0[2] - v2[2]]];
        const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

        for (const edge of edges) {
            for (const axis of axes) {
                const a = [
                    edge[1] * axis[2] - edge[2] * axis[1],
                    edge[2] * axis[0] - edge[0] * axis[2],
                    edge[0] * axis[1] - edge[1] * axis[0]
                ];
                const mag = Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]);
                if (mag < 1e-10) continue;

                const p0 = a[0] * v0[0] + a[1] * v0[1] + a[2] * v0[2];
                const p1 = a[0] * v1[0] + a[1] * v1[1] + a[2] * v1[2];
                const p2 = a[0] * v2[0] + a[1] * v2[1] + a[2] * v2[2];
                const triMin = Math.min(p0, p1, p2);
                const triMax = Math.max(p0, p1, p2);
                const boxR = h * (Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]));
                if (triMin > boxR || triMax < -boxR) return false;
            }
        }
        return true;
    }

    static _floodFillExterior(grid, dims, idx) {
        const queue = [];
        for (let z = 0; z < dims[2]; z++) {
            for (let y = 0; y < dims[1]; y++) {
                for (let x = 0; x < dims[0]; x++) {
                    if (x === 0 || x === dims[0] - 1 ||
                        y === 0 || y === dims[1] - 1 ||
                        z === 0 || z === dims[2] - 1) {
                        const i = idx(x, y, z);
                        if (grid[i] === 0) {
                            grid[i] = 3;
                            queue.push(x, y, z);
                        }
                    }
                }
            }
        }

        const offsets = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
        let head = 0;
        while (head < queue.length) {
            const px = queue[head++], py = queue[head++], pz = queue[head++];
            for (const [dx, dy, dz] of offsets) {
                const nx = px + dx, ny = py + dy, nz = pz + dz;
                if (nx < 0 || nx >= dims[0] || ny < 0 || ny >= dims[1] || nz < 0 || nz >= dims[2]) continue;
                const ni = idx(nx, ny, nz);
                if (grid[ni] === 0) {
                    grid[ni] = 3;
                    queue.push(nx, ny, nz);
                }
            }
        }
    }

    static _propagateColors(grid, colorGrid, dims, idx) {
        const queue = [];
        const visited = new Uint8Array(grid.length);

        for (let z = 0; z < dims[2]; z++) {
            for (let y = 0; y < dims[1]; y++) {
                for (let x = 0; x < dims[0]; x++) {
                    const i = idx(x, y, z);
                    if (grid[i] === 1) {
                        visited[i] = 1;
                        queue.push(x, y, z);
                    }
                }
            }
        }

        const offsets = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
        let head = 0;
        while (head < queue.length) {
            const px = queue[head++], py = queue[head++], pz = queue[head++];
            const pi = idx(px, py, pz);
            for (const [dx, dy, dz] of offsets) {
                const nx = px + dx, ny = py + dy, nz = pz + dz;
                if (nx < 0 || nx >= dims[0] || ny < 0 || ny >= dims[1] || nz < 0 || nz >= dims[2]) continue;
                const ni = idx(nx, ny, nz);
                if (grid[ni] === 2 && !visited[ni]) {
                    visited[ni] = 1;
                    colorGrid[ni * 3] = colorGrid[pi * 3];
                    colorGrid[ni * 3 + 1] = colorGrid[pi * 3 + 1];
                    colorGrid[ni * 3 + 2] = colorGrid[pi * 3 + 2];
                    queue.push(nx, ny, nz);
                }
            }
        }
    }

    static countFilled(voxelData) {
        let count = 0;
        for (let i = 0; i < voxelData.grid.length; i++) {
            if (voxelData.grid[i] > 0) count++;
        }
        return count;
    }
}

module.exports = Voxelizer;
