// Plays whole games against web/game.wasm through its exports, with the keys a player has.
// The bot digs only where the riddles say. Usage: node tests/playthrough.mjs [seed...]
import fs from 'node:fs';
import assert from 'node:assert/strict';

const module = new WebAssembly.Module(fs.readFileSync(new URL('../web/game.wasm', import.meta.url)));
assert.equal(WebAssembly.Module.imports(module).length, 0);
const KEY = { up: 1, down: 2, left: 4, right: 8, dig: 16, slash: 32, use: 64 };
const SIDES = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const HEADING = { north: [0, -1], 'north-east': [1, -1], east: [1, 0], 'south-east': [1, 1], south: [0, 1], 'south-west': [-1, 1], west: [-1, 0], 'north-west': [-1, -1] };
const safe = (t) => t >= 1 && t <= 4, water = (t) => t <= 1;

function play(seed) {
    const w = new WebAssembly.Instance(module, {}).exports;
    w.__wasm_call_ctors?.();
    const size = w.iob_size(), game = w.iob_new(BigInt(seed));
    const world = w.blood_alloc(size * size * 2, 16) >>> 0, floats = w.blood_alloc(8192, 16) >>> 0, text = w.blood_alloc(1024, 16) >>> 0;
    const f32 = (n) => new Float32Array(w.memory.buffer, floats, n);
    const str = (n) => new TextDecoder().decode(new Uint8Array(w.memory.buffer, text, n));
    w.iob_window(game, 0, 0, size, world, size * size, world + size * size, size * size);
    const tiles = new Uint8Array(w.memory.buffer, world, size * size).slice();
    let ticks = 0, deaths = 0;
    const hud = () => { w.iob_hud(game, floats, 32); const h = f32(20); return { x: h[0], y: h[1], health: h[2], gold: h[3], keys: h[7], phase: h[8], aboard: h[9], step: h[11], read: h[12] }; };
    const step = (keys) => {
        w.iob_step(game, 1 / 60, keys);
        assert(++ticks < 60 * 60 * 40, 'took over 40 minutes');
        if (hud().phase === 1) { deaths++; w.iob_step(game, 1 / 60, 256); return false; }
        return true;
    };
    const entities = () => { const n = w.iob_entities(game, floats, 1024), all = [...f32(n)], out = []; for (let i = 0; i < n; i += 8) out.push(all.slice(i, i + 8)); return out; };
    const at = (p) => Math.floor(p.y) * size + Math.floor(p.x);
    const search = (from, pass, done) => {
        const back = new Int32Array(size * size).fill(-1), queue = [from];
        back[from] = from;
        for (let head = 0; head < queue.length; head++) {
            const i = queue[head];
            if (done(i)) { const path = [i]; while (path[0] !== from) path.unshift(back[path[0]]); return path; }
            for (const [dx, dy] of SIDES) {
                const x = i % size + dx, y = Math.floor(i / size) + dy, n = y * size + x;
                if (x < 0 || y < 0 || x >= size || y >= size || back[n] >= 0 || !pass(tiles[n] & 15)) continue;
                back[n] = i; queue.push(n);
            }
        }
        return null;
    };
    const steer = (h, x, y) => (x > h.x + 0.06 ? KEY.right : x < h.x - 0.06 ? KEY.left : 0) | (y > h.y + 0.06 ? KEY.down : y < h.y - 0.06 ? KEY.up : 0);
    const follow = (path) => {
        for (const i of path) {
            const x = i % size + 0.5, y = Math.floor(i / size) + 0.5;
            for (let stuck = 0; ; stuck++) {
                const h = hud();
                if (Math.hypot(h.x - x, h.y - y) < 0.16) break;
                if (stuck > 240) return false;
                if (!step(steer(h, x, y))) return false;
            }
        }
        return true;
    };
    const fight = () => {
        for (let n = 0; n < 60 * 40; n++) {
            const h = hud(), foes = entities().filter((e) => e[0] === 4 && Math.hypot(e[1] - h.x, e[2] - h.y) < 9);
            if (!foes.length || h.aboard) return;
            const foe = foes.sort((a, b) => Math.hypot(a[1] - h.x, a[2] - h.y) - Math.hypot(b[1] - h.x, b[2] - h.y))[0];
            const near = Math.hypot(foe[1] - h.x, foe[2] - h.y) < 1.7;
            if (!step(near ? steer(h, foe[1], foe[2]) | (n % 2 ? KEY.slash : 0) : 0)) return;
        }
    };
    const goTo = (goal) => {
        for (let tries = 0; tries < 60; tries++) {
            const h = hud();
            if (!h.aboard && at(h) === goal) return;
            if (!h.aboard) {
                const walk = search(at(h), safe, (i) => i === goal);
                if (walk) { follow(walk); continue; }
                const ship = entities().find((e) => e[0] === 0);
                const board = search(at(h), safe, (i) => Math.hypot(i % size + 0.5 - ship[1], Math.floor(i / size) + 0.5 - ship[2]) < 1.8);
                assert(board, `seed ${seed}: no way back to the ship`);
                if (follow(board)) { step(0); step(KEY.use); step(0); }
                continue;
            }
            const shore = new Set();
            search(goal, safe, (i) => { shore.add(i); return false; });
            const sail = search(at(h), water, (i) => SIDES.some(([dx, dy]) => shore.has(i + dx + dy * size) && (tiles[i + dx + dy * size] & 15) > 1) && !failed.has(i));
            assert(sail, `seed ${seed}: no landing near the goal`);
            if (!follow(sail)) continue;
            step(0); step(KEY.use); step(0);
            if (hud().aboard || !shore.has(at(hud()))) failed.add(sail.at(-1));
        }
        assert.fail(`seed ${seed}: could not get to ${goal % size},${Math.floor(goal / size)}`);
    };
    const failed = new Set();
    const marks = new Map();
    for (let n = 0; n < w.iob_landmark_count(game); n++) { const name = str(w.iob_landmark(game, n, floats, 4, text, 1024)); const m = f32(4); marks.set(name, [m[1], m[2]]); }
    for (let n = 0; n < 6; n++) {
        for (let tries = 0; !hud().read || hud().step !== n; tries++) {
            assert(tries < 20, `seed ${seed}: message ${n} not picked up`);
            const message = entities().find((e) => e[0] === 1 || e[0] === 2);
            assert(message && message[7] === n, `seed ${seed}: message ${n} is not out`);
            goTo(at({ x: message[1], y: message[2] }));
            step(0);
        }
        const riddle = str(w.iob_riddle(game, n, text, 1024));
        const [, paces, heading] = riddle.match(/March (\d+) paces ([a-z-]+)\./);
        const [name, mark] = [...marks].find(([name]) => riddle.includes(name));
        assert(name);
        const chest = (mark[1] + HEADING[heading][1] * paces) * size + mark[0] + HEADING[heading][0] * paces;
        for (let tries = 0; hud().step === n && hud().phase !== 2; tries++) {
            assert(tries < 20, `seed ${seed}: chest ${n} was not at ${paces} ${heading} of ${name}`);
            goTo(chest);
            fight();
            step(0); step(KEY.dig);
            for (let i = 0; i < 70; i++) step(0);
            fight();
            if (n === 5 && hud().phase === 0) { step(KEY.use); }
        }
    }
    const end = hud();
    assert.equal(end.phase, 2);
    assert.equal(end.keys, 3);
    return `seed ${seed}: won with ${end.gold} gold in ${(ticks / 3600).toFixed(1)} min, ${deaths} deaths, ${(w.memory.buffer.byteLength / 1048576).toFixed(1)} MiB`;
}

const seeds = process.argv.length > 2 ? process.argv.slice(2) : [1, 2, 3, 4, 5, 6, 7, 8];
for (const seed of seeds) console.log(play(seed));
