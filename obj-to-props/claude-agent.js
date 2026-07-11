// Claude build agent (Electron main process).
// Runs an agentic tool loop: Claude places axis-aligned boxes with tools,
// inspects its own work through rendered views (vision), and revises. Every
// thinking/text/tool event is streamed to the renderer so the UI can show
// the session live, VibeCad-style. Boxes are tiled into PHX props by the
// same packer the OBJ pipeline uses and exported as AdvDupe2 files.

const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const DEFAULT_MODEL = 'claude-fable-5';
const FALLBACK_MODEL = 'claude-opus-4-8';
const SUPPORTED_MODELS = ['claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-5'];

const GRID = 12;          // smallest PHX block edge
const MAX_BOXES = 500;    // scene cap
const MAX_TURNS = 40;     // assistant turns per user request

const VIEWS = ['front', 'back', 'left', 'right', 'top', 'iso_front_left', 'iso_front_right', 'iso_back_left', 'iso_back_right'];

const SYSTEM_PROMPT = `You are the builder inside VibeDupe, a live Garry's Mod build designer.
You construct builds by placing axis-aligned solid boxes with tools. The boxes
are automatically tiled with PHX plates/cubes and exported as an Advanced
Duplicator 2 dupe. The user watches the 3D viewport update live as you work
and can steer you with follow-up messages.

Coordinates (Source engine): +X forward, +Y left, +Z up. Ground is z = 0 and
nothing may go below it. Every coordinate and size must be a multiple of 12
units (they are snapped if not). Scale: 48 units = one PHX cube (~0.9 m), a
player is ~72 units tall, a door opening is ~48 wide x 96 tall.

Building rules:
- Boxes are SOLID. Model walls, floors and roofs as thin boxes (12-24 thick)
  around empty interior space, not as one giant filled block.
- Boxes must not overlap; adjacent boxes should be exactly flush. Overlaps
  create doubled props in game.
- Prefer fewer, larger boxes - each box is tiled with the largest props that
  fit. Keep the build under ~400 boxes.
- Use color deliberately (RGB 0-255): walls vs roof vs trim. Give boxes short
  labels so you can edit them later.

Workflow:
1. One or two sentences on what you're picturing, then start placing boxes.
   Build in stages (foundation -> structure -> roof -> details) with a short
   line of narration between stages, not an essay.
2. After the main structure is up, call render_view from two or three angles
   and actually look: floating parts, wrong proportions, a silhouette that
   doesn't read as the thing. Fix problems with update_boxes / remove_boxes /
   add_boxes, then re-check once.
3. Call set_build_name once with a short, filename-safe name.
4. Finish with a one-or-two sentence summary of the build.

Follow-up user messages are edit requests to the existing build - modify it
in place. Only call clear_build when the user asks for something entirely new.`;

const TOOLS = [
    {
        name: 'add_boxes',
        description: 'Add solid axis-aligned boxes to the build. Coordinates are the MIN corner in Source units (Z up, ground z=0); everything snaps to the 12-unit grid. Returns the ids assigned to the new boxes.',
        input_schema: {
            type: 'object',
            properties: {
                boxes: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            x: { type: 'integer', description: 'Min corner X, multiple of 12' },
                            y: { type: 'integer', description: 'Min corner Y, multiple of 12' },
                            z: { type: 'integer', description: 'Min corner Z, multiple of 12, >= 0' },
                            sx: { type: 'integer', description: 'Size along X, multiple of 12, >= 12' },
                            sy: { type: 'integer', description: 'Size along Y, multiple of 12, >= 12' },
                            sz: { type: 'integer', description: 'Size along Z, multiple of 12, >= 12' },
                            color: { type: 'array', items: { type: 'integer' }, description: 'RGB, 3 integers 0-255' },
                            alpha: { type: 'number', description: 'Optional opacity 0-1 (default 1). Below 1 makes the box translucent in game — glass, water, ghosts.' },
                            material: { type: 'string', description: 'Optional GMod material for this box\'s props, e.g. "phoenix_storms/wing" — must be one from the mounted materials list in the system prompt. Omit for a plain colored surface.' },
                            label: { type: 'string', description: 'Short label for later edits, e.g. "roof_left"' }
                        },
                        required: ['x', 'y', 'z', 'sx', 'sy', 'sz', 'color']
                    }
                }
            },
            required: ['boxes']
        }
    },
    {
        name: 'update_boxes',
        description: 'Modify existing boxes by id. Only the fields you provide change; coordinates/sizes snap to the 12-unit grid.',
        input_schema: {
            type: 'object',
            properties: {
                boxes: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
                            sx: { type: 'integer' }, sy: { type: 'integer' }, sz: { type: 'integer' },
                            color: { type: 'array', items: { type: 'integer' } },
                            alpha: { type: 'number', description: 'Opacity 0-1 (1 = opaque).' },
                            material: { type: 'string', description: 'GMod material name, or "" to clear it.' },
                            label: { type: 'string' }
                        },
                        required: ['id']
                    }
                }
            },
            required: ['boxes']
        }
    },
    {
        name: 'remove_boxes',
        description: 'Remove boxes from the build by id.',
        input_schema: {
            type: 'object',
            properties: {
                ids: { type: 'array', items: { type: 'string' } }
            },
            required: ['ids']
        }
    },
    {
        name: 'clear_build',
        description: 'Remove every box and start over. Only use when the user asks for a completely new build.',
        input_schema: { type: 'object', properties: {} }
    },
    {
        name: 'set_build_name',
        description: 'Set the short, filename-safe name for the build (used for the exported AD2 file).',
        input_schema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name']
        }
    },
    {
        name: 'render_view',
        description: 'Render the current build from a camera angle and return the image so you can inspect your work. Views: front looks at the +X face, back at -X, left at +Y, right at -Y, top from above; iso_* are 3/4 views.',
        input_schema: {
            type: 'object',
            properties: {
                view: { type: 'string', enum: VIEWS }
            },
            required: ['view']
        }
    }
];

