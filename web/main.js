// Isle of Blood: drawing, sound and input. Every rule lives in Blood (../src); this file reads
// flat typed arrays out of WebAssembly memory.

const $ = (id) => document.getElementById(id);
const TICK = 1 / 60;

// ── Mirrors of the Blood tables ────────────────────────────────────────────────────────────────

const KEY = { up: 1, down: 2, left: 4, right: 8, dig: 16, slash: 32, use: 64, lantern: 128, revive: 256 };
const T = { deep: 0, reef: 1, sand: 2, jungle: 3, temple: 4, skull: 5, quick: 6, wall: 7, wreck: 8, idol: 9 };
const E = { ship: 0, bottle: 1, tablet: 2, chest: 3, skeleton: 4, player: 5 };
const CUE = ['', 'ping', 'stroke', 'hole', 'chest', 'stash', 'key', 'message', 'rise', 'rattle', 'slash', 'clash',
    'shatter', 'hurt', 'death', 'victory', 'board', 'ashore', 'locked', 'sinking', 'blocked', 'lantern'];
const HUD = ['x', 'y', 'health', 'gold', 'needle', 'hasGoal', 'signal', 'keys', 'phase', 'aboard', 'lantern', 'step',
    'read', 'markX', 'markY', 'fogVersion', 'canBoard', 'moving', 'sinking', 'time'];
const PHASE = { playing: 0, dead: 1, won: 2 };
const STEPS = 6;
const DUG = 128, UNKNOWN = 255;

// ── The WebAssembly side ───────────────────────────────────────────────────────────────────────

const CAP = { window: 4096, entities: 1024, particles: 1024, events: 128, hud: 32, text: 1024 };
let wasm, size, game = 0n;
let block = 0, at = {}, view = {};

async function boot() {
    const reply = await fetch('game.wasm');
    if (!reply.ok) throw new Error('game.wasm is missing: run ./build.sh');
    wasm = (await WebAssembly.instantiate(await reply.arrayBuffer(), {})).instance.exports;
    wasm.__wasm_call_ctors?.();
    size = wasm.iob_size();
    // One block shared for the whole session, floats first so they stay aligned.
    let end = 0;
    const place = (name, bytes) => { at[name] = end; end += bytes; };
    for (const name of ['entities', 'particles', 'events', 'hud']) place(name, CAP[name] * 4);
    place('map', CAP.window);
    place('fog', CAP.window);
    place('text', CAP.text);
    place('chart', size * size);
    block = wasm.blood_alloc(end, 16) >>> 0;
    if (!block) throw new Error('out of memory');
    for (const name in at) at[name] += block;
}

/** Typed arrays over wasm memory, remade whenever the memory grows. */
function views() {
    const { buffer } = wasm.memory;
    if (view.buffer !== buffer) {
        view = { buffer };
        for (const name of ['entities', 'particles', 'events', 'hud']) view[name] = new Float32Array(buffer, at[name], CAP[name]);
        for (const name of ['map', 'fog']) view[name] = new Uint8Array(buffer, at[name], CAP.window);
        view.text = new Uint8Array(buffer, at.text, CAP.text);
        view.chart = new Uint8Array(buffer, at.chart, size * size);
    }
    return view;
}

const decoder = new TextDecoder();
const readText = (length) => decoder.decode(views().text.slice(0, length));
const riddle = (n) => readText(wasm.iob_riddle(game, n, at.text, CAP.text));

function readHud() {
    wasm.iob_hud(game, at.hud, CAP.hud);
    const { hud } = views();
    return Object.fromEntries(HUD.map((name, i) => [name, hud[i]]));
}

function readLandmarks() {
    const marks = [];
    for (let n = 0; n < wasm.iob_landmark_count(game); n++) {
        const name = readText(wasm.iob_landmark(game, n, at.hud, 4, at.text, CAP.text));
        const [kind, x, y, known] = views().hud;
        marks.push({ name, kind, x, y, known: known > 0 });
    }
    return marks;
}

// ── Sound ──────────────────────────────────────────────────────────────────────────────────────

const sound = {
    ctx: null, out: null, muted: false, noise: null, surf: null,

    start() {
        if (this.ctx) return void this.ctx.resume();
        const ctx = this.ctx = new AudioContext();
        this.out = ctx.createGain();
        this.out.gain.value = this.muted ? 0 : 0.7;
        this.out.connect(ctx.destination);
        this.noise = ctx.createBuffer(1, ctx.sampleRate * 4, ctx.sampleRate);
        const data = this.noise.getChannelData(0);
        for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
        this.surf = ctx.createGain();
        this.surf.gain.value = 0.1;
        this.surf.connect(this.out);
        // Two layers of filtered noise that swell out of step, like waves on a beach.
        for (const [pitch, rate] of [[380, 0.11], [900, 0.17]]) {
            const source = ctx.createBufferSource();
            source.buffer = this.noise;
            source.loop = true;
            source.playbackRate.value = 0.6;
            const filter = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: pitch });
            const swell = new GainNode(ctx, { gain: 0.5 });
            const lfo = new OscillatorNode(ctx, { frequency: rate });
            const depth = new GainNode(ctx, { gain: 0.4 });
            lfo.connect(depth).connect(swell.gain);
            source.connect(filter).connect(swell).connect(this.surf);
            source.start();
            lfo.start();
        }
    },

    toggle() {
        this.muted = !this.muted;
        this.out?.gain.setTargetAtTime(this.muted ? 0 : 0.7, this.ctx.currentTime, 0.03);
    },

    tide(level) { this.surf?.gain.setTargetAtTime(level, this.ctx.currentTime, 0.8); },

    envelope(gain, when, length) {
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.0001, when);
        g.gain.exponentialRampToValueAtTime(gain, when + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, when + length);
        g.connect(this.out);
        return g;
    },

    tone(from, { to = from, gain = 0.2, length = 0.2, delay = 0, type = 'sine' } = {}) {
        if (!this.ctx) return;
        const when = this.ctx.currentTime + delay;
        const osc = new OscillatorNode(this.ctx, { type, frequency: from });
        osc.frequency.exponentialRampToValueAtTime(to, when + length);
        osc.connect(this.envelope(gain, when, length));
        osc.start(when);
        osc.stop(when + length);
    },

    hiss(pitch, { to = pitch, gain = 0.3, length = 0.2, delay = 0, type = 'bandpass', q = 1 } = {}) {
        if (!this.ctx) return;
        const when = this.ctx.currentTime + delay;
        const source = this.ctx.createBufferSource();
        source.buffer = this.noise;
        const filter = new BiquadFilterNode(this.ctx, { type, frequency: pitch, Q: q });
        filter.frequency.exponentialRampToValueAtTime(to, when + length);
        source.connect(filter).connect(this.envelope(gain, when, length));
        source.start(when, Math.random() * 3);
        source.stop(when + length);
    },

    bones(count, gain) {
        for (let i = 0; i < count; i++) {
            const delay = i * 0.055 + Math.random() * 0.03;
            this.hiss(1400 + Math.random() * 1800, { gain, length: 0.045, delay, q: 9 });
            this.tone(500 + Math.random() * 500, { gain: gain * 0.25, length: 0.04, delay, type: 'square' });
        }
    },

    chime(notes, gap = 0.09) {
        notes.forEach((note, i) => {
            this.tone(note, { gain: 0.16, length: 0.9, delay: i * gap });
            this.tone(note * 2.01, { gain: 0.05, length: 0.6, delay: i * gap });
        });
    },
};

