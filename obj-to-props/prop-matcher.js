// Prop Matcher v6 - exact coverage via guillotine packing
// Tiles every greedy-meshed block with axis-aligned PHX props so the
// occupied volume is covered exactly: no gaps, no overlaps.
//
// Packing runs on the clean nominal 12-unit grid; emitted entities are in
// REAL Source units: positions scaled by SCALE (the true PHX unit is
// 11.8625, not 12) and corrected for models whose origin is off the visual
// center. Entities carry both the placement origin (x,y,z - what gets
// exported) and the visual box (vx,vy,vz + worldS* - what gets previewed).

const { findLargestFittingProp, SCALE } = require('./prop-catalog');

const MIN_EDGE = 12;

class PropMatcher {
    /**
     * Match all blocks to GMod props.
     * @param {object[]} blocks - Array of { x, y, z, sx, sy, sz, color } (centers + dims, Source units)
     * @param {object} options
     * @returns {{ entities: object[], stats: object }}
     */
    matchAll(blocks, options = {}) {
        const maxProps = options.maxProps || 5000;
        const entities = [];

        // Fill big regions first so the prop budget goes to the bulk shape
        const sorted = [...blocks].sort((a, b) =>
            (b.sx * b.sy * b.sz) - (a.sx * a.sy * a.sz)
        );

        for (const block of sorted) {
            if (entities.length >= maxProps) break;
            this.packBox(block, entities, maxProps);
        }

        return {
            entities,
            stats: {
                totalProps: entities.length,
                inputBlocks: blocks.length,
                truncated: entities.length >= maxProps,
                propTypes: [...new Set(entities.map(e => e.model))].length
            }
        };
    }

    /**
     * Tile one box exactly with props using guillotine cuts:
     * place the largest fitting prop in the min corner, then split the
     * remaining volume into up to three sub-boxes and recurse.
     * @param {object} box - { x, y, z, sx, sy, sz, color } center + dims
     */
    packBox(box, entities, maxProps) {
        const color = box.color || [200, 200, 200];

        // Work in min-corner space; dims floored to the 12-unit grid
        const stack = [{
            x: box.x - box.sx / 2,
            y: box.y - box.sy / 2,
            z: box.z - box.sz / 2,
            sx: Math.floor(box.sx / MIN_EDGE) * MIN_EDGE,
            sy: Math.floor(box.sy / MIN_EDGE) * MIN_EDGE,
            sz: Math.floor(box.sz / MIN_EDGE) * MIN_EDGE
        }];

        while (stack.length > 0) {
            if (entities.length >= maxProps) return;

            const b = stack.pop();
            if (b.sx < MIN_EDGE || b.sy < MIN_EDGE || b.sz < MIN_EDGE) continue;

            const prop = findLargestFittingProp(b.sx, b.sy, b.sz);
            if (!prop) continue; // cannot happen while 12x12x12 exists

            // Desired visual-box center at the box's min corner (real units)
            const vx = (b.x + prop.sx / 2) * SCALE;
            const vy = (b.y + prop.sy / 2) * SCALE;
            const vz = (b.z + prop.sz / 2) * SCALE;

            entities.push({
                model: prop.model,
                // entity origin: shifted so the VISUAL box lands at (vx,vy,vz)
                // even for models whose origin is off the hull center
                x: vx - prop.offset[0],
                y: vy - prop.offset[1],
                z: vz - prop.offset[2],
                vx, vy, vz,
                pitch: prop.pitch,
                yaw: prop.yaw,
                roll: prop.roll,
                // real-world dims of the visual box (for preview/bounds)
                worldSx: prop.sx * SCALE,
                worldSy: prop.sy * SCALE,
                worldSz: prop.sz * SCALE,
                color
            });

            // Guillotine split of the remainder (disjoint by construction)
            if (b.sx - prop.sx >= MIN_EDGE) {
                stack.push({ x: b.x + prop.sx, y: b.y, z: b.z, sx: b.sx - prop.sx, sy: b.sy, sz: b.sz });
            }
            if (b.sy - prop.sy >= MIN_EDGE) {
                stack.push({ x: b.x, y: b.y + prop.sy, z: b.z, sx: prop.sx, sy: b.sy - prop.sy, sz: b.sz });
            }
            if (b.sz - prop.sz >= MIN_EDGE) {
                stack.push({ x: b.x, y: b.y, z: b.z + prop.sz, sx: prop.sx, sy: prop.sy, sz: b.sz - prop.sz });
            }
        }
    }
}

module.exports = PropMatcher;