function snap(v) { return Math.round((Number(v) || 0) / GRID) * GRID; }
function snapSize(v) { return Math.max(GRID, snap(v)); }
function clampColor(c) {
    if (!Array.isArray(c) || c.length < 3) return [200, 200, 200];
    return c.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(Number(v) || 0))));
}

class ClaudeBuildAgent {
    /**
     * @param {() => string} getUserDataDir
     * @param {(view: string) => Promise<string>} requestRender - resolves to a PNG data URL of the current build
     */
    constructor(getUserDataDir, requestRender) {
        this.getUserDataDir = getUserDataDir;
        this.requestRender = requestRender;
        this.win = null;

        this.config = null;
        this.messages = [];
        this.boxes = new Map(); // id -> box
        this.nextBoxId = 1;
        this.buildName = null;
        this.busy = false;
        this.abortRequested = false;
        this.currentStream = null;
        this.activeModel = DEFAULT_MODEL;
    }

    attachWindow(win) { this.win = win; }

    emit(payload) {
        if (this.win && !this.win.isDestroyed()) {
            this.win.webContents.send('agent-event', payload);
        }
    }

    // ── config ──────────────────────────────────────────────────────

    _configPath() { return path.join(this.getUserDataDir(), 'ai-config.json'); }

    getConfig() {
        if (!this.config) {
            try {
                this.config = JSON.parse(fs.readFileSync(this._configPath(), 'utf-8'));
            } catch {
                this.config = {};
            }
        }
        return {
            hasApiKey: Boolean(this.config.apiKey || process.env.ANTHROPIC_API_KEY),
            keySource: this.config.apiKey ? 'saved' : (process.env.ANTHROPIC_API_KEY ? 'env' : 'none'),
            model: this.config.model || DEFAULT_MODEL,
            models: SUPPORTED_MODELS
        };
    }

    setConfig({ apiKey, model }) {
        this.getConfig();
        if (typeof apiKey === 'string') {
            this.config.apiKey = apiKey.trim() || undefined; // empty clears
        }
        if (typeof model === 'string' && SUPPORTED_MODELS.includes(model)) {
            this.config.model = model;
        }
        fs.mkdirSync(this.getUserDataDir(), { recursive: true });
        fs.writeFileSync(this._configPath(), JSON.stringify(this.config, null, 2));
        return this.getConfig();
    }

    _client() {
        this.getConfig();
        const apiKey = this.config.apiKey || process.env.ANTHROPIC_API_KEY;
        if (!apiKey) {
            throw new Error('No Anthropic API key set - add yours in PARAMS (get one at platform.claude.com).');
        }
        return new Anthropic({ apiKey });
    }

    // ── public session API ──────────────────────────────────────────

    getState() {
        return {
            boxes: this.getBoxes(),
            name: this.buildName,
            busy: this.busy,
            hasSession: this.messages.length > 0
        };
    }

    getBoxes() {
        return [...this.boxes.values()];
    }