const CUE_SOUND = {
    ping: (v) => sound.tone(900 + 700 * v, { gain: 0.05 + 0.1 * v, length: 0.09 }),
    stroke: () => { sound.hiss(700, { to: 220, gain: 0.7, length: 0.17, type: 'lowpass' }); sound.hiss(3200, { gain: 0.12, length: 0.06 }); },
    hole: () => sound.tone(150, { to: 80, gain: 0.25, length: 0.2, type: 'triangle' }),
    chest: () => { sound.tone(120, { to: 210, gain: 0.1, length: 0.35, type: 'sawtooth' }); sound.chime([523, 659, 784, 1047, 1319]); },
    stash: () => sound.chime([988, 1319], 0.07),
    key: () => setTimeout(() => sound.chime([1175, 1568, 2349], 0.12), 550),
    message: () => { sound.hiss(2600, { to: 900, gain: 0.25, length: 0.35 }); sound.chime([440, 554, 659], 0.12); },
    rise: () => { sound.tone(70, { to: 45, gain: 0.35, length: 0.8, type: 'sawtooth' }); sound.bones(6, 0.35); },
    rattle: () => sound.bones(4, 0.2),
    slash: () => sound.hiss(900, { to: 3800, gain: 0.3, length: 0.14 }),
    clash: () => { sound.tone(1900, { to: 1300, gain: 0.12, length: 0.15, type: 'square' }); sound.bones(2, 0.4); },
    shatter: () => sound.bones(12, 0.5),
    hurt: () => sound.tone(230, { to: 90, gain: 0.35, length: 0.22, type: 'sawtooth' }),
    death: () => [330, 262, 208, 131].forEach((n, i) => sound.tone(n, { gain: 0.25, length: 0.6, delay: i * 0.28, type: 'triangle' })),
    victory: () => sound.chime([392, 523, 659, 784, 1047, 784, 1047, 1319, 1568], 0.15),
    board: () => { sound.tone(110, { to: 150, gain: 0.2, length: 0.4, type: 'sawtooth' }); sound.hiss(500, { gain: 0.3, length: 0.5 }); },
    ashore: () => sound.hiss(600, { to: 300, gain: 0.4, length: 0.3 }),
    locked: () => [0, 0.12].forEach((delay) => sound.tone(180, { gain: 0.3, length: 0.08, delay, type: 'square' })),
    sinking: () => sound.hiss(300, { to: 120, gain: 0.5, length: 0.7, type: 'lowpass' }),
    blocked: () => sound.tone(140, { gain: 0.15, length: 0.09, type: 'square' }),
    lantern: () => sound.hiss(4200, { gain: 0.15, length: 0.1 }),
};

// ── Pixel tiles ────────────────────────────────────────────────────────────────────────────────

/** A repeatable random number in 0..1 for a tile. */
function hash(x, y, salt = 0) {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(salt + 1, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1103515245);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const PX = 16;
const VARIANTS = 4;

function sprite(w, h, draw) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const c = canvas.getContext('2d');
    draw((color, x, y, dx = 1, dy = 1) => { c.fillStyle = color; c.fillRect(x, y, dx, dy); }, c);
    return canvas;
}

const GROUND = {
    [T.deep]: ['#123a5c', ['#0f3352', '#164468']],
    [T.reef]: ['#2f8f98', ['#3aa3a6', '#27808c']],
    [T.sand]: ['#e2c48a', ['#d4b277', '#edd4a0', '#c9a568']],
    [T.jungle]: ['#4c7a3a', ['#406b32', '#5c8c45', '#365c2b']],
    [T.temple]: ['#8d8a7c', ['#7c796c', '#9b9889']],
    [T.quick]: ['#b08a52', ['#9c7843', '#bf9a62']],
};
for (const [stone, floor] of [[T.wall, T.temple], [T.skull, T.sand], [T.wreck, T.sand], [T.idol, T.sand]]) GROUND[stone] = GROUND[floor];

const ground = Object.fromEntries(Object.entries(GROUND).map(([tile, [base, specks]]) => [tile,
    Array.from({ length: VARIANTS }, (_, v) => sprite(PX, PX, (p) => {
        p(base, 0, 0, PX, PX);
        for (let i = 0; i < 16; i++) {
            const x = Math.floor(hash(i, v, +tile) * PX), y = Math.floor(hash(v, i, +tile + 50) * PX);
            p(specks[i % specks.length], x, y, i % 3 ? 1 : 2, 1);
        }
        if (GROUND[tile] === GROUND[T.temple]) {
            p('#6b685c', 0, 7, PX, 1); p('#6b685c', 0, 15, PX, 1);
            p('#6b685c', v % 2 ? 4 : 9, 0, 1, 7); p('#6b685c', v % 2 ? 11 : 3, 8, 1, 7);
            if (v === 0) p('#5f7f46', 2, 9, 4, 2);
        }
        if (+tile === T.quick) for (let r = 0; r < 3; r++) p('#8a6836', 3 + r, 4 + r * 3, 10 - r * 2, 1);
    }))]));

const hole = sprite(PX, PX, (p) => {
    p('#c39d62', 2, 3, 12, 10); p('#8a6636', 3, 4, 10, 8); p('#3a2712', 4, 5, 8, 6); p('#20140a', 5, 6, 6, 4);
    p('#d6b57c', 1, 11, 4, 2); p('#d6b57c', 11, 2, 3, 2);
});

