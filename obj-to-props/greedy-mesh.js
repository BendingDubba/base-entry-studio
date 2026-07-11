// Greedy Mesher with Color and Normal
// Combines adjacent filled voxels into rectangular blocks,
// computing the dominant color and surface normal for each block.

class GreedyMesher {
    /**
     * Run greedy meshing on a voxel grid
     * @param {{ grid: Uint8Array, colorGrid: Uint8Array, normalGrid: Float32Array, dims: number[], origin: number[], voxelSize: number }} voxelData
     * @returns {{ blocks: object[], stats: object }}
     */
    static mesh(voxelData) {
        const { grid, colorGrid, normalGrid, dims, origin, voxelSize } = voxelData;
        const visited = new Uint8Array(grid.length);
        const blocks = [];

        const idx = (x, y, z) => x + y * dims[0] + z * dims[0] * dims[1];

        const isFilled = (x, y, z) => {
            if (x < 0 || x >= dims[0] || y < 0 || y >= dims[1] || z < 0 || z >= dims[2]) return false;
            const i = idx(x, y, z);
            return grid[i] > 0 && !visited[i];
        };

        for (let z = 0; z < dims[2]; z++) {
            for (let y = 0; y < dims[1]; y++) {
                for (let x = 0; x < dims[0]; x++) {
                    if (!isFilled(x, y, z)) continue;

                    let ex = x, ey = y, ez = z;

                    while (ex + 1 < dims[0] && isFilled(ex + 1, y, z)) ex++;

                    let canExtendY = true;
                    while (canExtendY && ey + 1 < dims[1]) {
                        for (let ix = x; ix <= ex; ix++) {
                            if (!isFilled(ix, ey + 1, z)) { canExtendY = false; break; }
                        }
                        if (canExtendY) ey++;
                    }

                    let canExtendZ = true;
                    while (canExtendZ && ez + 1 < dims[2]) {
                        for (let iy = y; iy <= ey; iy++) {
                            for (let ix = x; ix <= ex; ix++) {
                                if (!isFilled(ix, iy, ez + 1)) { canExtendZ = false; break; }
                            }
                            if (!canExtendZ) break;
                        }
                        if (canExtendZ) ez++;
                    }

                    let rSum = 0, gSum = 0, bSum = 0, count = 0;
                    let nxSum = 0, nySum = 0, nzSum = 0;
                    let surfaceCount = 0;

                    for (let iz = z; iz <= ez; iz++) {
                        for (let iy = y; iy <= ey; iy++) {
                            for (let ix = x; ix <= ex; ix++) {
                                const i = idx(ix, iy, iz);
                                visited[i] = 1;
                                if (colorGrid) {
                                    rSum += colorGrid[i * 3];
                                    gSum += colorGrid[i * 3 + 1];
                                    bSum += colorGrid[i * 3 + 2];
                                }
                                // Accumulate normals from surface voxels
                                if (normalGrid && grid[i] === 1) {
                                    nxSum += normalGrid[i * 3];
                                    nySum += normalGrid[i * 3 + 1];
                                    nzSum += normalGrid[i * 3 + 2];
                                    surfaceCount++;
                                }
                                count++;
                            }
                        }
                    }

                    const sxv = ex - x + 1;
                    const syv = ey - y + 1;
                    const szv = ez - z + 1;

                    const cx = origin[0] + (x + sxv / 2) * voxelSize;
                    const cy = origin[1] + (y + syv / 2) * voxelSize;
                    const cz = origin[2] + (z + szv / 2) * voxelSize;

                    const sx = sxv * voxelSize;
                    const sy = syv * voxelSize;
                    const sz = szv * voxelSize;

                    const color = count > 0 ? [
                        Math.round(rSum / count),
                        Math.round(gSum / count),
                        Math.round(bSum / count)
                    ] : [200, 200, 200];

                    // Average surface normal for this block
                    let normal = [0, 1, 0]; // default up
                    if (surfaceCount > 0) {
                        const nl = Math.sqrt(nxSum * nxSum + nySum * nySum + nzSum * nzSum) || 1;
                        normal = [nxSum / nl, nySum / nl, nzSum / nl];
                    }

                    blocks.push({ x: cx, y: cy, z: cz, sx, sy, sz, color, normal });
                }
            }
        }

        let filledCount = 0;
        for (let i = 0; i < grid.length; i++) if (grid[i] > 0) filledCount++;

        return {
            blocks,
            stats: {
                totalBlocks: blocks.length,
                voxelsFilled: filledCount,
                gridDims: [...dims]
            }
        };
    }
}

module.exports = GreedyMesher;