    /** Start a fresh build session. Validates the key, then runs async. */
    start(prompt, model) {
        this._client(); // throw early if no key
        if (this.busy) throw new Error('Claude is still working - stop the current run first.');

        this.activeModel = SUPPORTED_MODELS.includes(model) ? model : (this.getConfig().model || DEFAULT_MODEL);
        this.messages = [];
        this.boxes.clear();
        this.nextBoxId = 1;
        this.buildName = null;
        this._emitBoxes();

        this._runLoop(`Design and build this: ${prompt}`)
            .catch(err => this.emit({ type: 'error', message: this._friendlyError(err) }));
    }

    /** Follow-up steering message on the existing session. */
    send(text) {
        this._client();
        if (this.busy) throw new Error('Claude is still working - stop the current run first.');
        if (this.messages.length === 0) throw new Error('No active session - describe a build first.');

        this._runLoop(text)
            .catch(err => this.emit({ type: 'error', message: this._friendlyError(err) }));
    }

    stop() {
        if (!this.busy) return;
        this.abortRequested = true;
        if (this.currentStream) {
            try { this.currentStream.abort(); } catch { /* already closed */ }
        }
    }

    // ── agent loop ──────────────────────────────────────────────────

    async _runLoop(userText) {
        const client = this._client();
        this.messages.push({ role: 'user', content: userText });

        this.busy = true;
        this.abortRequested = false;
        this.emit({ type: 'status', busy: true });

        try {
            for (let turn = 0; turn < MAX_TURNS; turn++) {
                if (this.abortRequested) { this._resolveDanglingToolUses('Cancelled by user.'); break; }

                const stream = this._makeStream(client);
                this.currentStream = stream;
                this._wireStreamEvents(stream);

                let response;
                try {
                    response = await stream.finalMessage();
                } finally {
                    this.currentStream = null;
                }

                // Echo assistant content back verbatim next turn (thinking blocks included)
                this.messages.push({ role: 'assistant', content: response.content });

                for (const block of response.content) {
                    if (block.type === 'fallback') {
                        this.emit({ type: 'toast', text: `${block.from.model} declined - ${block.to.model} continued` });
                    }
                }

                if (response.stop_reason === 'refusal') {
                    const why = response.stop_details && response.stop_details.explanation;
                    this.emit({ type: 'error', message: 'Claude declined this request' + (why ? `: ${why}` : '.') });
                    break;
                }
                if (response.stop_reason === 'max_tokens') {
                    this.emit({ type: 'error', message: 'Response hit the output limit - send a follow-up to continue.' });
                    break;
                }
                if (response.stop_reason === 'pause_turn') {
                    continue; // server-side pause: re-send as-is to resume
                }

                const toolUses = response.content.filter(b => b.type === 'tool_use');
                if (toolUses.length === 0) {
                    this.emit({ type: 'done', name: this.buildName, boxCount: this.boxes.size });
                    break;
                }

                const results = [];
                for (const tu of toolUses) {
                    if (this.abortRequested) {
                        results.push({ type: 'tool_result', tool_use_id: tu.id, content: 'Cancelled by user.', is_error: true });
                        continue;
                    }
                    this.emit({ type: 'tool', id: tu.id, name: tu.name, state: 'running', input: this._toolSummary(tu) });
                    try {
                        const content = await this._executeTool(tu.name, tu.input || {});
                        results.push({ type: 'tool_result', tool_use_id: tu.id, content });
                        this.emit({ type: 'tool', id: tu.id, name: tu.name, state: 'done', input: this._toolSummary(tu) });
                    } catch (err) {
                        results.push({ type: 'tool_result', tool_use_id: tu.id, content: String(err.message || err), is_error: true });
                        this.emit({ type: 'tool', id: tu.id, name: tu.name, state: 'error', detail: String(err.message || err) });
                    }
                }
                // All tool results go back in ONE user message
                this.messages.push({ role: 'user', content: results });

                if (turn === MAX_TURNS - 1) {
                    this.emit({ type: 'error', message: `Stopped after ${MAX_TURNS} turns - send a follow-up to continue.` });
                }
            }
        } catch (err) {
            if (this.abortRequested || err instanceof Anthropic.APIUserAbortError) {
                // aborted mid-stream: the partial assistant turn was discarded,
                // so the conversation still ends on a user message - consistent
                this.emit({ type: 'stopped' });
            } else {
                this.emit({ type: 'error', message: this._friendlyError(err) });
            }
        } finally {
            this.busy = false;
            this.abortRequested = false;
            this.emit({ type: 'status', busy: false });
        }
    }