const fern = [0, 1].map((v) => sprite(PX, PX, (p) => {
    for (let i = 0; i < 6; i++) {
        const x = 1 + Math.floor(hash(i, v, 9) * 12), y = 3 + Math.floor(hash(v, i, 8) * 9);
        p('#2f5426', x, y + 1, 3, 2); p('#6fa04f', x, y, 1, 2); p('#5c8c45', x + 2, y, 1, 2);
    }
}));

const palm = [0, 1].map((v) => sprite(32, 36, (p) => {
    p('#0004', 9, 32, 14, 3);
    for (let i = 0; i < 18; i++) p(i % 3 ? '#7a5732' : '#5e4125', 15 + Math.round(Math.sin(i / 7 + v) * 2), 15 + i, 3, 1);
    const fronds = [[-1, -0.5], [1, -0.5], [-1, 0.15], [1, 0.15], [-0.5, -1], [0.6, -1], [-0.6, 0.7], [0.7, 0.7]];
    fronds.forEach(([dx, dy], n) => {
        for (let i = 0; i < 12; i++) {
            const x = 16 + dx * i, y = 13 + dy * i * 0.8 + (i * i) / 26;
            p(n % 2 ? '#3c7031' : '#2f5b28', Math.round(x) - 1, Math.round(y), 3, 3);
            if (i % 2) p('#72a94d', Math.round(x), Math.round(y), 2, 1);
        }
    });
    p('#6b4423', 14, 14, 2, 2); p('#6b4423', 17, 15, 2, 2);
}));

const wall = sprite(PX, 26, (p) => {
    p('#5a574c', 0, 10, 16, 16); p('#a5a190', 0, 0, 16, 11); p('#bcb8a6', 1, 1, 14, 2);
    p('#454238', 0, 17, 16, 1); p('#454238', 7, 11, 1, 6); p('#454238', 3, 18, 1, 8); p('#454238', 12, 18, 1, 8);
    p('#5f7f46', 2, 9, 5, 3); p('#4c6a38', 4, 12, 2, 4);
});

const skull = sprite(56, 56, (p) => {
    p('#0004', 6, 47, 44, 6);
    p('#b9b2a0', 10, 8, 36, 28); p('#b9b2a0', 6, 14, 44, 16); p('#b9b2a0', 14, 34, 28, 14);
    p('#d8d2c0', 12, 6, 30, 8); p('#d8d2c0', 8, 13, 10, 8); p('#8f8878', 10, 30, 6, 6); p('#8f8878', 40, 28, 7, 8);
    p('#1a1512', 13, 19, 11, 11); p('#1a1512', 32, 19, 11, 11); p('#b3261e', 17, 24, 3, 3); p('#b3261e', 36, 24, 3, 3);
    p('#1a1512', 26, 30, 4, 6); p('#1a1512', 15, 39, 26, 6);
    for (let i = 0; i < 6; i++) p('#d8d2c0', 16 + i * 4, 38, 3, 4 + (i % 2) * 2);
    p('#5f7f46', 6, 42, 9, 6); p('#5f7f46', 38, 44, 10, 4);
});

const wreck = sprite(44, 40, (p) => {
    p('#0004', 2, 32, 40, 5);
    for (let i = 0; i < 6; i++) { p('#4b3018', 4 + i * 6, 14 - Math.abs(i - 3), 3, 20); p('#6d4928', 4 + i * 6, 14 - Math.abs(i - 3), 1, 18); }
    p('#5b3b1f', 1, 26, 42, 4); p('#7d5733', 1, 25, 42, 2); p('#5b3b1f', 5, 31, 34, 3);
    p('#5b3b1f', 24, 0, 3, 26); p('#4b3018', 14, 5, 22, 2); p('#8b1d18', 27, 7, 9, 8); p('#6d1512', 30, 13, 4, 5);
});

const idol = sprite(20, 40, (p) => {
    p('#0004', 1, 34, 18, 4); p('#5d5a50', 3, 4, 14, 32); p('#7f7b6d', 4, 3, 10, 32); p('#938f80', 4, 3, 3, 30);
    p('#2a2722', 5, 11, 4, 3); p('#2a2722', 11, 11, 4, 3); p('#4d4a41', 8, 13, 3, 8); p('#2a2722', 6, 24, 8, 3);
    p('#b3261e', 6, 14, 1, 7); p('#b3261e', 12, 14, 1, 7); p('#d9a441', 4, 5, 12, 2);
});

const bottle = sprite(16, 16, (p) => {
    p('#4f9b6a', 4, 6, 7, 7); p('#7cc795', 5, 7, 2, 5); p('#4f9b6a', 10, 4, 3, 3); p('#a87442', 12, 2, 3, 3); p('#efe0b6', 7, 8, 3, 4);
});

const tablet = sprite(16, 20, (p) => {
    p('#0004', 1, 17, 14, 2); p('#a19c8a', 2, 3, 12, 15); p('#bdb8a5', 3, 1, 10, 3);
    for (let i = 0; i < 5; i++) p('#57534a', 4, 5 + i * 2, 5 + ((i * 3) % 4), 1);
    p('#b3261e', 9, 14, 3, 2);
});

const chests = [0, 1].map((open) => sprite(20, 20, (p) => {
    p('#0005', 1, 16, 18, 3);
    if (open) { p('#5b3517', 2, 1, 16, 7); p('#38200d', 3, 3, 14, 5); p('#f3c14b', 3, 7, 14, 4); p('#ffe58f', 5, 6, 3, 2); p('#ffe58f', 11, 6, 4, 1); }
    else { p('#7a4a22', 2, 4, 16, 6); p('#94602f', 3, 4, 14, 2); }
    p('#6a3e1b', 2, 10, 16, 8); p('#d9a441', 2, 9, 16, 1); p('#d9a441', 4, 10, 1, 8); p('#d9a441', 15, 10, 1, 8); p('#f3c14b', 9, 10, 3, 4);
}));

// ── Drawing the world ──────────────────────────────────────────────────────────────────────────

const canvas = $('view');
const c = canvas.getContext('2d');
const shadeCanvas = document.createElement('canvas');
const shadeCtx = shadeCanvas.getContext('2d');
let tilePx = 48, cols = 0, rows = 0, ratio = 1;
let shade = new Float32Array(0);
let camera = { x: 0, y: 0 }, shake = 0;
let popups = [];

function resize() {
    ratio = Math.min(devicePixelRatio || 1, 2);
    const { innerWidth: w, innerHeight: h } = window;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    tilePx = Math.ceil(Math.max(w / 30, h / 18, 40) * ratio / 4) * 4;
    cols = Math.ceil(canvas.width / tilePx) + 4;
    rows = Math.ceil(canvas.height / tilePx) + 5;
    shadeCanvas.width = cols;
    shadeCanvas.height = rows;
}

function drawWater(tile, x, y, sx, sy, time, land) {
    const phase = hash(x, y) * 6.28;
    const swell = Math.sin(time * 1.1 + x * 0.7 + y * 0.4 + phase * 0.3);
    c.fillStyle = tile === T.deep ? '#6fb3d6' : '#c9f3ec';
    const u = tilePx / PX;
    if (swell > 0.45) {
        c.globalAlpha = (swell - 0.45) * (tile === T.deep ? 0.45 : 0.75);
        const drift = Math.floor((time * 2 + phase) % 8);
        c.fillRect(sx + (2 + drift) * u, sy + 6 * u, 5 * u, u);
        c.fillRect(sx + (4 + drift) * u, sy + 7 * u, 3 * u, u);
    }
    // Foam laps at each side that touches land.
    const lap = (1.6 + Math.sin(time * 1.6 + x + y)) * u;
    c.fillStyle = '#f4fbf4';
    c.globalAlpha = 0.6;
    if (land(x, y - 1)) c.fillRect(sx, sy, tilePx, lap);
    if (land(x, y + 1)) c.fillRect(sx, sy + tilePx - lap, tilePx, lap);
    if (land(x - 1, y)) c.fillRect(sx, sy, lap, tilePx);
    if (land(x + 1, y)) c.fillRect(sx + tilePx - lap, sy, lap, tilePx);
    c.globalAlpha = 1;
}

/** Draws `image` standing on the tile point (x, y), its feet at the bottom centre. */
function stand(image, x, y, scale = 1) {
    const u = (tilePx / PX) * scale;
    const [sx, sy] = toScreen(x, y);
    c.drawImage(image, Math.round(sx - (image.width * u) / 2), Math.round(sy - image.height * u), image.width * u, image.height * u);
}

const toScreen = (x, y) => [
    Math.round((x - camera.x) * tilePx + canvas.width / 2),
    Math.round((y - camera.y) * tilePx + canvas.height / 2),
];

function drawWorld(hud, time) {
    const left = Math.floor(camera.x - canvas.width / 2 / tilePx) - 1;
    const top = Math.floor(camera.y - canvas.height / 2 / tilePx) - 1;
    const count = cols * rows;
    wasm.iob_window(game, left, top, cols, at.map, count, at.fog, count);
    const floats = wasm.iob_entities(game, at.entities, CAP.entities);
    const dust = wasm.iob_particles(game, at.particles, CAP.particles);
    const { map, fog, entities, particles } = views();

    c.setTransform(1, 0, 0, 1, 0, 0);
    c.imageSmoothingEnabled = false;
    c.fillStyle = '#070b16';
    c.fillRect(0, 0, canvas.width, canvas.height);
    if (shake > 0) c.translate((Math.random() - 0.5) * shake * 14 * ratio, (Math.random() - 0.5) * shake * 14 * ratio);

    const tileAt = (x, y) => {
        const i = x - left, j = y - top;
        return i < 0 || j < 0 || i >= cols || j >= rows ? T.deep : map[j * cols + i] & 15;
    };
    const land = (x, y) => tileAt(x, y) > T.reef;
    const tall = [];
    for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
            const n = j * cols + i;
            const x = left + i, y = top + j, tile = map[n] & 15;
            const [sx, sy] = toScreen(x, y);
            const v = Math.floor(hash(x, y) * VARIANTS);
            c.drawImage(ground[tile][v], sx, sy, tilePx, tilePx);
            if (tile <= T.reef) drawWater(tile, x, y, sx, sy, time, land);
            if (tile === T.quick) {
                c.strokeStyle = '#7d5c2e';
                c.lineWidth = tilePx / 24;
                c.globalAlpha = 0.5;
                c.beginPath();
                c.arc(sx + tilePx / 2, sy + tilePx / 2, tilePx * (0.12 + ((time * 0.25 + hash(x, y)) % 1) * 0.3), 0, 6.3);
                c.stroke();
                c.globalAlpha = 1;
            }
            // Bare ground is drawn even where unseen, so the shade has something to fade over.
            if (!fog[n]) continue;
            if (map[n] & DUG) { c.drawImage(hole, sx, sy, tilePx, tilePx); continue; }
            if (tile === T.jungle) {
                if (hash(x, y, 5) < 0.36) tall.push({ y: y + 0.8, draw: () => stand(palm[v % 2], x + 0.5, y + 0.95, 0.9 + hash(x, y, 6) * 0.25) });
                else c.drawImage(fern[v % 2], sx, sy, tilePx, tilePx);
            }
            if (tile === T.wall) tall.push({ y: y + 1, draw: () => stand(wall, x + 0.5, y + 1) });
            if (tile === T.wreck) tall.push({ y: y + 1, draw: () => stand(wreck, x + 0.5, y + 1.2) });
            if (tile === T.idol) tall.push({ y: y + 1, draw: () => stand(idol, x + 0.5, y + 1.1) });
            // A skull rock is five tiles in a cross: draw it once, from its lowest tile.
            if (tile === T.skull && tileAt(x, y - 1) === T.skull && tileAt(x, y + 1) !== T.skull && tileAt(x - 1, y - 1) === T.skull && tileAt(x + 1, y - 1) === T.skull)
                tall.push({ y: y + 1, draw: () => stand(skull, x + 0.5, y + 1.15) });
        }
    }
    for (let i = 0; i < floats; i += 8) {
        const [kind, x, y, facing, state, health, flash, id] = entities.subarray(i, i + 8);
        const n = (Math.floor(y) - top) * cols + Math.floor(x) - left;
        const inView = x >= left && y >= top && x < left + cols && y < top + rows;
        if (!inView || !fog[n]) continue;
        // Monsters hide in the dark; things that stay put are remembered.
        if (kind === E.skeleton && fog[n] < 8) continue;
        tall.push({ y: y + (kind === E.chest ? -0.3 : 0.3), draw: () => ENTITY[kind]({ x, y, facing, state, health, flash, id, hud, time }) });
    }
    tall.sort((a, b) => a.y - b.y).forEach((item) => item.draw());

    const colors = [['#d4b277', '#8a6636'], ['#dff6f4', '#8fd0d8'], ['#ffe58f', '#f3c14b'], ['#efe6d0', '#bdb49b'], ['#d63a2f', '#8b1d18']];
    for (let i = 0; i < dust; i += 4) {
        const [x, y, age, kind] = particles.subarray(i, i + 4);
        const [sx, sy] = toScreen(x, y);
        c.globalAlpha = 1 - age * age;
        c.fillStyle = colors[kind][(i / 4) % 2];
        const s = (tilePx / PX) * (kind === 2 ? 1.6 : 2) * (1 - age * 0.4);
        c.fillRect(sx, sy, s, s);
    }
    c.globalAlpha = 1;

    drawShade(left, top, fog, hud, time);
}