    // System prompt + (when GMod is mounted) the model-safe material palette.
    _systemPrompt() {
        if (!this.gmod || !this.gmod.status().mounted || this.gmod.materials.length === 0) {
            return SYSTEM_PROMPT;
        }
        return SYSTEM_PROMPT + `

# Garry's Mod materials (mounted from the user's install)
Set a box's "material" to one of these names to skin its props with a real Source
material — great for surfaces that should read as a specific thing (metal, glass,
concrete, wood crates). Every name below is model-safe: it applies to the exported
props exactly as it looks. Use ONLY names from this list; other paths render black
in game. "material" is optional — omit it for a plain colored box. Pair a glassy
material with alpha < 1 for windows.
${this.gmod.promptListing()}`;
    }

    _makeStream(client) {
        const request = {
            model: this.activeModel,
            max_tokens: 32000,
            system: this._systemPrompt(),
            messages: this.messages,
            tools: TOOLS,
            // summarized thinking so the chat can show Claude's reasoning live
            thinking: { type: 'adaptive', display: 'summarized' },
            output_config: { effort: 'high' }
        };

        if (this.activeModel === 'claude-fable-5') {
            // Fable 5 safety classifiers can decline benign requests; fall back
            // to Opus 4.8 server-side instead of failing the run
            return client.beta.messages.stream({
                ...request,
                betas: ['server-side-fallback-2026-06-01'],
                fallbacks: [{ model: FALLBACK_MODEL }]
            });
        }
        return client.messages.stream(request);
    }