/** Night, fog of war, and the lantern's flicker. */
function drawShade(left, top, fog, hud, time) {
    const flicker = 1 + 0.05 * Math.sin(time * 11) + 0.035 * Math.sin(time * 23.7) + 0.02 * Math.sin(time * 41);
    const image = shadeCtx.createImageData(cols, rows);
    for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
            const n = j * cols + i, x = left + i, y = top + j;
            const f = fog[n];
            const goal = f === 0 ? 1 : f === 1 ? 0.7 : 0.62 * Math.pow(1 - f / 255, 1.2);
            let alpha = goal;
            if (x >= 0 && y >= 0 && x < size && y < size) {
                const w = y * size + x;
                alpha = shade[w] += (goal - shade[w]) * 0.16;
            }
            if (f > 1) alpha = Math.min(1, alpha / flicker);
            image.data.set([6, 10, 24, alpha * 255], n * 4);
        }
    }
    shadeCtx.putImageData(image, 0, 0);
    const [sx, sy] = toScreen(left, top);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(shadeCanvas, sx, sy, cols * tilePx, rows * tilePx);
    if (hud.lantern || hud.aboard) {
        const [px, py] = toScreen(hud.x, hud.y);
        const reach = tilePx * (hud.aboard ? 8 : 5.5) * flicker;
        const glow = c.createRadialGradient(px, py, 0, px, py, reach);
        glow.addColorStop(0, `rgba(255,170,70,${0.3 * flicker})`);
        glow.addColorStop(0.5, 'rgba(255,130,40,0.10)');
        glow.addColorStop(1, 'rgba(255,110,30,0)');
        c.globalCompositeOperation = 'lighter';
        c.fillStyle = glow;
        c.fillRect(px - reach, py - reach, reach * 2, reach * 2);
        c.globalCompositeOperation = 'source-over';
    }
}

/** Runs `draw` with the origin at (x, y) and one unit per sprite pixel. */
function local(x, y, draw) {
    const [sx, sy] = toScreen(x, y);
    c.save();
    c.translate(sx, sy);
    c.scale(tilePx / PX, tilePx / PX);
    draw((color, px, py, w = 1, h = 1) => { c.fillStyle = color; c.fillRect(px, py, w, h); });
    c.restore();
}

const ENTITY = {
    [E.ship]({ x, y, facing, state, time }) {
        ship.angle ??= 0;
        if (state) ship.angle += Math.atan2(Math.sin(facing - ship.angle), Math.cos(facing - ship.angle)) * 0.1;
        local(x, y + Math.sin(time * 1.7) * 0.04, () => {
            c.rotate(ship.angle);
            c.fillStyle = '#dff6f455';
            c.beginPath(); c.ellipse(-1, 0, 23, 11, 0, 0, 6.3); c.fill();
            const hull = (grow, color) => {
                c.fillStyle = color;
                c.beginPath(); c.moveTo(21 + grow, 0);
                c.quadraticCurveTo(10, -9 - grow, -16 - grow, -6 - grow);
                c.lineTo(-16 - grow, 6 + grow);
                c.quadraticCurveTo(10, 9 + grow, 21 + grow, 0); c.fill();
            };
            hull(1.5, '#3a2210'); hull(0, '#8a5a2c');
            c.fillStyle = '#6d4522';
            for (let i = -12; i < 14; i += 4) c.fillRect(i, -5, 0.7, 10);
            c.fillStyle = '#efe0c0';
            c.beginPath(); c.moveTo(3, -12); c.quadraticCurveTo(10, 0, 3, 12); c.lineTo(0.5, 12); c.quadraticCurveTo(5, 0, 0.5, -12); c.fill();
            c.fillStyle = '#1b1512'; c.fillRect(4.6, -2.5, 2, 5);
            c.fillStyle = '#4b2d14'; c.beginPath(); c.arc(1, 0, 1.8, 0, 6.3); c.fill();
            c.fillStyle = '#ffce6b'; c.beginPath(); c.arc(-13, 0, 1.7, 0, 6.3); c.fill();
        });
    },
    [E.bottle]({ x, y, time }) { beacon(x, y, time); stand(bottle, x, y + 0.45 + Math.sin(time * 2.4) * 0.05); },
    [E.tablet]({ x, y, time }) { beacon(x, y, time); stand(tablet, x, y + 0.5, 1.15); },
    [E.chest]({ x, y, state }) { stand(chests[state ? 1 : 0], x, y + 0.45); },
    [E.skeleton]({ x, y, facing, state, flash, id, time }) {
        const sunk = Math.min(1, state / 1.1) * 15;
        const bob = state > 0 ? 0 : Math.abs(Math.sin(time * 9 + id)) * 1.2;
        const bone = flash > 0 ? '#ff8a7a' : '#efe6d0';
        local(x, y + 0.4, (p) => {
            p('#0005', -5, -1, 10, 2);
            c.beginPath(); c.rect(-12, -24, 24, 24); c.clip();
            c.translate(0, sunk - bob);
            c.scale(facing < 0 ? -1 : 1, 1);
            p(bone, -3, -5, 2, 5); p(bone, 1, -5, 2, 5);
            p(bone, -1, -11, 2, 6); p(bone, -4, -11, 8, 1); p(bone, -3, -9, 6, 1); p(bone, -3, -7, 6, 1);
            p(bone, -4, -19, 8, 6); p(bone, -3, -13, 6, 2); p('#1a1512', -2, -17, 2, 2); p('#1a1512', 2, -17, 2, 2); p('#ff3b2a', 3, -17); p('#ff3b2a', -1, -17);
            p('#8b1d18', -4, -20, 8, 2); p(bone, 4, -11, 4, 1); p('#a9b0b5', 8, -17, 1, 8); p('#6d4522', 7, -10, 3, 1);
        });
    },
    [E.player]({ x, y, facing, state, flash, id: slashing, hud, time }) {
        const wading = tileUnder === T.reef || hud.sinking > 0;
        const walk = hud.moving ? Math.sin(time * 13) : 0;
        const flip = Math.cos(facing) < -0.1 ? -1 : 1;
        if (flash > 0 && Math.floor(time * 20) % 2) return;
        local(x, y + 0.4, (p) => {
            p('#0005', -5, -1, 10, 2);
            c.save();
            c.beginPath(); c.rect(-20, -40, 40, wading ? 37 : 42); c.clip();
            c.translate(0, (wading ? 3 : 0) + Math.min(6, hud.sinking * 3) - Math.abs(walk));
            c.scale(flip, 1);
            p('#2a1b12', -3, -4 + Math.max(0, walk) * -1.5, 2, 4); p('#2a1b12', 1, -4 + Math.max(0, -walk) * -1.5, 2, 4);
            p('#8b1d18', -4, -11, 8, 7); p('#b3261e', -4, -11, 3, 7); p('#efe0c0', -1, -11, 2, 5); p('#d9a441', -4, -6, 8, 1);
            p('#d9a07a', -3, -16, 6, 5); p('#3a2210', -3, -13, 6, 3); p('#1a1512', 1, -15); p('#1a1512', -1, -15, 2, 1);
            p('#17120f', -6, -18, 12, 2); p('#17120f', -4, -21, 8, 3); p('#efe6d0', -1, -20, 2, 2); p('#d9a441', -6, -17, 12, 0.6);
            if (state > 0) {
                const swing = Math.sin((state / 0.3) * 6.28) * 4;
                p('#7a5732', 6, -14 + swing, 1.5, 11); p('#a9b0b5', 4.7, -4 + swing, 4, 5);
            } else if (hud.lantern) {
                p('#d9a07a', 4, -10, 3, 1.5); p('#3a2210', 6, -10, 1, 2); p('#ffd36b', 5, -8, 3, 4); p('#fff6c8', 6, -7, 1, 2);
            }
            c.restore();
            if (slashing > 0) {
                const t = 1 - slashing / 0.34;
                c.translate(0, -8);
                c.rotate(facing);
                c.strokeStyle = `rgba(240,248,255,${1 - t})`;
                c.lineWidth = 3;
                c.beginPath(); c.arc(0, 0, 17, -1.2, -1.2 + 2.4 * Math.min(1, t * 2)); c.stroke();
            }
        });
    },
};
const ship = {};
let tileUnder = T.sand;