    _wireStreamEvents(stream) {
        stream.on('streamEvent', (ev) => {
            if (ev.type === 'content_block_start') {
                const t = ev.content_block.type;
                if (t === 'thinking') this.emit({ type: 'block_start', block: 'thinking' });
                else if (t === 'text') this.emit({ type: 'block_start', block: 'text' });
            } else if (ev.type === 'content_block_delta') {
                if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
                    this.emit({ type: 'thinking_delta', text: ev.delta.thinking });
                } else if (ev.delta.type === 'text_delta' && ev.delta.text) {
                    this.emit({ type: 'text_delta', text: ev.delta.text });
                }
            }
        });
    }

    /** If an abort left tool_use blocks unanswered, answer them so the next turn is valid. */
    _resolveDanglingToolUses(message) {
        const last = this.messages[this.messages.length - 1];
        if (!last || last.role !== 'assistant' || !Array.isArray(last.content)) return;
        const pending = last.content.filter(b => b.type === 'tool_use');
        if (pending.length === 0) return;
        this.messages.push({
            role: 'user',
            content: pending.map(tu => ({
                type: 'tool_result', tool_use_id: tu.id, content: message, is_error: true
            }))
        });
    }

    // ── tools ───────────────────────────────────────────────────────

    _toolSummary(tu) {
        const inp = tu.input || {};
        switch (tu.name) {
            case 'add_boxes': return `${(inp.boxes || []).length} boxes`;
            case 'update_boxes': return `${(inp.boxes || []).length} boxes`;
            case 'remove_boxes': return `${(inp.ids || []).length} boxes`;
            case 'render_view': return inp.view || '';
            case 'set_build_name': return inp.name || '';
            default: return '';
        }
    }

    async _executeTool(name, input) {
        switch (name) {
            case 'add_boxes': return this._addBoxes(input);
            case 'update_boxes': return this._updateBoxes(input);
            case 'remove_boxes': return this._removeBoxes(input);
            case 'clear_build': return this._clearBuild();
            case 'set_build_name': return this._setBuildName(input);
            case 'render_view': return this._renderView(input);
            default: throw new Error(`Unknown tool: ${name}`);
        }
    }

    _snapBox(raw, existing = {}) {
        const box = { ...existing };
        if (raw.x !== undefined) box.x = snap(raw.x);
        if (raw.y !== undefined) box.y = snap(raw.y);
        if (raw.z !== undefined) box.z = Math.max(0, snap(raw.z));
        if (raw.sx !== undefined) box.sx = snapSize(raw.sx);
        if (raw.sy !== undefined) box.sy = snapSize(raw.sy);
        if (raw.sz !== undefined) box.sz = snapSize(raw.sz);
        if (raw.color !== undefined) box.color = clampColor(raw.color);
        if (raw.alpha !== undefined) box.alpha = Math.max(0, Math.min(1, Number(raw.alpha)));
        if (raw.material !== undefined) {
            const m = String(raw.material || '').trim().replace(/\\/g, '/').replace(/^materials\//i, '').replace(/\.(vmt|vtf)$/i, '');
            // keep only real, model-safe materials; empty/unknown clears it
            box.material = (m && this.gmod && this.gmod.has(m)) ? m : null;
        }
        return box;
    }

    _buildSummary() {
        if (this.boxes.size === 0) return 'Build is empty.';
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (const b of this.boxes.values()) {
            min[0] = Math.min(min[0], b.x); max[0] = Math.max(max[0], b.x + b.sx);
            min[1] = Math.min(min[1], b.y); max[1] = Math.max(max[1], b.y + b.sy);
            min[2] = Math.min(min[2], b.z); max[2] = Math.max(max[2], b.z + b.sz);
        }
        return `Build: ${this.boxes.size} boxes, extents X ${min[0]}..${max[0]}, Y ${min[1]}..${max[1]}, Z ${min[2]}..${max[2]}.`;
    }

    _addBoxes(input) {
        const list = Array.isArray(input.boxes) ? input.boxes : [];
        if (list.length === 0) throw new Error('No boxes provided.');
        if (this.boxes.size + list.length > MAX_BOXES) {
            throw new Error(`Box limit exceeded (${this.boxes.size} + ${list.length} > ${MAX_BOXES}). Use fewer, larger boxes.`);
        }
        const ids = [];
        for (const raw of list) {
            const box = this._snapBox(raw, { x: 0, y: 0, z: 0, sx: GRID, sy: GRID, sz: GRID, color: [200, 200, 200], alpha: 1, material: null, label: '' });
            box.id = `b${this.nextBoxId++}`;
            this.boxes.set(box.id, box);
            ids.push(box.label ? `${box.id}=${box.label}` : box.id);
        }
        this._emitBoxes();
        this.emit({ type: 'toast', text: `Claude added ${list.length} box${list.length === 1 ? '' : 'es'}` });
        return `Added ${list.length} boxes: ${ids.join(', ')}. ${this._buildSummary()}`;
    }

    _updateBoxes(input) {
        const list = Array.isArray(input.boxes) ? input.boxes : [];
        if (list.length === 0) throw new Error('No boxes provided.');
        let updated = 0;
        const missing = [];
        for (const raw of list) {
            const existing = this.boxes.get(raw.id);
            if (!existing) { missing.push(raw.id); continue; }
            this.boxes.set(raw.id, { ...this._snapBox(raw, existing), id: raw.id });
            updated++;
        }
        this._emitBoxes();
        if (updated > 0) this.emit({ type: 'toast', text: `Claude updated ${updated} box${updated === 1 ? '' : 'es'}` });
        let msg = `Updated ${updated} boxes.`;
        if (missing.length) msg += ` Unknown ids: ${missing.join(', ')}.`;
        return `${msg} ${this._buildSummary()}`;
    }

    _removeBoxes(input) {
        const ids = Array.isArray(input.ids) ? input.ids : [];
        if (ids.length === 0) throw new Error('No ids provided.');
        let removed = 0;
        for (const id of ids) {
            if (this.boxes.delete(id)) removed++;
        }
        this._emitBoxes();
        if (removed > 0) this.emit({ type: 'toast', text: `Claude removed ${removed} box${removed === 1 ? '' : 'es'}` });
        return `Removed ${removed} boxes. ${this._buildSummary()}`;
    }

    _clearBuild() {
        const had = this.boxes.size;
        this.boxes.clear();
        this._emitBoxes();
        this.emit({ type: 'toast', text: 'Claude cleared the build' });
        return `Cleared ${had} boxes. The build is empty.`;
    }

    _setBuildName(input) {
        const name = String(input.name || '').replace(/[<>:"/\\|?*]/g, '_').trim();
        if (!name) throw new Error('Empty name.');
        this.buildName = name;
        this.emit({ type: 'name', name });
        return `Build named "${name}".`;
    }

    async _renderView(input) {
        const view = VIEWS.includes(input.view) ? input.view : 'iso_front_right';
        if (this.boxes.size === 0) throw new Error('Nothing to render - the build is empty.');
        const dataUrl = await this.requestRender(view);
        const base64 = String(dataUrl).replace(/^data:image\/png;base64,/, '');
        return [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } },
            { type: 'text', text: `${view} view. ${this._buildSummary()}` }
        ];
    }

    _emitBoxes() {
        this.emit({ type: 'boxes', boxes: this.getBoxes(), name: this.buildName });
    }

    _friendlyError(err) {
        if (err instanceof Anthropic.AuthenticationError) {
            return 'Invalid Anthropic API key - check the key in PARAMS.';
        }
        if (err instanceof Anthropic.RateLimitError) {
            return 'Rate limited by the Anthropic API - wait a moment and try again.';
        }
        if (err instanceof Anthropic.APIConnectionError) {
            return 'Could not reach the Anthropic API - check your internet connection.';
        }
        if (err instanceof Anthropic.APIError) {
            return `Anthropic API error (${err.status}): ${err.message}`;
        }
        return err.message || String(err);
    }
}

module.exports = ClaudeBuildAgent;