/** A soft gleam so a message is easy to spot. */
function beacon(x, y, time) {
    const [sx, sy] = toScreen(x, y);
    const r = tilePx * (0.7 + 0.12 * Math.sin(time * 3));
    const glow = c.createRadialGradient(sx, sy, 0, sx, sy, r);
    glow.addColorStop(0, 'rgba(255,240,170,.6)');
    glow.addColorStop(1, 'rgba(255,240,170,0)');
    c.fillStyle = glow;
    c.fillRect(sx - r, sy - r, r * 2, r * 2);
}

function drawPopups(dt) {
    c.textAlign = 'center';
    c.lineJoin = 'round';
    popups = popups.filter((p) => (p.age += dt) < p.life);
    for (const p of popups) {
        const [sx, sy] = toScreen(p.x, p.y - 1.1 - p.age * 0.7);
        c.globalAlpha = Math.min(1, (p.life - p.age) * 2);
        c.font = `700 ${p.big ? 30 * ratio : 19 * ratio}px "Iowan Old Style", Palatino, Georgia, serif`;
        c.lineWidth = 5 * ratio;
        c.strokeStyle = '#120a06';
        c.strokeText(p.text, sx, sy);
        c.fillStyle = p.color;
        c.fillText(p.text, sx, sy);
    }
    c.globalAlpha = 1;
}

// ── Heads-up display ───────────────────────────────────────────────────────────────────────────

const POINTS = ['east', 'south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east'];
const bearing = (dx, dy) => POINTS[(Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8];

/** Where the player stands from the landmark, so paces can be counted. */
function paceText(hud, name) {
    const dx = Math.floor(hud.x) - hud.markX, dy = Math.floor(hud.y) - hud.markY;
    const parts = [];
    if (dy) parts.push(`${Math.abs(dy)} ${dy < 0 ? 'north' : 'south'}`);
    if (dx) parts.push(`${Math.abs(dx)} ${dx < 0 ? 'west' : 'east'}`);
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 22) return `Seek ${name}, to the ${bearing(-dx, -dy)}`;
    return parts.length ? `You stand ${parts.join(', ')} of ${name}` : `You stand at ${name}`;
}

const orders = (n) => riddle(n).split('\n').find((line) => line.startsWith('March')) ?? '';

let needle = 0;
function drawHud(hud, time) {
    $('health').firstElementChild.style.width = `${hud.health}%`;
    $('health').setAttribute('aria-valuenow', Math.round(hud.health));
    $('purse').textContent = `${hud.gold} gold`;
    [...$('keys').children].forEach((key, i) => key.classList.toggle('held', i < hud.keys));
    const [title, detail] = $('quest').children;
    if (hud.read) {
        title.textContent = orders(hud.step);
        detail.textContent = paceText(hud, landmarkName(hud));
    } else {
        title.textContent = hud.step === 0 ? 'Find the bottle on the beach' : `Find ${hud.step % 2 ? 'the stone tablet' : 'the next bottle'}`;
        detail.textContent = `Riddle ${hud.step + 1} of ${STEPS}. Follow the red needle.`;
    }
    $('detector').querySelector('i').style.width = `${hud.signal * 100}%`;
    $('detector').hidden = !!hud.aboard;
    $('hint').innerHTML = hud.phase !== PHASE.playing ? ''
        : hud.sinking > 0 ? 'Quicksand! Keep moving'
        : hud.canBoard ? `<kbd>E</kbd> ${hud.aboard ? 'go ashore' : 'board the ship'}`
        : hud.signal > 0.86 ? '<kbd>Space</kbd> dig here' : '';

    const k = $('compass').getContext('2d');
    k.setTransform(2, 0, 0, 2, 120, 120);
    k.clearRect(-60, -60, 120, 120);
    const disc = (r, color) => { k.fillStyle = color; k.beginPath(); k.arc(0, 0, r, 0, 6.3); k.fill(); };
    disc(56, '#5b3a17'); disc(53, '#d9a441'); disc(48, '#ecd9ab');
    k.fillStyle = '#2b1a10';
    k.textAlign = 'center';
    k.textBaseline = 'middle';
    k.font = '700 14px Palatino, Georgia, serif';
    [['N', 0, -38], ['E', 38, 0], ['S', 0, 38], ['W', -38, 0]].forEach(([t, x, y]) => k.fillText(t, x, y + 1));
    for (let i = 0; i < 16; i++) { k.save(); k.rotate((i * Math.PI) / 8); k.fillRect(-0.5, -47, 1, i % 2 ? 4 : 7 * (i % 4 !== 0)); k.restore(); }
    if (hud.hasGoal) {
        needle += Math.atan2(Math.sin(hud.needle - needle), Math.cos(hud.needle - needle)) * 0.12;
        k.save();
        k.rotate(needle + Math.sin(time * 5) * 0.03);
        const blade = (dir, color) => { k.fillStyle = color; k.beginPath(); k.moveTo(dir * 30, 0); k.lineTo(0, -5); k.lineTo(0, 5); k.fill(); };
        blade(1, '#b3261e'); blade(-1, '#4a4038');
        k.restore();
    }
    disc(3.5, '#d9a441');
}

let landmarks = [];
const landmarkName = (hud) => landmarks.find((m) => m.x === hud.markX && m.y === hud.markY)?.name ?? 'the landmark';

// ── The parchment map ──────────────────────────────────────────────────────────────────────────

const INK = { [T.deep]: null, [T.reef]: [190, 172, 120], [T.sand]: [236, 214, 160], [T.jungle]: [150, 146, 92],
    [T.temple]: [130, 112, 88], [T.skull]: [90, 70, 52], [T.quick]: [196, 154, 96], [T.wall]: [84, 66, 48], [T.wreck]: [90, 60, 40], [T.idol]: [90, 70, 52] };

function drawChart(hud) {
    wasm.iob_chart(game, at.chart, size * size);
    const { chart } = views();
    const m = $('map').getContext('2d');
    const full = $('map').width, u = full / size;
    const small = document.createElement('canvas');
    small.width = small.height = size;
    const image = small.getContext('2d').createImageData(size, size);
    const isLand = (i) => chart[i] !== UNKNOWN && (chart[i] & 15) > T.reef;
    for (let i = 0; i < size * size; i++) {
        if (chart[i] === UNKNOWN) continue;
        const tile = chart[i] & 15;
        const coast = isLand(i) && [i - 1, i + 1, i - size, i + size].some((n) => chart[n] !== UNKNOWN && (chart[n] & 15) <= T.reef);
        const color = coast ? [70, 44, 24] : INK[tile] ?? [205, 184, 134];
        image.data.set([...color, tile === T.deep ? 150 : 255], i * 4);
    }
    small.getContext('2d').putImageData(image, 0, 0);
    m.setTransform(1, 0, 0, 1, 0, 0);
    m.fillStyle = '#e0c78f';
    m.fillRect(0, 0, full, full);
    m.strokeStyle = '#7a4f1e33';
    for (let i = 1; i < 8; i++) { m.beginPath(); m.moveTo((i * full) / 8, 0); m.lineTo((i * full) / 8, full); m.moveTo(0, (i * full) / 8); m.lineTo(full, (i * full) / 8); m.stroke(); }
    m.imageSmoothingEnabled = false;
    m.drawImage(small, 0, 0, full, full);

    m.textAlign = 'center';
    m.lineJoin = 'round';
    const label = (text, x, y, color, px) => {
        m.font = `italic 700 ${px}px Palatino, Georgia, serif`;
        m.lineWidth = 5; m.strokeStyle = '#eddcae'; m.strokeText(text, x, y);
        m.fillStyle = color; m.fillText(text, x, y);
    };
    const cross = (x, y, color) => {
        m.strokeStyle = color; m.lineWidth = 5; m.lineCap = 'round';
        m.beginPath(); m.moveTo(x - 9, y - 9); m.lineTo(x + 9, y + 9); m.moveTo(x + 9, y - 9); m.lineTo(x - 9, y + 9); m.stroke();
    };
    landmarks = readLandmarks();
    for (const mark of landmarks) {
        if (!mark.known) continue;
        const x = (mark.x + 0.5) * u, y = (mark.y + 0.5) * u;
        const goal = hud.read && mark.x === hud.markX && mark.y === hud.markY;
        m.fillStyle = goal ? '#b3261e' : '#2b1a10';
        m.beginPath(); m.arc(x, y, 7, 0, 6.3); m.fill();
        label(mark.name, Math.min(full - 90, Math.max(90, x)), y - 14, goal ? '#b3261e' : '#2b1a10', 19);
    }
    const floats = wasm.iob_entities(game, at.entities, CAP.entities);
    const { entities } = views();
    for (let i = 0; i < floats; i += 8) {
        const [kind, x, y, , state] = entities.subarray(i, i + 8);
        if (kind === E.chest) cross(x * u, y * u, state ? '#7a4f1e' : '#b3261e');
        if (kind === E.ship) label('⛵', x * u, y * u + 8, '#2b1a10', 26);
    }
    m.fillStyle = '#b3261e'; m.strokeStyle = '#fff4d6'; m.lineWidth = 3;
    m.beginPath(); m.arc(hud.x * u, hud.y * u, 8, 0, 6.3); m.fill(); m.stroke();
    $('log').textContent = hud.read ? riddle(hud.step) : 'No riddle in hand. The red needle points to the next message.';
}

// ── Cues from Blood ────────────────────────────────────────────────────────────────────────────

const GOLD = '#ffd86b', BONE = '#efe6d0', RED = '#ff6a5a';
const CUE_TEXT = {
    chest: (v) => [`+${v} gold`, GOLD, true], stash: (v) => [`+${v} gold`, GOLD], key: (v) => [`Key ${v} of 3`, BONE],
    hole: () => ['Nothing but sand', BONE], hurt: (v) => [`-${v}`, RED], rise: () => ['The dead rise!', RED],
    locked: (v) => [`Locked: ${v} more key${v === 1 ? '' : 's'}`, BONE],
    blocked: (v) => [v ? 'No landing here' : "Can't dig here", BONE],
};

function handleCues(hud) {
    const floats = wasm.iob_events(game, at.events, CAP.events);
    // Copied out: opening a riddle calls back into Blood.
    const cues = views().events.slice(0, floats);
    let risen = false;
    for (let i = 0; i < floats; i += 4) {
        const [code, x, y, value] = cues.subarray(i, i + 4);
        const cue = CUE[code];
        if (cue === 'rise' && risen) continue;
        risen ||= cue === 'rise';
        CUE_SOUND[cue]?.(value);
        const popup = CUE_TEXT[cue]?.(value);
        if (popup) popups.push({ x, y: y - (cue === 'key' ? 1 : 0), text: popup[0], color: popup[1], big: popup[2], age: 0, life: 1.8 });
        if (cue === 'ping') {
            $('detector').classList.add('ping');
            setTimeout(() => $('detector').classList.remove('ping'), 70);
        }
        if (cue === 'hurt' || cue === 'chest' || cue === 'rise') shake = 0.6;
        if (cue === 'message') openLetter(value % 2 ? 'Carved on a stone tablet' : 'A message in a bottle', riddle(value), 'Take it');
        if (cue === 'death') openLetter('Ye be dead', `The sea takes ${value} gold and spits ye out where ye landed.`, 'Rise again', revive);
        if (cue === 'victory') setTimeout(() => openLetter("The captain's hoard!", `Ye sail home with ${value} gold.\nWorld ${seedShown}, plundered in ${clock(hud.time)}.`, 'New voyage', () => showTitle(true)), 2200);
    }
}

const clock = (s) => `${Math.floor(s / 60)}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`;

// ── Screens and input ──────────────────────────────────────────────────────────────────────────

const BINDINGS = {
    KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down', KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right',
    Space: 'dig', KeyJ: 'slash', KeyX: 'slash', KeyE: 'use', KeyL: 'lantern',
};
let held = 0, tapped = 0, playing = false, seedShown = '', onLetter = null, letterAt = 0;

const paused = () => !playing || !$('letter').hidden || !$('chart').hidden;

function openLetter(title, text, button, then) {
    held = tapped = 0;
    const [heading, body, action] = $('letter').firstElementChild.children;
    heading.textContent = title;
    body.textContent = text;
    action.textContent = button;
    onLetter = then;
    letterAt = performance.now();
    $('chart').hidden = true;
    $('letter').hidden = false;
    action.focus();
}

function closeLetter() {
    // A dig or slash already under way must not dismiss a letter nobody has read.
    if (performance.now() - letterAt < 400) return;
    $('letter').hidden = true;
    onLetter?.();
}

function revive() { tapped |= KEY.revive; }

function showTitle(fresh) {
    playing = false;
    if (fresh) $('seed').value = Math.floor(Math.random() * 1e6);
    $('title').hidden = false;
    $('seed').focus();
}

function newGame(seed) {
    if (game) wasm.iob_free(game);
    game = wasm.iob_new(BigInt(seed));
    seedShown = seed;
    history.replaceState(null, '', `?seed=${seed}`);
    shade = new Float32Array(size * size).fill(1);
    popups = [];
    held = tapped = 0;
    ship.angle = 0;
    landmarks = readLandmarks();
    const hud = readHud();
    camera = { x: hud.x, y: hud.y };
    $('title').hidden = true;
    playing = true;
}

addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'KeyU' && !e.repeat) sound.toggle();
    if (!playing) return;
    if (!$('letter').hidden) {
        if (!e.repeat && ['KeyE', 'Space', 'Enter', 'Escape'].includes(e.code)) { e.preventDefault(); closeLetter(); }
        return;
    }
    if ((e.code === 'KeyM' || (e.code === 'Escape' && !$('chart').hidden)) && !e.repeat) {
        $('chart').hidden = !$('chart').hidden;
        held = tapped = 0;
        if (!$('chart').hidden) drawChart(readHud());
        return;
    }
    const bit = KEY[BINDINGS[e.code]];
    if (!bit) return;
    e.preventDefault();
    if (!e.repeat) { held |= bit; tapped |= bit; }
});
addEventListener('keyup', (e) => { held &= ~(KEY[BINDINGS[e.code]] ?? 0); });
addEventListener('blur', () => { held = 0; });
addEventListener('resize', resize);
canvas.addEventListener('pointerdown', () => { if (!paused()) tapped |= KEY.slash; });
$('letter').querySelector('button').addEventListener('click', closeLetter);
$('title').querySelector('form').addEventListener('submit', (e) => {
    e.preventDefault();
    sound.start();
    newGame($('seed').value);
});

// ── The loop ───────────────────────────────────────────────────────────────────────────────────

let last = 0, owed = 0;
function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (game) {
        if (!paused()) {
            owed += dt;
            while (owed >= TICK) {
                owed -= TICK;
                // A quick tap still lasts one whole tick.
                wasm.iob_step(game, TICK, held | tapped);
                tapped = 0;
            }
        }
        const hud = readHud();
        if (!paused()) handleCues(hud);
        const ease = 1 - Math.exp(-dt * 7);
        camera.x += (hud.x - camera.x) * ease;
        camera.y += (hud.y - camera.y) * ease;
        shake = Math.max(0, shake - dt * 2.5);
        wasm.iob_window(game, Math.floor(hud.x), Math.floor(hud.y), 1, at.map, 1, at.fog, 1);
        tileUnder = views().map[0] & 15;
        sound.tide(hud.aboard ? 0.3 : tileUnder === T.reef ? 0.24 : tileUnder === T.sand ? 0.15 : 0.07);
        drawWorld(hud, now / 1000);
        drawPopups(dt);
        drawHud(hud, now / 1000);
    }
    requestAnimationFrame(frame);
}

resize();
boot().then(() => {
    const asked = new URLSearchParams(location.search).get('seed');
    $('seed').value = /^\d{1,18}$/.test(asked ?? '') ? asked : Math.floor(Math.random() * 1e6);
    $('sail').disabled = false;
    $('sail').focus();
    requestAnimationFrame((now) => { last = now; frame(now); });
}).catch((error) => { $('tale').textContent = `The ship is holed: ${error.message}`; });
