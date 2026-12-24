(function () {
    let scene;
    let currentScript = document.currentScript;

    const MAX_PLAYERS = 10; // Uno typically 2-10 players
    const MAX_HAND_CARDS = 20; // cards shown at once; a bigger hand gets a MORE CARDS button
    const TURN_DURATION = 90 * 1000; // 90 seconds in milliseconds
    const DISCONNECT_TIMEOUT_MS = 45000; // 45 seconds grace period
    // --- AI players ---
    // The host can add AI players (ids starting "ai-") before a game, and picks how well they play
    // (state.aiLevel). The host plays for them. When the table is full and a person joins, they take
    // an AI's seat straight away, hand and all, even in the middle of a game.
    //   easy: plays a random playable card, picks a random colour, sometimes forgets UNO
    //   hard: keeps wilds for when it's stuck, follows the colour it holds most of, hits the
    //         next player with skips and draws when they are close to winning, and always calls UNO
    const AI_PREFIX = 'ai-';
    const isAIId = uid => typeof uid === 'string' && uid.startsWith(AI_PREFIX);

    // A player's name as shown: without rich-text tags or line breaks, which upset the panels.
    const cleanName = n => String(n === undefined || n === null ? '' : n).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() || 'Player';

    // --- Hearing distance ---
    // Sounds fade with the local player's distance from the game: full volume within `near` metres,
    // silent from `far` metres, so people elsewhere in the world aren't disturbed. The head position
    // comes from an empty object attached to the player's head (Unity reports where it is), or from
    // pose-update until that works. All the games on a page share one tracker.
    function headTracker() {
        if (window.BanterGamesHead) return window.BanterGamesHead;
        const head = window.BanterGamesHead = { marker: null, attaching: false, markerPos: null, posePos: null };
        const scene = BS.BanterScene.GetInstance();
        scene.On('pose-update', e => {
            const h = e && e.detail && e.detail.head;
            if (h && h.position) head.posePos = h.position;
        });
        const attach = async () => {
            const uid = scene.localUser && scene.localUser.uid;
            if (!uid || head.marker || head.attaching) return;
            head.attaching = true;
            try {
                const go = await new BS.GameObject("GameSoundsHead").Async();
                head.marker = go;
                if (typeof BS.AttachedObject === 'function') {
                    const point = BS.AvatarBoneName ? BS.AvatarBoneName.HEAD : 0;
                    const attached = await go.AddComponent(new BS.AttachedObject({ uid, avatarAttachmentPoint: point }));
                    await attached.Attach(uid);
                } else if (typeof scene.LegacyAttachObject === 'function' && BS.LegacyAttachmentPosition) {
                    await scene.LegacyAttachObject(go, uid, BS.LegacyAttachmentPosition.HEAD);
                } else {
                    return; // no way to attach here: pose-update only
                }
                const PN = BS.PN || BS.PropertyName;
                if (typeof go.WatchTransform === 'function' && PN) {
                    await go.WatchTransform([PN.position], t => {
                        if (head.marker === go && t && t.position) head.markerPos = t.position;
                    });
                }
            } finally {
                head.attaching = false;
            }
        };
        const tryAttach = () => attach().catch(e => console.warn("Game sounds: could not follow the head", e));
        // The SDK drops attachments when the player leaves, so the marker is made again when they
        // come back (a moment later, so the SDK is ready).
        scene.On('user-left', e => {
            if (!(e && e.detail && e.detail.isLocal)) return;
            try { if (head.marker) head.marker.Destroy(); } catch (err) { }
            head.marker = null;
            head.markerPos = null;
        });
        scene.On('user-joined', e => {
            if (e && e.detail && e.detail.isLocal && !head.marker) setTimeout(tryAttach, 5000);
        });
        (async () => {
            while (!scene.localUser || scene.localUser.uid === undefined) await new Promise(r => setTimeout(r, 500));
            await tryAttach();
        })();
        return head;
    }

    // 0-1: how loud a sound from `centre` (a world position) is for the local player.
    function distanceGain(centre, near, far) {
        const head = headTracker();
        const p = head.markerPos || head.posePos;
        if (!p || !centre) return 1; // not known yet, so play it
        const d = Math.hypot(p.x - centre.x, p.y - centre.y, p.z - centre.z);
        if (d <= near) return 1;
        if (!(far > near) || d >= far) return 0;
        const f = 1 - (d - near) / (far - near);
        return f * f;
    }

    // Deletes an object and everything in it. The SDK's page takes only the object itself off its list and
    // keeps all its children, so without this the list would grow with every rebuild.
    function destroyTree(obj) {
        try {
            const inside = new Map(); // each object's children
            for (const o of Object.values(obj.scene.objects)) {
                const id = String(o.parent);
                if (inside.has(id)) inside.get(id).push(o);
                else inside.set(id, [o]);
            }
            const forget = parent => {
                const id = String(parent.unityId);
                const children = parent.unityId ? inside.get(id) : null;
                if (!children) return;
                inside.delete(id);
                for (const o of children) {
                    forget(o);
                    o.Destroy(true); // off the page's list only: Unity deletes it along with obj
                }
            };
            forget(obj);
        } catch (e) { console.warn("Could not clear a deleted object's children", e); }
        obj.Destroy();
    }

    // --- Deleting the table when far away ---
    // Beyond `cull-distance` metres the whole table is deleted (its objects and UI panels), and it is
    // built again when the player comes back, so a game nobody is near costs next to nothing. It is
    // never shrunk to nothing instead: the SDK drops a panel whose scale is 0. The game logic and the
    // host duties keep running meanwhile; nothing in them may need the panels.
    function distanceSwitch(game) {
        const head = headTracker();
        const c = game.parseVector3(game.params.position);
        const centre = { x: c.x, y: c.y + 1, z: c.z }; // table height
        const far = game.params.cullDistance;
        let busy = false; // one change at a time: a player may turn round while the table is being built
        let retryAt = 0;
        const distance = () => {
            const p = head.markerPos || head.posePos;
            return p ? Math.hypot(p.x - centre.x, p.y - centre.y, p.z - centre.z) : null;
        };
        const show = async () => {
            try {
                await game.buildEnvironment();
            } catch (err) {
                await deleteTable(game); // whatever was built of it
                retryAt = steadyNow() + 10000;
                throw err;
            }
            game.culled = false;
            if (game.gameState) game.updateUI();
        };
        const check = async () => {
            const d = distance();
            if (busy || d === null || steadyNow() < retryAt) return;
            if (game.culled ? d >= far : d <= far + 1) return;
            busy = true;
            try {
                if (game.culled) {
                    await show();
                    game.log(`Table built (${d.toFixed(1)} m away).`);
                } else {
                    await deleteTable(game);
                    game.log(`Table deleted (${d.toFixed(1)} m away).`);
                }
            } catch (err) {
                console.warn("Building or deleting the table failed", err);
            } finally {
                busy = false;
            }
        };
        return {
            // Builds the table, unless the player is far from it. Their position can take a moment to
            // arrive; if it doesn't, the table is built anyway.
            async start() {
                game.culled = true;
                if (far > 0) {
                    for (let i = 0; i < 20 && distance() === null; i++) await new Promise(r => setTimeout(r, 250));
                    setInterval(check, 1000);
                    if (distance() > far) return;
                }
                busy = true;
                try { await show(); }
                catch (err) {
                    console.error("Building the table failed", err);
                    if (!(far > 0)) setTimeout(() => show().catch(e => console.error("Building the table failed", e)), 10000);
                }
                finally { busy = false; }
            }
        };
    }

    // Deletes the table. The panels' elements go first, one by one: deleting only the object leaves
    // them all in the page's list of elements, which would grow with every rebuild.
    async function deleteTable(game) {
        const { ui, root } = game;
        game.culled = true;
        game.ui = game.emptyUI();
        game.root = null;
        game.isConfirmationDialogOpen = false;
        game.confirmCallback = null;
        game.confirmState = null;
        if (game.onTableDeleted) game.onTableDeleted();
        // Things still being added to the old table finish first, so none are left behind.
        await Promise.race([
            Promise.allSettled([game._infoButton, ...ui.slices.map(s => s.handBusy)]),
            new Promise(r => setTimeout(r, 8000))
        ]);
        for (const el of [...ui.slices.flatMap(s => [s.sRoot, s.hRoot]), ui.centralPanel && ui.centralPanel.rootEl]) {
            try { if (el) el.Destroy(); } catch (err) { console.warn("Deleting a panel failed", err); }
        }
        await new Promise(r => setTimeout(r, 60)); // let the elements go before their panels do
        if (root) destroyTree(root);
    }

    // --- Times from other players ---
    // Timestamps in the game state come from the clock of whoever wrote them, and players' clocks can
    // be minutes or hours apart. So a stored timestamp is never compared with this device's clock:
    // it's treated as a marker, and its age is counted from when this device first saw it.
    const firstSeen = new Map();
    // `event` names what the timestamp belongs to (a host's tenure, a player's timer), so a new
    // event gets a fresh age even if its timestamp matches an earlier one.
    function ageOf(ts, event = '') {
        const key = `${event}|${ts}`;
        if (!firstSeen.has(key)) firstSeen.set(key, steadyNow());
        return steadyNow() - firstSeen.get(key);
    }

    // --- Shared internet time ---
    // Players' clocks can be minutes apart, so times saved in the game (a turn's start, a deadline) can't be
    // compared with this device's clock directly. When the game loads it asks the internet for the time
    // (firer.at first, then public time servers) and netNow() is that time, kept running on a steady clock
    // (performance.now, which changing the device's clock doesn't move). If no source answers, netNow() is
    // this device's own clock and NET_TIME.synced stays false. A time saved in the game counts as internet
    // time only if it was saved with a matching internet-time copy beside it; anything else is timed from when this device first saw
    // it, as before. Every minute the steady clock is checked against the device's clock: if they have
    // drifted apart (the clock was changed, or the device slept), the time is asked for again, and until it
    // answers the game falls back to the device's clock. One check is shared by every FireRat game on the page.
    const NET_TIME = (() => {
        const w = typeof window !== 'undefined' ? window : {};
        if (w.__firerNetTime4) return w.__firerNetTime4;
        const mono = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
        const clock = { synced: false, source: 'device', base: null, offset: 0, mono };
        const listeners = new Set();
        clock.onChange = fn => { listeners.add(fn); };
        const changed = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
        w.__firerNetTime4 = clock;
        clock.now = () => clock.synced && clock.base ? clock.base.net + (mono() - clock.base.mono) : Date.now();
        // Asks one source; returns the internet time at the steady-clock moment the answer arrived (half the
        // round trip after the server read its clock).
        const ask = async (url, read) => {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
            try {
                const m0 = mono();
                const res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const server = await read(res);
                const m1 = mono();
                if (!Number.isFinite(server)) throw new Error('no time in the answer');
                return { net: server + (m1 - m0) / 2, mono: m1, wall: Date.now() };
            } finally { if (timer) clearTimeout(timer); }
        };
        const SOURCES = [
            // firer.at (GitHub Pages): its Date header, which a game can only read if the site lets other sites
            // see it (Access-Control-Expose-Headers: Date). It doesn't yet, so this is skipped quickly for now.
            ['firer.at', 'https://firer.at/', async r => { const d = r.headers.get('date'); return d ? Date.parse(d) + 500 : NaN; }], // whole seconds: +0.5 s on average
            // Public time servers that any website may ask (no key).
            ['timeapi.io', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }],
            ['utctime.app', 'https://utctime.app/api/now', async r => { const j = await r.json(); return Number(j.unix_ms); }],
            ['timezone.io', 'https://worldtime.timezone.io/api/timezone/Etc/UTC', async r => { const j = await r.json(); return Date.parse(j.utc_datetime); }],
            ['timeapi.io (again)', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }]
        ];
        const calibrate = async () => {
            if (typeof fetch !== 'function') return false;
            for (const [name, url, read] of SOURCES) {
                try {
                    const base = await ask(url, read);
                    if (Math.abs(base.net - base.wall) > 30 * 24 * 3600 * 1000) throw new Error('implausible time');
                    clock.base = base;
                    clock.offset = base.net - base.wall;
                    clock.synced = true;
                    clock.source = name;
                    console.log(`Internet time from ${name}: this device's clock is ${Math.round(-clock.offset)} ms off`);
                    return true;
                } catch (e) { console.warn(`Internet time from ${name} failed:`, e && e.message ? e.message : e); }
            }
            console.warn("No internet time: using this device's clock");
            return false;
        };
        let checking = true; // one lookup at a time, the first one included
        let failures = 0;
        const lookup = async () => {
            checking = true;
            const was = clock.synced;
            let ok = false;
            try { ok = await calibrate(); } finally { checking = false; }
            if (ok) failures = 0;
            else {
                clock.synced = false; // the old answer (if any) is dropped only now
                // Asked again after 1, 2, 4... minutes, at most every 10, by a timer of its own.
                failures++;
                setTimeout(() => { if (!checking && !clock.synced) lookup(); }, Math.min(600000, 60000 * 2 ** (failures - 1)));
            }
            if (was || clock.synced) changed();
            return ok;
        };
        clock.ready = lookup().then(ok => { if (!ok) changed(); return ok; });
        // While it has the time, every minute: has the device's clock drifted from the steady clock?
        setInterval(() => {
            if (checking || !clock.synced) return;
            const drift = Date.now() - (clock.base.wall + (mono() - clock.base.mono));
            if (Math.abs(drift) >= 2000) lookup();
        }, 60000);
        return clock;
    })();
    // This device's steady clock (ms), for timing things locally: changing the device's clock doesn't move it.
    const steadyNow = () => NET_TIME.mono();
    const netNow = () => Math.round(NET_TIME.now());

    // A time saved in the game state is internet time only if a copy of it is saved beside it under the same
    // name plus "Net" (turnStartTime and turnStartTimeNet). setNetTime() writes both; a device without
    // internet time writes null as the copy, and older versions don't write it at all, so their times don't
    // match their copy and are timed the old way.
    function setNetTime(obj, key, t = netNow()) {
        obj[key] = t;
        obj[key + 'Net'] = NET_TIME.synced ? t : null;
        return t;
    }
    // The same as an object's fields, for building one: { ...netField('hostSince') }.
    function netField(key, t = netNow()) {
        return { [key]: t, [key + 'Net']: NET_TIME.synced ? t : null };
    }
    // Whether obj[key] was saved as internet time (and this device has it too).
    function netSaved(obj, key) {
        const t = obj ? obj[key] : 0;
        return NET_TIME.synced && typeof t === 'number' && t > 0 && obj[key + 'Net'] === t;
    }
    // The last internet-time age read for each timer, and when (steady clock): if internet time is lost, the
    // timer carries on from that age instead of from when this device first saw it.
    const lastNetAge = new Map();
    function netAge(k, age) {
        lastNetAge.set(k, { age, at: steadyNow() });
        if (lastNetAge.size > 200) lastNetAge.delete(lastNetAge.keys().next().value);
        return age;
    }
    function keptAge(k, local) {
        const n = lastNetAge.get(k);
        return n ? n.age + (steadyNow() - n.at) : local;
    }
    // Age of a time saved in the game state (a turn's start, a disconnect, the host's start): by internet time
    // when it was saved as one and this device has it, so every player and a new host agree; otherwise from
    // when this device first saw it (ageOf).
    function savedAge(obj, key, event = '') {
        const t = obj ? obj[key] : 0;
        const local = ageOf(t, event); // always started: a timer never read by internet time counts from here
        return netSaved(obj, key) ? netAge(`${event}|${t}`, Math.max(0, netNow() - t)) : keptAge(`${event}|${t}`, local);
    }

    // --- Host ---
    // One person, the host, runs the timers, kicks and automatic steps. When the host leaves the
    // space (or none is set), the next host is the connected player in the game with the lowest uid,
    // or the lowest uid in the space when nobody is playing. Everyone works this out the same way, so
    // only that person takes over and saves it. The host has to be gone for HOST_GRACE_MS first, and
    // nobody takes over in their first HOST_GRACE_MS after loading, while the user list fills in.
    const HOST_GRACE_MS = 5000;
    // A host who isn't seated in the game while others are playing hands over to the seated player with
    // the lowest uid after HOST_AWAY_MS (unless the host is the space owner or an admin). Players who go
    // AFK at the table are removed by the game's own timers, so an AFK host ends up here too.
    const HOST_AWAY_MS = 3 * 60 * 1000;
    // After any host change, only the space owner and admins can use CLAIM HOST for this long.
    const HOST_CLAIM_COOLDOWN_MS = 2 * 60 * 1000;
    const isStaff = (uid, state) => {
        if (!uid) return false;
        const owner = scene.space && scene.space.owner && String(scene.space.owner.uid);
        if (String(uid) === owner) return true;
        if (scene.localUser && String(scene.localUser.uid) === String(uid)) return !!scene.localUser.isSpaceAdmin;
        return state?.currentHostUid === uid && state.hostIsAdmin === true;
    };
    function hostFor(game) {
        const users = scene.users || {};
        const state = game.gameState;
        const host = state && state.currentHostUid;
        const now = steadyNow(); // local timers only (never compared with saved times)
        const seated = Object.keys((state && state.players) || {}).filter(uid => users[uid]).sort();
        // Local timers: when this host started, and since when they've been sitting out.
        if (!game._hostWatch || game._hostWatch.uid !== host) game._hostWatch = { uid: host, since: now };
        if (state && state.hostSince) ageOf(state.hostSince, `host:${host}`); // start its age on this device's clock (see hostChangeAge)
        // Only time sitting out while a game is on counts (not lobby time).
        // Wait for hosts of older games to publish their local admin status.
        const out = !!host && state.gameStarted && seated.length > 0 && !seated.includes(host) &&
            typeof state.hostIsAdmin === "boolean" && !isStaff(host, state);
        if (!out) game._hostOut = null;
        else if (!game._hostOut || game._hostOut.uid !== host) game._hostOut = { uid: host, since: now };
        if (host && users[host]) {
            game._hostGone = null;
            // The host keeps running the game until the replacement has saved itself as host, so
            // there is never a gap with nobody hosting while the clients' timers disagree.
            const local = scene.localUser && String(scene.localUser.uid);
            if (game._hostOut && now - game._hostOut.since >= HOST_AWAY_MS && local !== String(host)) return seated[0];
            return host;
        }
        if (host) {
            if (!game._hostGone || game._hostGone.uid !== host) game._hostGone = { uid: host, since: now };
            const loadedAt = game.readyTime || now;
            if (now - game._hostGone.since < HOST_GRACE_MS || now - loadedAt < HOST_GRACE_MS) return host;
        }
        // No host saved yet: nobody is elected in the first HOST_GRACE_MS after loading either, while
        // the user list and the saved state fill in.
        if (!host && (!game.readyTime || now - game.readyTime < HOST_GRACE_MS)) return null;
        return seated[0] || Object.keys(users).sort()[0] || null;
    }

    class UnoGame {
        constructor() {
            this.gameState = null;
            this.selectedCardIds = [];
            this.ui = this.emptyUI();
            this.isConfirmationDialogOpen = false;
            this.confirmCallback = null;
            this.confirmState = null; // the open question: { type, slice, stillValid } (see confirm)
            this.handPage = 0; // which cards of a big hand are shown
            this.isMuted = false;
            this.playersInitiallyLoaded = {}; // Track initial disconnected state for sound suppression
            this.joinTime = Date.now(); // Timestamp when this client first fully synced the game state
            this.firstSyncDone = false; // Flag to ensure playersInitiallyLoaded is set only once

            const urlParams = new URLSearchParams(window.location.search);
            const getParam = (attr, defaultValue) => {
                return urlParams.get(attr) ||
                       (currentScript && currentScript.getAttribute(attr)) ||
                       (currentScript && currentScript.dataset?.[attr]) ||
                       defaultValue;
            };

            this.params = {
                position: getParam("position", "0 0 0"),
                volume: parseFloat(getParam("sound-volume", "0.4")), // 0-1; 0 = no sounds
                soundNear: parseFloat(getParam("sound-near", "2.5")), // metres: full volume within this
                soundFar: parseFloat(getParam("sound-far", "10")), // metres: silent from here
                cullDistance: parseFloat(getParam("cull-distance", "20")), // metres: switched off beyond this (0 = never)
                rotation: getParam("rotation", "0 0 0"),
                instance: getParam("instance", "demo-uno"), // Unique instance for Uno
                debug: getParam("debug", "false") === "true"
            };
            if (isNaN(this.params.volume)) this.params.volume = 0.4;
            if (isNaN(this.params.soundNear)) this.params.soundNear = 2.5;
            if (isNaN(this.params.soundFar)) this.params.soundFar = 10;
            if (isNaN(this.params.cullDistance)) this.params.cullDistance = 20;
            this.stateKey = this.params.instance; // Changed STATE_KEY to this.stateKey
        }

        // The panels and buttons while there is no table (see deleteTable).
        emptyUI() {
            return {
                slices: [],
                centralPanel: null,
                colorChoiceRow: null, // Will be initialized dynamically
                confirmButtonsRow: null, // To control visibility of default confirm/cancel buttons
            };
        }

        parseVector3(str) {
            const parts = str.trim().split(/[\s,]+/).map(parseFloat);
            return new BS.Vector3(parts[0] || 0, parts[1] || 0, parts[2] || 0);
        }

        log(...args) {
            if (this.params.debug) console.log("[UNO Banter]", ...args);
        }

        // A sound saved in the game state. The host plays its own at once, before the room echoes it back.
        playSoundOnce(sound) {
            this._playedSounds = this._playedSounds || [];
            const id = `${sound.file}|${sound.ts}`;
            if (this._playedSounds.includes(id)) return;
            this._playedSounds = [...this._playedSounds.slice(-19), id];
            this.playLocalSound(sound.file);
        }

        playLocalSound(soundFile) {
            if (this.isMuted) return;
            const now = Date.now();
            this.audioTracker = this.audioTracker || {};
            if (this.audioTracker[soundFile] && now - this.audioTracker[soundFile] < 100) return;
            this.audioTracker[soundFile] = now;

            // The original recordings are in Assets/, the newer sounds in Assets/sfx/ (made by
            // sound-tools/make_sounds.py). A list means several takes, picked at random.
            const soundMap = {
                "join": "playerJoin.ogg",
                "leave": "sfx/leave.ogg",
                "start": "gameStart.ogg",
                "play_card": "card_flick.ogg",
                "draw_card": "sfx/draw.ogg",
                "uno": "sfx/uno.ogg",
                "win": "sfx/win.ogg",
                "pass": "sfx/pass.ogg"
            };
            let file = soundMap[soundFile];
            if (Array.isArray(file)) file = file[Math.floor(Math.random() * file.length)];
            const url = file && "https://uno.firer.at/Assets/" + encodeURI(file);
            if (!url) {
                this.log("Sound not found:", soundFile);
                return;
            }

            const audio = new Audio(url);
            audio.crossOrigin = "anonymous";
            // Quieter the further you are from the table (see distanceGain)
            const volume = this.params.volume * distanceGain(this.parseVector3(this.params.position), this.params.soundNear, this.params.soundFar);
            if (!(volume > 0.005)) return;
            audio.volume = Math.min(1, volume);
            audio.play().catch(e => this.log("Audio play failed: " + e.message));
        }

        async init() {
            if (scene) return;
            scene = BS.BanterScene.GetInstance();

            // Wait for Unity to load before proceeding with anything that depends on scene.localUser or scene.space
            if (!scene.unityLoaded) {
                await new Promise(resolve => {
                    scene.On("unity-loaded", resolve);
                    window.addEventListener("unity-loaded", resolve, { once: true });
                });
            }

            this.log("Initializing Uno Game...");
            await distanceSwitch(this).start(); // also starts following the head, for sound distance

            // Setup BanterSpace state for state management AFTER unity is loaded
            scene.On("space-state-changed", this.onSpaceStateChanged.bind(this));
            scene.On("user-left", this.onSpaceUserLeft.bind(this)); // Listen for user leaving the space
            // Trigger initial state sync immediately after registering the listener
            this.sync();

            setInterval(() => this.tick(), 1000); // Renamed tickTimers to tick
            this.readyTime = steadyNow();
        }

        async buildEnvironment() {
            const rootPos = this.parseVector3(this.params.position);
            const rootRot = this.parseVector3(this.params.rotation);
            this.root = await new BS.GameObject({ name: "UNO_Root", localPosition: rootPos, localEulerAngles: rootRot }).Async();

            // Main Table Base (Circle)
            const tableObj = await new BS.GameObject({ name: "UNO_TableBase", parent: this.root, localPosition: new BS.Vector3(0, 1, 0), localEulerAngles: new BS.Vector3(90, 0, 0) }).Async();
            await tableObj.AddComponent(new BS.BanterCircle({
                radius: 1.5,
                segments: 32,
                thetaStart: 0,
                thetaLength: Math.PI * 2
            }));
            await tableObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.08, 0.08, 0.1, 1) }));

            // Center Deck Box (Draw Pile)
            const deckObj = await new BS.GameObject({ name: "UNO_DrawPile", parent: this.root, localPosition: new BS.Vector3(-0.2, 1.05, 0) }).Async();
            await deckObj.AddComponent(new BS.BanterBox({ width: 0.3, height: 0.1, depth: 0.2 }));
            await deckObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.15, 0.15, 0.15, 1) }));

            // Center Discard Pile
            const discardObj = await new BS.GameObject({ name: "UNO_DiscardPile", parent: this.root, localPosition: new BS.Vector3(0.2, 1.05, 0) }).Async();
            await discardObj.AddComponent(new BS.BanterBox({ width: 0.3, height: 0.1, depth: 0.2 }));
            await discardObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.15, 0.15, 0.15, 1) }));

            // Player Slices
            this.ui.slices = [];
            for (let i = 0; i < MAX_PLAYERS; i++) {
                this.ui.slices.push(await this.buildPlayerSlice(i));
            }

            // Central Hub UI
            await this.buildCentralUI();
            this._infoButton = this.addInfoButton(); // not awaited: the game doesn't wait for the button

            this.log("Environment built.");
        }

        async buildPlayerSlice(index) {
            const angleDeg = (360 / MAX_PLAYERS) * index;
            const sliceRoot = await new BS.GameObject({
                name: `UNO_PlayerSlice_${index}`,
                parent: this.root,
                localEulerAngles: new BS.Vector3(0, angleDeg, 0)
            }).Async();

            // Geometric Wedge for the placemat
            const wedgeObj = await new BS.GameObject({ name: "UNO_Placemat", parent: sliceRoot, localPosition: new BS.Vector3(0, 1.01, 0), localEulerAngles: new BS.Vector3(90, 0, 0) }).Async();
            const sliceAngleRad = Math.PI * 2 / MAX_PLAYERS;
            await wedgeObj.AddComponent(new BS.BanterCircle({
                radius: 1.6,
                segments: 8,
                thetaStart: (Math.PI / 2) - (sliceAngleRad * 0.95) / 2,
                thetaLength: sliceAngleRad * 0.95
            }));
            const matNormal = await wedgeObj.AddComponent(new BS.BanterMaterial(
                "Unlit/Color",
                null,
                new BS.Vector4(0.15, 0.15, 0.15, 1),
                0, // BS.MaterialSide.Front
                false,
                "UNO_Wedge_" + index
            ));

            // 1. Status Bar UI (Always visible if player is present, near table edge)
            const statusObj = await new BS.GameObject({
                name: "UNO_StatusUI",
                parent: sliceRoot,
                localPosition: new BS.Vector3(0, 1.15, 1.55),
                localEulerAngles: new BS.Vector3(35, 180, 0),
                localScale: new BS.Vector3(0.10, 0.10, 0.10)
            }).Async();

            const sPanel = await statusObj.AddComponent(new BS.BanterUI(new BS.Vector2(750, 130), false));
            const sRoot = sPanel.CreateVisualElement();
            await sRoot.Async();
            sRoot.SetStyles({
                backgroundColor: 'rgba(0, 0, 0, 0.8)',
                display: 'none',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                width: '100%',
                height: '100%',
                paddingTop: '30px',
                paddingBottom: '30px',
                paddingLeft: '30px',
                paddingRight: '30px',
                borderRadius: '40px',
                borderWidth: '4px',
                borderColor: 'rgba(102, 102, 102, 1)'
            });

            const nameText = sPanel.CreateLabel(undefined, sRoot);
            await nameText.Async();
            nameText.text = "Empty Seat";
            nameText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '28px', fontWeight: 'bold', marginRight: '40px', marginLeft: '15px' }); // Added marginRight

            const statusText = sPanel.CreateLabel(undefined, sRoot);
            await statusText.Async();
            statusText.text = "";
            statusText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgba(255, 204, 0, 1)', fontSize: '25px', marginRight: '40px' }); // Added marginRight

            const timerText = sPanel.CreateLabel(undefined, sRoot);
            await timerText.Async();
            timerText.text = "";
            timerText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgba(255, 51, 51, 1)', fontSize: '20px', fontWeight: 'bold' });

            return {
                root: sliceRoot,
                wedgeMat: matNormal,
                statusObj, sRoot, nameText, statusText, timerText,
                handReady: false, handParts: null, handBusy: null // (see showHandPanel)
            };
        }

        // The hand panel is large and only its own player sees it, so it exists only at the local
        // player's seat: it is built when they sit down there and deleted when they leave it.
        showHandPanel(slice, index, wanted) {
            if (slice.handBusy || slice.handReady === wanted || Date.now() < (slice.handRetryAt || 0)) return;
            slice.handBusy = (async () => {
                let done = false;
                try {
                    if (wanted) {
                        Object.assign(slice, await this.buildHand(slice));
                        slice.handReady = true;
                    } else await this.deleteHand(slice);
                    done = true;
                } catch (err) {
                    console.warn("[UNO Banter] The hand panel could not be built or deleted:", err);
                    slice.handRetryAt = Date.now() + 5000;
                    await this.deleteHand(slice).catch(() => { });
                }
                slice.handBusy = null;
                if (done && this.ui.slices[index] === slice) this.updateUI();
            })();
        }

        async deleteHand(slice) {
            if (this.confirmState && this.confirmState.slice === slice) this.closeConfirm();
            const parts = slice.handParts;
            slice.handReady = false;
            slice.handParts = slice.hRoot = null;
            if (!parts) return;
            // The elements first: deleting only the object would leave them in the page's list.
            try { if (parts.hRoot) parts.hRoot.Destroy(); } catch (err) { console.warn(err); }
            await new Promise(r => setTimeout(r, 60));
            destroyTree(parts.handObj);
        }

        // Floating and tilted towards its player.
        async buildHand(slice) {
            const handObj = await new BS.GameObject({
                name: "UNO_HandUI",
                parent: slice.root,
                localPosition: new BS.Vector3(0, 1.35, 1.18),
                localEulerAngles: new BS.Vector3(60, 180, 0),
                localScale: new BS.Vector3(0.08, 0.08, 0.08)
            }).Async();

            slice.handParts = { handObj }; // so a half-built hand can be deleted too
            const hPanel = await handObj.AddComponent(new BS.BanterUI(new BS.Vector2(900, 900), false));
            const hRoot = hPanel.CreateVisualElement();
            slice.handParts.hRoot = hRoot;
            await hRoot.Async();
            hRoot.SetStyles({
                backgroundColor: 'rgba(25, 25, 25, 0.93)',
                display: 'none',
                flexDirection: 'column',
                alignItems: 'center',
                width: '100%',
                height: '100%',
                paddingTop: '20px',
                paddingRight: '20px',
                paddingBottom: '20px',
                paddingLeft: '20px',
                borderRadius: '25px',
                borderWidth: '3px',
                borderColor: 'rgba(102, 102, 102, 1)'
            });

            // Set the panel's root to transparent to prevent white background bleed-through
            if (hRoot.parent && hRoot.parent.SetStyles) {
                hRoot.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });
            }

            const actionsRow = hPanel.CreateVisualElement(hRoot);
            await actionsRow.Async();
            actionsRow.SetStyles({
                display: 'flex',
                width: '100%',
                flexDirection: 'row',
                flexWrap: 'wrap',
                justifyContent: 'center',
                marginBottom: '20px',
                backgroundColor: 'rgba(0, 0, 0, 0)' // This should be fully transparent
            });

            const selectionLabel = hPanel.CreateLabel(undefined, actionsRow);
            await selectionLabel.Async();
            selectionLabel.text = "";
            selectionLabel.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '28px', fontWeight: 'bold', marginRight: '20px' });

            const createBtn = async (pnl, parent, text, color, handler) => {
                const btn = pnl.CreateButton(parent);
                await btn.Async();
                btn.text = text;
                btn.SetStyles({ backgroundColor: color, color: 'white', paddingTop: '15px', paddingBottom: '15px', paddingLeft: '30px', paddingRight: '30px', borderRadius: '12px', fontSize: '25px', borderWidth: '0px', marginRight: '20px' }); // Added marginRight
                btn.OnClick(handler);
                return btn;
            };

            const playBtn = await createBtn(hPanel, actionsRow, "PLAY CARD", "#4CAF50", () => {
                if (this.selectedCardIds.length > 0) {
                    const cardId = this.selectedCardIds[0];
                    const localPlayer = this.gameState.players[scene.localUser.uid];
                    const cardToPlay = localPlayer.hand.find(c => c.id === cardId);

                    // For wild cards, we just confirm playing the card. Color choice happens after the state update.
                    const isWild = cardToPlay && (cardToPlay.type === "wild" || cardToPlay.type === "wild_draw_4");
                    this.confirm(isWild ? "Play this Wild card?" : "Play this card?", () => {
                        this.sendAction("play-card", { cardId });
                        this.selectedCardIds = [];
                    }, () => this.canPlayNow(cardId));
                }
            });
            const drawBtn = await createBtn(hPanel, actionsRow, "DRAW CARD", "#FF9800", () => {
                const pending = this.gameState?.pendingDraw || 0;
                this.confirm(pending > 0 ? `Take ${pending} cards and end your turn?` : "Draw a card?", () => {
                    this.sendAction("draw-card");
                    this.selectedCardIds = [];
                }, (state, me) => state.currentPlayerId === me.id && !me.hasDrawnThisTurn && (state.pendingDraw || 0) === pending);
            });
            const passBtn = await createBtn(hPanel, actionsRow, "PASS", "#607D8B", () => {
                this.confirm("Pass your turn?", () => {
                    this.sendAction("pass-turn");
                    this.selectedCardIds = [];
                }, (state, me) => state.currentPlayerId === me.id && me.hasDrawnThisTurn);
            });
            const unoBtn = await createBtn(hPanel, actionsRow, "UNO!", "#F44336", () => {
                this.sendAction("call-uno");
            });
            // Only with Auto UNO Penalty off, while someone who forgot to call UNO can be caught
            const catchBtn = await createBtn(hPanel, actionsRow, "CATCH!", "#E91E63", () => {
                if (catchBtn._targetId) this.sendAction("catch-uno", { targetPlayerId: catchBtn._targetId });
            });
            catchBtn.SetStyles({ display: 'none' });
            const moreBtn = await createBtn(hPanel, actionsRow, "MORE CARDS", "#3F51B5", () => {
                if (this.isConfirmationDialogOpen) return;
                this.handPage++; // (updateUI goes back to the first cards after the last)
                this.updateUI();
            });
            moreBtn.SetStyles({ display: 'none' });
            const turnIndicatorBtn = await createBtn(hPanel, actionsRow, "WAITING...", "#444444", () => {});

            const cardsScroll = hPanel.CreateScrollView(hRoot);
            await cardsScroll.Async();
            cardsScroll.SetStyles({
                width: '100%',
                height: '800px',
                backgroundColor: 'rgba(0, 0, 0, 0)',
                marginBottom: '20px',
                overflow: 'scroll'
            });

            const cardsGrid = hPanel.CreateVisualElement(cardsScroll);
            await cardsGrid.Async();
            cardsGrid.SetStyles({
                display: 'flex',
                flexWrap: 'wrap',
                flexDirection: 'row',
                justifyContent: 'center',
                width: '100%',
                backgroundColor: 'rgba(0, 0, 0, 0)'
            });

            const cardUIs = [];
            for (let i = 0; i < MAX_HAND_CARDS; i++) {
                const cardContainer = hPanel.CreateVisualElement(cardsGrid);
                await cardContainer.Async();
                cardContainer.SetStyles({
                    display: 'none',
                    width: '180px',
                    height: '250px',
                    backgroundColor: 'rgba(51, 51, 51, 1)',
                    padding: '15px',
                    borderRadius: '12px',
                    borderWidth: '4px',
                    borderColor: 'rgba(170, 170, 170, 1)',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    marginRight: '12px',
                    marginBottom: '12px'
                });

                const cardLabel = hPanel.CreateLabel("", cardContainer);
                await cardLabel.Async();
                cardLabel.SetStyles({
                    width: '100%',
                    height: '100%',
                    color: '#000000',
                    fontSize: '30px',
                    fontWeight: 'bold',
                    textAlign: 'center'
                });

                cardContainer.OnClick(() => this.onCardClick(i));
                cardUIs.push({ container: cardContainer, label: cardLabel });
            }

            // --- Confirmation Overlay (Moved to Hand UI) ---
            const confirmOverlay = hPanel.CreateVisualElement(hRoot);
            await confirmOverlay.Async();
            confirmOverlay.SetStyles({
                display: 'none',
                position: 'absolute',
                top: '0', left: '0', width: '100%', height: '100%',
                backgroundColor: 'rgba(0, 0, 0, 0.8)',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                paddingTop: '20px',
                paddingBottom: '20px',
                paddingLeft: '20px',
                paddingRight: '20px',
                borderRadius: '25px'
            });

            const confirmMsg = hPanel.CreateLabel(undefined, confirmOverlay);
            await confirmMsg.Async();
            confirmMsg.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '36px', marginBottom: '20px', fontWeight: 'bold' });

            const confirmButtonsRow = hPanel.CreateVisualElement(confirmOverlay);
            await confirmButtonsRow.Async();
            confirmButtonsRow.SetStyles({
                display: 'none',
                flexDirection: 'row',
                backgroundColor: 'rgba(0, 0, 0, 0)'
            });

            await createBtn(hPanel, confirmButtonsRow, "CANCEL", "#F44336", () => this.closeConfirm());
            await createBtn(hPanel, confirmButtonsRow, "CONFIRM", "#4CAF50", () => {
                const callback = this.confirmCallback;
                this.closeConfirm();
                if (callback) callback();
            });

            const colorChoiceRow = hPanel.CreateVisualElement(confirmOverlay);
            await colorChoiceRow.Async();
            colorChoiceRow.SetStyles({
                display: 'none',
                flexDirection: 'row',
                marginBottom: '30px',
                backgroundColor: 'rgba(0,0,0,0)'
            });

            const createColorBtn = async (colorName, hexColor) => {
                const btn = hPanel.CreateButton(colorChoiceRow);
                await btn.Async();
                btn.text = colorName.toUpperCase();
                btn.SetStyles({
                    backgroundColor: hexColor,
                    color: colorName === "YELLOW" ? "black" : "white",
                    paddingTop: '15px',
                    paddingBottom: '15px',
                    paddingLeft: '30px',
                    paddingRight: '30px',
                    borderRadius: '12px',
                    fontSize: '25px',
                    borderWidth: '0px',
                    marginRight: '20px'
                });
                btn.OnClick(() => {
                    if (this.confirmCallback) this.confirmCallback(colorName.toLowerCase());
                });
            };

            await createColorBtn("RED", "#F44336");
            await createColorBtn("BLUE", "#2196F3");
            await createColorBtn("GREEN", "#4CAF50");
            await createColorBtn("YELLOW", "#FFEB3B");

            // Swap choice row for 7-0 rule (pre-create MAX_PLAYERS buttons to avoid runtime leaks)
            const swapChoiceRow = hPanel.CreateVisualElement(confirmOverlay);
            await swapChoiceRow.Async();
            swapChoiceRow.SetStyles({
                display: 'none',
                flexDirection: 'row',
                flexWrap: 'wrap',
                justifyContent: 'center',
                marginBottom: '20px',
                backgroundColor: 'rgba(0,0,0,0)'
            });

            const swapPlayerBtns = [];
            for (let si = 0; si < MAX_PLAYERS; si++) {
                const swapBtn = hPanel.CreateButton(swapChoiceRow);
                await swapBtn.Async();
                swapBtn.text = "";
                swapBtn.SetStyles({
                    display: 'none',
                    backgroundColor: '#2196F3',
                    color: 'white',
                    paddingTop: '12px',
                    paddingBottom: '12px',
                    paddingLeft: '20px',
                    paddingRight: '20px',
                    borderRadius: '10px',
                    fontSize: '22px',
                    borderWidth: '0px',
                    marginRight: '10px',
                    marginBottom: '10px'
                });
                swapBtn.OnClick(() => {
                    if (this.confirmCallback && swapBtn._swapTargetId) {
                        this.confirmCallback(swapBtn._swapTargetId);
                    }
                });
                swapPlayerBtns.push(swapBtn);
            }

            return {
                handObj, hRoot, actionsRow, playBtn, drawBtn, passBtn, unoBtn, catchBtn, moreBtn, selectionLabel, cardsGrid, cardUIs,
                confirmOverlay, confirmMsg, confirmButtonsRow, colorChoiceRow, swapChoiceRow, swapPlayerBtns, hPanel, turnIndicatorBtn
            };
        }

        // FireRat's shared (i) info button (credits, setup guide, donate) in the central panel's top
        // right corner. Optional: if game-info.js doesn't load within a few seconds, there's no button.
        async addInfoButton() {
            const c = this.ui.centralPanel;
            if (!c) return;
            const gameInfo = window.FireGameInfo || await new Promise((resolve) => {
                const s = document.createElement('script');
                s.src = 'https://firer.at/donate/game-info.js';
                s.onload = () => resolve(window.FireGameInfo || null);
                s.onerror = () => { console.log('No info button: game-info.js did not load'); resolve(null); };
                setTimeout(() => resolve(window.FireGameInfo || null), 5000);
                document.head.appendChild(s);
            });
            if (!gameInfo || this.ui.centralPanel !== c) return; // (or the table was deleted meanwhile)
            try {
                await gameInfo.attach({
                    panel: c.panel, root: c.rootEl, anchor: c.obj, anchorScale: 0.15,
                    panelPixels: [900, 1000], fontScale: 1.5,
                    mount: { parent: this.root, position: [0, 2.0, 0], parentScale: 1 },
                    game: 'UNO', guideUrl: 'https://uno.firer.at/'
                });
            } catch (e) { console.log('UNO: could not add the info button: ' + (e && e.message || e)); }
        }

        async buildCentralUI() {
            const centralObj = await new BS.GameObject({ name: "UNO_CentralUI", parent: this.root, localPosition: new BS.Vector3(0, 2.0, 0), localScale: new BS.Vector3(0.15, 0.15, 0.15) }).Async();
            let centralBillboardObj = await centralObj.AddComponent(new BS.BanterBillboard({ smoothing: 1, enableXAxis: false, enableYAxis: true }));
            centralBillboardObj.enableXAxis = false;

            const panel = await centralObj.AddComponent(new BS.BanterUI(new BS.Vector2(900, 1000), false));
            const rootEl = panel.CreateVisualElement();
            await rootEl.Async();

            rootEl.SetStyles({
                backgroundColor: 'rgba(10, 10, 10, 0.9)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                paddingTop: '20px',
                paddingBottom: '20px',
                paddingLeft: '20px',
                paddingRight: '20px',
                borderRadius: '25px',
                borderWidth: '4px',
                borderColor: 'rgba(74, 78, 105, 1)',
                width: '900px',
                height: '1050px',
                position: 'absolute',
                top: '0',
                left: '0'
            });

            // Set the central panel's root to transparent
            if (rootEl.parent && rootEl.parent.SetStyles) {
                rootEl.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });
            }

            this.ui.centralPanel = { obj: centralObj, panel, rootEl };

            const title = panel.CreateLabel(undefined, rootEl);
            await title.Async();
            title.text = "UNO!";
            title.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '42px', fontWeight: 'bold', marginBottom: '15px' });
            this.ui.titleLabel = title;

            const statusLabel = panel.CreateLabel(undefined, rootEl);
            await statusLabel.Async();
            statusLabel.text = "";
            statusLabel.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: '#ffcc00', fontSize: '24px', marginBottom: '15px', display: 'none' });
            this.ui.statusLabel = statusLabel;

            const buttonsRow = panel.CreateVisualElement(rootEl);
            await buttonsRow.Async();
            buttonsRow.SetStyles({
                display: 'flex',
                width: '100%',
                flexDirection: 'row',
                flexWrap: 'wrap',
                justifyContent: 'center',
                backgroundColor: 'rgba(0, 0, 0, 0)',
                paddingTop: '5px',
                paddingBottom: '5px',
                paddingLeft: '5px',
                paddingRight: '5px',
                marginTop: '5px',
                marginBottom: '10px',
                marginLeft: '0px',
                marginRight: '0px'
            });

            const createBtn = async (parent, text, color, handler) => {
                const btn = panel.CreateButton(parent);
                await btn.Async();

                if (btn.parent && btn.parent.SetStyles) {
                    btn.parent.SetStyles({ backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none' });
                }

                btn.text = text;
                btn.SetStyles({ backgroundColor: color, color: 'white', paddingTop: '15px', paddingBottom: '15px', paddingLeft: '30px', paddingRight: '30px', borderRadius: '8px', fontSize: '24px', borderWidth: '0px', backgroundImage: 'none', margin: '8px' });
                btn.OnClick(handler);
                return btn;
            };

            this.ui.joinBtn = await createBtn(buttonsRow, "JOIN GAME", "#2196F3", () => this.sendAction("join-game"));
            this.ui.dealBtn = await createBtn(buttonsRow, "START GAME", "#4CAF50", () => this.sendAction("start-game"));
            this.ui.leaveBtn = await createBtn(buttonsRow, "LEAVE GAME", "#F44336", () => this.sendAction("leave-game"));
            this.ui.addAIBtn = await createBtn(buttonsRow, "+ AI", "#6a1b9a", () => this.sendAction("add-ai", { at: Date.now(), id: AI_PREFIX + Math.random().toString(36).slice(2, 8) }));
            this.ui.removeAIBtn = await createBtn(buttonsRow, "- AI", "#4a148c", () => this.sendAction("remove-ai", { at: Date.now() }));
            this.ui.aiLevelBtn = await createBtn(buttonsRow, "AI: HARD", "#7b1fa2", () =>
                this.sendAction("set-ai-level", { level: this.gameState && this.gameState.aiLevel === 'easy' ? 'hard' : 'easy' }));
            this.ui.muteBtn = await createBtn(buttonsRow, this.isMuted ? "🔇" : "🔊", "#607D8B", () => {
                this.isMuted = !this.isMuted;
                this.ui.muteBtn.text = this.isMuted ? "🔇" : "🔊";
            });
            this.ui.claimHostBtn = await createBtn(buttonsRow, "CLAIM HOST", "#e69900", () => this.onHostButton(this.ui.claimHostBtn));

            const creditLabel = panel.CreateLabel(undefined, rootEl);
            await creditLabel.Async();
            creditLabel.text = "UNO! is a registered trademark of Mattel, Inc.\nAdapted for Altspace & Banter by FireRat\nBeta v0.3.3";
            creditLabel.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: '#aaaaaa', fontSize: '25px', marginTop: '20px', textAlign: 'center' });
            this.ui.creditLabel = creditLabel;

            // Whose turn it is and how long they have left (see updateTurnLabel)
            const turnLabel = panel.CreateLabel(undefined, rootEl);
            await turnLabel.Async();
            turnLabel.text = "";
            turnLabel.SetStyles({
                display: 'none',
                backgroundColor: 'rgba(0, 0, 0, 0)',
                color: 'white',
                fontSize: '44px',
                fontWeight: 'bold',
                textAlign: 'center',
                marginBottom: '15px'
            });
            this.ui.turnLabel = turnLabel;

            // Current Card Display Area
            const currentCardContainer = panel.CreateVisualElement(rootEl);
            await currentCardContainer.Async();
            currentCardContainer.SetStyles({
                display: 'none',
                width: '500px',
                height: '320px',
                backgroundColor: 'rgba(0, 0, 0, 0.9)',
                padding: '25px',
                borderRadius: '20px',
                borderWidth: '22px',
                borderColor: 'rgba(0, 0, 0, 1)',
                marginBottom: '20px',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                backgroundImage: 'none'
            });

            const currentCardLabel = panel.CreateLabel(undefined, currentCardContainer);
            await currentCardLabel.Async();
            currentCardLabel.SetStyles({
                backgroundColor: 'rgba(0, 0, 0, 0)',
                width: '100%',
                height: '100%',
                color: 'black',
                fontSize: '58px',
                fontWeight: 'bold',
                textAlign: 'center'
            });

            this.ui.currentCard = { container: currentCardContainer, label: currentCardLabel };

            // Winner Announcement Label
            const winnerLabel = panel.CreateLabel(undefined, rootEl);
            await winnerLabel.Async();
            winnerLabel.text = "";
            winnerLabel.SetStyles({
                display: 'none',
                backgroundColor: 'rgba(0, 0, 0, 0)',
                color: '#ffcc00',
                fontSize: '48px',
                fontWeight: 'bold',
                marginBottom: '20px',
                paddingTop: '10px',
                paddingBottom: '10px',
                paddingLeft: '30px',
                paddingRight: '30px',
                borderRadius: '50px',
                backgroundImage: 'none'
            });
            this.ui.winnerLabel = winnerLabel;

            // House Rules Settings Panel (host-only, pre-game)
            this.ui.settingsBtn = await createBtn(buttonsRow, "⚙ RULES", "#795548", () => {
                this.settingsPanelOpen = !this.settingsPanelOpen;
                this.updateUI();
            });

            const settingsContainer = panel.CreateVisualElement(rootEl);
            await settingsContainer.Async();
            settingsContainer.SetStyles({
                display: 'none',
                flexDirection: 'column',
                alignItems: 'center',
                backgroundColor: 'rgba(30, 30, 30, 0.95)',
                paddingTop: '20px',
                paddingBottom: '20px',
                paddingLeft: '25px',
                paddingRight: '25px',
                borderRadius: '15px',
                borderWidth: '2px',
                borderColor: '#795548',
                marginBottom: '15px',
                width: '820px',
                backgroundImage: 'none'
            });

            const settingsTitle = panel.CreateLabel(undefined, settingsContainer);
            await settingsTitle.Async();
            settingsTitle.text = "HOUSE RULES";
            settingsTitle.SetStyles({ backgroundColor: 'rgba(0,0,0,0)', color: '#FFAB40', fontSize: '28px', fontWeight: 'bold', marginBottom: '15px' });

            // Helper to create a toggle row
            const createToggleRow = async (parent, label, ruleKey, defaultValue) => {
                const row = panel.CreateVisualElement(parent);
                await row.Async();
                row.SetStyles({
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: '10px',
                    backgroundColor: 'rgba(0,0,0,0)',
                    width: '100%',
                    paddingLeft: '10px',
                    paddingRight: '10px'
                });

                const lbl = panel.CreateLabel(undefined, row);
                await lbl.Async();
                lbl.text = label;
                lbl.SetStyles({ backgroundColor: 'rgba(0,0,0,0)', color: 'white', fontSize: '22px', width: '500px' });

                const btn = panel.CreateButton(row);
                await btn.Async();
                btn.text = defaultValue ? "ON" : "OFF";
                btn.SetStyles({
                    backgroundColor: defaultValue ? '#4CAF50' : '#F44336',
                    color: 'white',
                    paddingTop: '10px',
                    paddingBottom: '10px',
                    paddingLeft: '30px',
                    paddingRight: '30px',
                    borderRadius: '8px',
                    fontSize: '22px',
                    borderWidth: '0px',
                    backgroundImage: 'none',
                    width: '120px'
                });

                btn.OnClick(() => {
                    const currentRules = (this.gameState && this.gameState.houseRules) || this.getDefaultState().houseRules;
                    const currentValue = currentRules[ruleKey] !== undefined ? !!currentRules[ruleKey] : defaultValue;
                    const newValue = !currentValue;
                    this.sendAction("set-house-rules", { houseRules: { [ruleKey]: newValue } });
                });

                return { row, label: lbl, btn, ruleKey, defaultValue };
            };

            const toggleStacking = await createToggleRow(settingsContainer, "Draw Stacking (+2/+4)", "stacking", true);
            const togglePlayAny = await createToggleRow(settingsContainer, "Play Any Card After Draw", "playAnyAfterDraw", true);
            const toggleAutoUno = await createToggleRow(settingsContainer, "Auto UNO Penalty", "autoUnoPenalty", true);
            const toggleForcePlay = await createToggleRow(settingsContainer, "Force Play (auto-play drawn card)", "forcePlay", false);
            const toggleDrawToPlay = await createToggleRow(settingsContainer, "Draw to Play (draw until playable)", "drawToPlay", false);
            const toggleSevenZero = await createToggleRow(settingsContainer, "7-0 (swap/rotate hands)", "sevenZero", false);
            const toggleJumpIn = await createToggleRow(settingsContainer, "Jump-In (play identical card anytime)", "jumpIn", false);

            this.ui.settingsPanel = {
                container: settingsContainer,
                toggles: [toggleStacking, togglePlayAny, toggleAutoUno, toggleForcePlay, toggleDrawToPlay, toggleSevenZero, toggleJumpIn]
            };

            // Active rules summary label (shown during gameplay for all players)
            const rulesLabel = panel.CreateLabel(undefined, rootEl);
            await rulesLabel.Async();
            rulesLabel.text = "";
            rulesLabel.SetStyles({
                display: 'none',
                backgroundColor: 'rgba(0,0,0,0)',
                color: '#aaaaaa',
                fontSize: '20px',
                marginBottom: '10px',
                textAlign: 'center'
            });
            this.ui.rulesLabel = rulesLabel;
        }

        // Asks the local player something on their hand panel. `stillValid(state, me)` says whether a
        // yes/no question still makes sense after the table has changed (see checkConfirm).
        confirm(message, callback, stillValid = null, confirmationType = 'default') {
            const localPlayer = this.gameState.players[scene.localUser.uid];
            if (!localPlayer) return;
            const slice = this.ui.slices[localPlayer.position];
            if (!slice || !slice.handReady) return;
            this.confirmState = { type: confirmationType, slice, stillValid };

            slice.confirmMsg.text = message;
            this.confirmCallback = callback;
            this.isConfirmationDialogOpen = true;
            slice.confirmOverlay.SetStyles({ 
                display: 'flex', 
                backgroundColor: 'rgba(25, 25, 25, 0.93)',
                alignItems: 'center',
                justifyContent: 'center'
            });

            // Hide all custom UI elements first
            if (slice.colorChoiceRow) slice.colorChoiceRow.SetStyles({ display: 'none' });
            if (slice.confirmButtonsRow) slice.confirmButtonsRow.SetStyles({ display: 'none' });
            if (slice.swapChoiceRow) slice.swapChoiceRow.SetStyles({ display: 'none' });

            if (confirmationType === 'choose-color') {
                if (slice.colorChoiceRow) {
                    slice.colorChoiceRow.SetStyles({ display: 'flex' });
                }
            } else if (confirmationType === 'choose-player-swap') {
                if (slice.swapChoiceRow && slice.swapPlayerBtns) {
                    this.fillSwapButtons(slice);
                    slice.swapChoiceRow.SetStyles({ display: 'flex' });
                }
            } else {
                if (slice.confirmButtonsRow) slice.confirmButtonsRow.SetStyles({ display: 'flex' });
            }
        }

        // The pre-created swap buttons, one for each other player there is now.
        fillSwapButtons(slice) {
            const opponents = Object.values(this.gameState.players).filter(p => p.id !== scene.localUser.uid);
            slice.swapPlayerBtns.forEach((btn, idx) => {
                const p = opponents[idx];
                btn.text = p ? `${p.name} (${p.hand.length})` : "";
                btn._swapTargetId = p ? p.id : null;
                btn.SetStyles({ display: p ? 'flex' : 'none' });
            });
        }

        closeConfirm() {
            const open = this.confirmState;
            this.isConfirmationDialogOpen = false;
            this.confirmCallback = null;
            this.confirmState = null;
            if (open && open.slice.handReady && open.slice.confirmOverlay) open.slice.confirmOverlay.SetStyles({ display: 'none' });
        }

        // After any change to the table: closes the open question if it no longer applies, and only then
        // (another player's move used to close it every time).
        checkConfirm() {
            const open = this.confirmState;
            if (!open) return;
            const state = this.gameState, uid = scene.localUser.uid, me = state.players[uid];
            let keep = !!me && state.gameStarted && !state.winner && this.ui.slices[me.position] === open.slice;
            if (keep) {
                const mustChoose = state.awaitingColorChoice === uid ? 'choose-color' : state.awaitingSevenSwapChoice === uid ? 'choose-player-swap' : 'default';
                keep = open.type === mustChoose && (open.type !== 'default' || !open.stillValid || !!open.stillValid(state, me));
            }
            if (!keep) this.closeConfirm();
            else if (open.type === 'choose-player-swap') this.fillSwapButtons(open.slice); // someone may have left
        }

        // Whether the local player could play this card as the table is now (in turn, or by jumping in).
        canPlayNow(cardId) {
            const state = this.gameState, me = state.players[scene.localUser.uid];
            const card = me && me.hand.find(c => c.id === cardId);
            if (!card || !state.currentCard || state.awaitingColorChoice || state.awaitingSevenSwapChoice) return false;
            const rules = state.houseRules || {};
            if (state.currentPlayerId !== me.id) {
                return !!rules.jumpIn && card.color !== "black" && card.color === state.currentCard.color && card.value === state.currentCard.value && state.pendingDraw === 0;
            }
            if (me.hasDrawnThisTurn && rules.playAnyAfterDraw === false && card.id !== me.lastDrawnCardId) return false;
            return this.isValidPlay(card, state.currentCard, state.pendingDraw, rules);
        }

        // Helper to get card text for Uno
        getCardText(card) {
            if (!card) return "";
            if (card.type === "wild") {
                return `WILD\n(Color: ${card.chosenColor ? card.chosenColor.toUpperCase() : '?'})`;
            }
            if (card.type === "wild_draw_4") {
                return `WILD\nDRAW 4\n(Color: ${card.chosenColor ? card.chosenColor.toUpperCase() : '?'})`;
            }
            // For regular cards, format as COLOR\nVALUE
            return `${card.color.toUpperCase()}\n${card.value.toUpperCase()}`;
        }

        // Helper to determine if local user is the host
        // CLAIM HOST: the space owner and admins can always claim. Anyone else can claim when the host
        // has left; or, once HOST_CLAIM_COOLDOWN_MS has passed since the last host change, when they're
        // playing and the host isn't. (A host who sits out while others play also hands over on their
        // own after HOST_AWAY_MS; see hostFor.)
        // The host button: CLAIM HOST for others; for the host, GIVE UP HOST opens the host role so
        // anyone can take it at once (no cooldown), and KEEP HOST closes it again. The host keeps
        // running the game until someone takes over, so nothing stalls.
        // The saved host, not just the client hostFor elects: a newly elected client hasn't taken over
        // the role (or its open/closed setting) until it has saved itself as host.
        isSavedHost() {
            const state = this.gameState || {};
            return !!scene.localUser && state.currentHostUid !== undefined && state.currentHostUid !== null &&
                String(state.currentHostUid) === String(scene.localUser.uid);
        }
        onHostButton(button) {
            const state = this.gameState || {};
            if (this.isSavedHost()) {
                this.setHostOpen(!state.hostOpen);
            } else if (state.hostOpen || this.mayClaimHost(button)) {
                this.takeHost();
            }
            this.updateHostButton(button);
        }
        updateHostButton(button) {
            if (!button || this.culled || Date.now() < (this._hostBtnMsgUntil || 0)) return;
            const open = !!(this.gameState && this.gameState.hostOpen);
            const text = this.isSavedHost() ? (open ? "KEEP HOST" : "GIVE UP HOST") : (open ? "TAKE HOST" : "CLAIM HOST");
            if (button.text !== text) button.text = text;
        }
        takeHost() {
            this.updateState({ currentHostUid: scene.localUser.uid, hostIsAdmin: !!scene.localUser.isSpaceAdmin, ...netField('hostSince'), hostOpen: false });
        }
        setHostOpen(open) {
            this.updateState({ hostOpen: open });
        }

        mayClaimHost(button) {
            const users = scene.users || {};
            const state = this.gameState || {};
            const host = state.currentHostUid;
            const me = scene.localUser && String(scene.localUser.uid);
            if (isStaff(me) || !host || !users[host] || state.hostOpen) return true;
            const players = state.players || {};
            let reason = null;
            if (this.hostChangeAge(state, host) < HOST_CLAIM_COOLDOWN_MS) reason = "HOST JUST CHANGED";
            else if (players[host]) reason = "HOST IS PLAYING";
            else if (!players[me]) reason = "JOIN FIRST";
            if (!reason) return true;
            if (button) {
                button.text = reason;
                this._hostBtnMsgUntil = Date.now() + 2000;
                setTimeout(() => this.updateHostButton(button), 2100);
            }
            return false;
        }

        // How long ago the host changed: by internet time when hostSince was saved as one, else on this device's
        // clock from when this device saw the change (hostFor notes it every tick), as players' clocks can
        // disagree. States saved before hostSince existed fall back to when this client saw the host.
        hostChangeAge(state, host) {
            if (!state.hostSince) return this._hostWatch && this._hostWatch.uid === host ? steadyNow() - this._hostWatch.since : Infinity;
            const seen = savedAge(state, 'hostSince', `host:${host}`);
            // Saved as internet time: every device counts the same age, so it needs no fallback.
            if (netSaved(state, 'hostSince')) return seen;
            // Else from when this device first saw it (on the steady clock), also for the tenure already there when
            // this device loaded: the writer's clock can't be compared with this one.
            return seen;
        }

        isHost() {
            if (!scene || !scene.localUser) return false;
            return hostFor(this) === scene.localUser.uid;
        }

        // BanterSpace state changed handler
        onSpaceStateChanged(e) {
            // Only process if the change is relevant to our game state key
            if (e.detail.changes.some(c => c.property === this.stateKey)) { // Changed STATE_KEY to this.stateKey
                this.sync();
            }
        }

        // Handle user leaving the space
        onSpaceUserLeft(e) {
            if (!this.isHost()) return; // Only host updates room state for player disconnects
            const userId = e.detail.uid;
            if (this.gameState && this.gameState.players[userId]) {
                const player = this.gameState.players[userId];
                if (!player.isDisconnected) {
                    this.log(`User ${userId} left the space. Grace period started.`);
                    player.isDisconnected = true;
                    setNetTime(player, 'disconnectTime');
                    this.updateState({ players: this.gameState.players });
                }
            }
        }

        sync() {
            if (!scene || !scene.spaceState) {
                this.log("Scene or spaceState not available for sync.");
                return;
            }

            const newGameStateRaw = scene.spaceState.public[this.stateKey]; // Changed STATE_KEY to this.stateKey
            let newGameState;
            try {
                newGameState = newGameStateRaw ? JSON.parse(newGameStateRaw) : null;
            } catch (error) {
                this.log("Error parsing game state from space:", error);
                if (this.gameState) return; // carry on with the last good one
                newGameState = null; // nothing to carry on with: an empty table, which the next action saves
            }
            if (newGameState) {
                for (const p of [...Object.values(newGameState.players || {}), ...(newGameState.queue || [])]) if (p) p.name = cleanName(p.name);
            }
            // The host tenure in the first state this device reads (none, if it has no host): only that
            // one predates this device, so only it may use the writer's clock (see hostChangeAge).
            if (this._initialHostSince === undefined) this._initialHostSince = (newGameState && newGameState.currentHostUid && newGameState.hostSince) ? `${newGameState.currentHostUid}|${newGameState.hostSince}` : null;
            // Remembered seats are aged from when this device first saw them (or by internet time): see seatPlayer.
            if (newGameState && newGameState.leftPlayers) for (const [uid, lp] of Object.entries(newGameState.leftPlayers)) if (lp) savedAge(lp, 'timestamp', `left:${uid}`);

            if (!newGameState) {
                // If no state exists in space, initialize a default local state
                if (!this.gameState) {
                    this.gameState = this.getDefaultState(); // Use getDefaultState
                    this.log("Game state not found in space, initializing local default state.");
                } else {
                    // If newGameState is null but this.gameState exists, it means the state was cleared in space.
                    // Reset local state to default.
                    this.gameState = this.getDefaultState(); // Use getDefaultState
                    this.log("Game state cleared in space, resetting local state.");
                }
                this.playersInitiallyLoaded = {}; // Clear if state is reset
                this.firstSyncDone = false; // Reset flag
            } else {
                // Check for sound to play
                const oldSound = this.gameState ? this.gameState.lastSound : null;
                if (newGameState.lastSound && (!oldSound || newGameState.lastSound.ts !== oldSound.ts)) {
                    // Only play sounds triggered after we joined
                    if (this.gameState) this.playSoundOnce(newGameState.lastSound);
                }

                if (JSON.stringify(this.gameState) !== JSON.stringify(newGameState)) {
                    this.gameState = newGameState;
                    this.log("Synced game state from BanterSpace:", this.gameState);

                    if (!this.firstSyncDone) { // Populate only on first successful sync
                        this.playersInitiallyLoaded = {};
                        for (const playerId in this.gameState.players) {
                            this.playersInitiallyLoaded[playerId] = this.gameState.players[playerId].isDisconnected;
                        }
                        this.firstSyncDone = true;
                    }
                }
            }
            this.updateUI();
        }

        getDefaultState() {
            return {
                players: {},
                deck: [],
                discardPile: [],
                currentPlayerId: null,
                currentCard: null,
                direction: 1,
                gameStarted: false,
                pendingDraw: 0,
                winner: null,
                awaitingColorChoice: null,
                lastPlayedWildCard: null,
                awaitingSevenSwapChoice: null, // userId of player choosing who to swap hands with (7-0 rule)
                lastAction: null,
                currentHostUid: null,
                turnStartTime: null,
                turnDuration: TURN_DURATION,
                queue: [], // people waiting to sit down at the next game: [{ id, name }]
                leftPlayers: {}, // seats of people who left, to give back if they rejoin: { userId: { position, timestamp } }
                lastSound: null,
                houseRules: {
                    stacking: true,           // Allow stacking draw_2 on draw_2, wild_draw_4 on draw cards
                    playAnyAfterDraw: true,   // Allow playing any valid card after drawing (not just the drawn card)
                    autoUnoPenalty: true,      // Automatically enforce UNO penalty (off: another player has to CATCH them)
                    forcePlay: false,         // If you draw a playable card, it is played automatically
                    drawToPlay: false,        // Keep drawing until you get a playable card, then play it
                    sevenZero: false,         // 7 = swap hands with chosen player, 0 = rotate all hands
                    jumpIn: false,            // Play an identical card (same color+value) out of turn
                }
            };
        }

        // Helper to update and save game state
        async updateState(patch) {
            if (!this.gameState) return;
            Object.assign(this.gameState, patch);
            
            // If a sound was triggered during logic, sync it
            if (this.gameState._triggerSound) {
                this.gameState.lastSound = { file: this.gameState._triggerSound, ts: Date.now() };
                delete this.gameState._triggerSound;
                this.playSoundOnce(this.gameState.lastSound);
            }

            scene.SetPublicSpaceProps({ [this.stateKey]: JSON.stringify(this.gameState) }); // Changed STATE_KEY to this.stateKey
            // Not sync(): the room's copy is still the old one until our write comes back, so that put the
            // host back a step for a moment and played the previous sound again.
            this.updateUI();
        }

        // Function to send actions and update BanterSpace state
        async sendAction(action, data = {}, senderUid = null) { // Added senderUid for host logic
            const localUser = scene.localUser;
            if (!localUser) {
                this.log("Local user not available. Cannot send action.");
                return;
            }

            // Ensure scene.spaceState is available before proceeding
            if (!scene.spaceState) {
                this.log("BanterSpace state is not available yet. Cannot send action.");
                return;
            }

            let currentSpaceStateRaw = scene.spaceState.public[this.stateKey];
            let currentSpaceState;
            try {
                currentSpaceState = currentSpaceStateRaw ? JSON.parse(currentSpaceStateRaw) : this.getDefaultState(); // Use getDefaultState
            } catch (error) {
                this.log("Error parsing current space state:", error);
                currentSpaceState = this.getDefaultState(); // Use getDefaultState
            }

            // One id for the action and all its retries: a retry finding it in the state (the write did land,
            // it just showed up late) applies nothing again (e.g. a second draw).
            if (data && data._actionId && (currentSpaceState.recentActionIds || []).includes(data._actionId)) return;
            // - AI removes the AI that was last when it was pressed; a retry never picks another one.
            if (action === "remove-ai" && !(data && data.target)) {
                const ais = Object.keys(currentSpaceState.players || {}).filter(isAIId);
                data = { ...data, target: ais[ais.length - 1] || null };
            }

            // Create a deep copy to modify
            let newState = JSON.parse(JSON.stringify(currentSpaceState));

            // Apply game logic based on action
            const updated = this.applyGameLogic(newState, action, senderUid || localUser.uid, cleanName(localUser.name), data);

            if (updated) {
                // If the logic triggered a sound, sync it
                if (updated._triggerSound) {
                    updated.lastSound = { file: updated._triggerSound, ts: Date.now() };
                    delete updated._triggerSound;
                }
                // Only update if logic applied changes
                // The last few actions' ids stay in the state (later writes keep them), so we can
                // tell whether ours is in there even after someone else has acted.
                const actionId = (data && data._actionId) || Math.random().toString(36).slice(2, 9);
                updated.recentActionIds = [...(updated.recentActionIds || []).slice(-9), actionId];
                await scene.SetPublicSpaceProps({ [this.stateKey]: JSON.stringify(updated) });
                this.sync(); // Sync immediately after updating the space state
                // Everyone writes the whole state, so two writes at the same moment can lose one of
                // them (say a player calls UNO while another plays). Check ours landed; if another
                // write replaced it, apply the action again to the newer state.
                const attempt = (data && data._attempt) || 0;
                if (attempt < 4) {
                    await new Promise(r => setTimeout(r, 400));
                    const now = scene.spaceState.public[this.stateKey] || '';
                    if (!now.includes(`"${actionId}"`)) {
                        this.log(`Action ${action} was overwritten, sending again (attempt ${attempt + 1})`);
                        await new Promise(r => setTimeout(r, 100 + Math.random() * 300));
                        return this.sendAction(action, { ...data, _attempt: attempt + 1, _actionId: actionId }, senderUid);
                    }
                }
            }
        }

        // Placeholder for Uno game logic
        applyGameLogic(state, action, userId, userName, data) {
            // Initialize state if it's empty or if currentHostUid is missing
            if (!state || typeof state !== "object" || Object.keys(state).length === 0) {
                state = this.getDefaultState();
            } else {
                if (!state.players) state.players = {};
                if (!state.deck) state.deck = [];
                if (!state.discardPile) state.discardPile = [];
                if (state.currentHostUid === undefined) state.currentHostUid = null;
                
                const defaultState = this.getDefaultState();
                for (const key in defaultState) {
                    if (state[key] === undefined) {
                        state[key] = defaultState[key];
                    }
                }
                if (state.houseRules) {
                    for (const ruleKey in defaultState.houseRules) {
                        if (state.houseRules[ruleKey] === undefined) {
                            state.houseRules[ruleKey] = defaultState.houseRules[ruleKey];
                        }
                    }
                }
            }

            const player = state.players[userId];
            const before = JSON.stringify(state);

            switch (action) {
                case "set-ai-level":
                    if (state.currentHostUid === userId && ['easy', 'hard'].includes(data.level)) state.aiLevel = data.level;
                    break;
                case "add-ai":
                    // The id is chosen once per press, so a retry of a write that did land adds no second AI.
                    if (state.currentHostUid === userId && (!state.gameStarted || state.winner) &&
                        !(data && data.id && state.players[data.id])) {
                        const taken = new Set(Object.values(state.players).map(p => p.name));
                        let n = 1;
                        while (taken.has(`AI ${n}`)) n++;
                        const newId = (data && typeof data.id === 'string' && isAIId(data.id)) ? data.id : AI_PREFIX + Math.random().toString(36).slice(2, 8);
                        if (this.seatPlayer(state, newId, `AI ${n}`)) this.triggerSound(state, "join");
                    }
                    break;
                case "remove-ai": {
                    const ais = Object.keys(state.players).filter(isAIId);
                    // (the AI named when it was pressed: nothing if it has gone, e.g. someone took its seat)
                    const aiId = data && 'target' in data ? (ais.includes(data.target) ? data.target : null) : ais[ais.length - 1];
                    if (state.currentHostUid === userId && aiId) {
                        state = this.applyGameLogic(state, "leave-game", aiId, state.players[aiId].name, {}) || state;
                        if (state.leftPlayers) delete state.leftPlayers[aiId];
                    }
                    break;
                }
                case "join-game": {
                    if (!state.queue) state.queue = [];
                    const queued = state.queue.some(q => q.id === userId);
                    const aiSeat = Object.keys(state.players).find(isAIId);
                    if (!player && !queued && aiSeat && Object.keys(state.players).length + state.queue.length >= MAX_PLAYERS) {
                        // Table full: take over an AI's seat (its hand, its turn, anything it was choosing).
                        const ai = state.players[aiSeat];
                        delete state.players[aiSeat];
                        // Whoever has been waiting in the queue longest gets the seat, and this player queues.
                        let taker = { id: userId, name: userName };
                        const waiting = state.queue.find(q => scene.users[q.id]);
                        if (waiting) {
                            state.queue = [...state.queue.filter(q => q !== waiting), taker];
                            taker = waiting;
                        }
                        // (the AI's points stay the AI's: the player starts from 0, as anyone who joins does)
                        state.players[taker.id] = { ...ai, id: taker.id, name: taker.name, score: 0 };
                        for (const k of ['currentPlayerId', 'awaitingColorChoice', 'awaitingSevenSwapChoice']) {
                            if (state[k] === aiSeat) state[k] = taker.id;
                        }
                        if (state.winner === aiSeat) state.winner = taker.id;
                        // A 7-0 swap dialog opened before this may still name the AI: it means this seat now.
                        state.seatTakeovers = { ...(state.seatTakeovers || {}), [aiSeat]: taker.id };
                        this.triggerSound(state, "join");
                        break;
                    }
                    if (!player && !queued) {
                        if (state.gameStarted) {
                            // A game is being played: wait in the queue and sit down when it ends.
                            if (Object.keys(state.players).length + state.queue.length < MAX_PLAYERS) {
                                state.queue.push({ id: userId, name: userName });
                                this.triggerSound(state, "join");
                            }
                        } else if (this.seatPlayer(state, userId, userName)) {
                            this.triggerSound(state, "join");
                        }
                    }
                    break;
                }
                case "leave-game":
                    if (state.queue) state.queue = state.queue.filter(q => q.id !== userId);
                    if (player) {
                        this.log(`Player ${userId} is leaving the game.`);
                        const facingDraw = state.awaitingColorChoice !== userId; // (a +4 of their own, still to get its colour, stays for the next player)

                        // If the leaving player was awaiting a wild color choice, resolve it with a random color
                        if (state.awaitingColorChoice === userId && state.lastPlayedWildCard) {
                            const colors = ["red", "green", "blue", "yellow"];
                            state.lastPlayedWildCard.chosenColor = colors[Math.floor(Math.random() * colors.length)];
                            state.currentCard = state.lastPlayedWildCard;
                            this.applyCardEffect(state, state.currentCard);
                            this.log(`Leaving player ${userId}'s wild card auto-resolved to ${state.lastPlayedWildCard.chosenColor}. Effect applied.`);
                            state.awaitingColorChoice = null;
                            state.lastPlayedWildCard = null;
                        }

                        // If the leaving player was awaiting a 7-0 swap choice, cancel it
                        if (state.awaitingSevenSwapChoice === userId) {
                            state.awaitingSevenSwapChoice = null;
                        }

                        // If the leaving player was the current player, advance turn before deleting
                        // (a +2/+4 they were facing goes with them, as on a timeout: the next player doesn't draw it)
                        if (state.currentPlayerId === userId) {
                            if (facingDraw) state.pendingDraw = 0;
                            this.nextTurn(state, userId);
                        }
                        this.rememberSeat(state, player);
                        delete state.players[userId];
                        // Preserving seat positions by not reassigning them on leave

                        if (data.playSound !== false) { // Conditionally play sound
                            this.triggerSound(state, "leave"); // Changed to triggerSound
                        }
                        if (Object.keys(state.players).length < 2 && state.gameStarted) {
                            state.gameStarted = false; // End game if not enough players
                            state.winner = null;
                            state.currentPlayerId = null;
                            state.pendingDraw = 0;
                            state.awaitingColorChoice = null;
                            state.lastPlayedWildCard = null;
                            state.awaitingSevenSwapChoice = null;
                            state.turnStartTime = null; // No active turn, no timer
                            this.seatQueue(state); // game over: the queue sits down
                        }
                    }
                    break;
                case "start-game": {
                    // Only host can start the game (verify host directly from state, not local cache)
                    // Issue D fix: use state.currentHostUid only; if no host yet, the first joined player is host
                    const isHostSender = state.currentHostUid === userId;
                    if (isHostSender && (!state.gameStarted || state.winner) && Object.keys(state.players).length >= 2) {
                        state = this.initializeNewGame(state);
                        state.seatTakeovers = {};
                        this.triggerSound(state, "start");
                    }
                    break;
                }
                case "play-card": {
                    // Issue E note: awaitingSevenSwapChoice is checked on line below — this prevents
                    // jump-in during a pending 7-swap, so a second 7 can't overwrite the first swap choice.
                    if (!player || !state.gameStarted || state.winner || state.awaitingColorChoice || state.awaitingSevenSwapChoice) break;

                    const cardToPlay = player.hand.find(c => c.id === data.cardId);
                    if (!cardToPlay) break;

                    // --- Jump-In Logic ---
                    if (state.currentPlayerId !== userId) {
                        // Out-of-turn play is only allowed if jumpIn is enabled
                        if (state.houseRules && state.houseRules.jumpIn &&
                            state.currentCard &&
                            cardToPlay.color !== "black" && // Wild cards cannot be used to jump in
                            cardToPlay.color === state.currentCard.color &&
                            cardToPlay.value === state.currentCard.value &&
                            state.pendingDraw === 0) { // Cannot jump in during a pending draw stack
                            // Valid jump-in! Clear interrupted player's turn draw flags
                            if (state.players[state.currentPlayerId]) {
                                state.players[state.currentPlayerId].hasDrawnThisTurn = false;
                                state.players[state.currentPlayerId].lastDrawnCardId = null;
                            }
                            // Set this player as current and play the card
                            state.currentPlayerId = userId;
                            this.executeCardPlay(state, player, userId, cardToPlay);
                        } else {
                            this.log("Jump-in not allowed or conditions not met for", userName);
                        }
                        break;
                    }

                    // --- Normal turn play ---
                    // Enforce play-after-draw restriction
                    if (player.hasDrawnThisTurn && state.houseRules && !state.houseRules.playAnyAfterDraw) {
                        if (cardToPlay.id !== player.lastDrawnCardId) {
                            this.log("Cannot play a card other than the drawn card (playAnyAfterDraw is off)");
                            break;
                        }
                    }

                    if (this.isValidPlay(cardToPlay, state.currentCard, state.pendingDraw, state.houseRules)) {
                        this.executeCardPlay(state, player, userId, cardToPlay);
                    } else {
                        this.log("Invalid card play attempted by", userName);
                    }
                    break;
                }
                case "draw-card": {
                    if (player && state.gameStarted && state.currentPlayerId === userId && !player.hasDrawnThisTurn && !state.winner && !state.awaitingColorChoice && !state.awaitingSevenSwapChoice) {
                        if (state.pendingDraw > 0) {
                            this.drawCardsForPlayer(state, userId, state.pendingDraw);
                            state.pendingDraw = 0;
                            setNetTime(state, 'turnStartTime');
                            this.nextTurn(state, userId);
                            this.triggerSound(state, "draw_card");
                        } else if (state.houseRules && state.houseRules.drawToPlay) {
                            // Draw-to-Play: keep drawing until a playable card is found
                            let drawnPlayable = null;
                            let drawCount = 0;
                            const maxDraws = 25; // Capped to 25 per turn to prevent total deck draining
                            while (drawCount < maxDraws) {
                                const handSizeBefore = player.hand.length;
                                this.drawCardsForPlayer(state, userId, 1);
                                if (player.hand.length <= handSizeBefore) break; // No cards left to draw
                                drawCount++;
                                const drawnCard = player.hand[player.hand.length - 1];
                                if (this.isValidPlay(drawnCard, state.currentCard, 0, state.houseRules)) {
                                    drawnPlayable = drawnCard;
                                    break;
                                }
                            }
                            setNetTime(state, 'turnStartTime');
                            if (drawnPlayable) {
                                this.executeCardPlay(state, player, userId, drawnPlayable);
                            } else {
                                // Drew all cards but none were playable — pass turn
                                player.hasDrawnThisTurn = false;
                                this.nextTurn(state, userId);
                                this.triggerSound(state, "draw_card");
                            }
                        } else if (state.houseRules && state.houseRules.forcePlay) {
                            // Force Play: draw 1 card, auto-play if playable
                            const handSizeBefore = player.hand.length;
                            this.drawCardsForPlayer(state, userId, 1);
                            setNetTime(state, 'turnStartTime');
                            if (player.hand.length > handSizeBefore) {
                                const drawnCard = player.hand[player.hand.length - 1];
                                if (this.isValidPlay(drawnCard, state.currentCard, 0, state.houseRules)) {
                                    this.executeCardPlay(state, player, userId, drawnCard);
                                } else {
                                    // Drawn card is not playable — normal draw behavior
                                    player.lastDrawnCardId = drawnCard.id;
                                    player.hasDrawnThisTurn = true;
                                    this.triggerSound(state, "draw_card");
                                }
                            } else {
                                // Nothing left to draw: let them pass (the AI passes next), as a normal draw does.
                                player.hasDrawnThisTurn = true;
                            }
                        } else {
                            // Default: draw 1 card, allow play or pass
                            const handSizeBefore = player.hand.length;
                            this.drawCardsForPlayer(state, userId, 1);
                            if (player.hand.length > handSizeBefore) {
                                player.lastDrawnCardId = player.hand[player.hand.length - 1].id;
                            }
                            setNetTime(state, 'turnStartTime');
                            player.hasDrawnThisTurn = true;
                            this.triggerSound(state, "draw_card");
                        }
                    }
                    break;
                }
                case "pass-turn":
                    // Issue C fix: also guard against awaitingSevenSwapChoice
                    if (player && state.currentPlayerId === userId && !state.winner && !state.awaitingColorChoice && !state.awaitingSevenSwapChoice && player.hasDrawnThisTurn) {
                        player.hasDrawnThisTurn = false;
                        setNetTime(state, 'turnStartTime');
                        this.nextTurn(state, userId);
                        this.triggerSound(state, "pass");
                    } else {
                        this.log("Invalid pass-turn action by", userName);
                    }
                    break;
                case "call-uno":
                    // UNO can be called at 2 cards (before playing second-to-last) or 1 card (after playing).
                    if (player && !player.hasCalledUno && (player.hand.length === 1 || player.hand.length === 2)) {
                        player.hasCalledUno = true;
                        player.unoOpen = false;
                        this.triggerSound(state, "uno");
                    }
                    break;
                case "catch-uno": {
                    // With Auto UNO Penalty off: another player saw that they didn't call UNO.
                    const target = data && state.players[data.targetPlayerId];
                    if (player && state.gameStarted && !state.winner && target && target.id !== userId && this.canCatch(state, target)) {
                        target.unoOpen = false;
                        this.drawCardsForPlayer(state, target.id, 2);
                        this.triggerSound(state, "draw_card");
                    }
                    break;
                }
                case "choose-wild-color": {
                    const validColors = ["red", "green", "blue", "yellow"];
                    if (state.awaitingColorChoice === userId && state.lastPlayedWildCard && data.chosenColor && validColors.includes(data.chosenColor)) {
                        state.lastPlayedWildCard.chosenColor = data.chosenColor;
                        state.currentCard = state.lastPlayedWildCard;
                        this.applyCardEffect(state, state.currentCard);
                        setNetTime(state, 'turnStartTime');

                        if (player.hand.length === 0 && (!state.houseRules || state.houseRules.autoUnoPenalty !== false)) {
                            if (!player.hasCalledUno) {
                                this.log(`${player.name} did not call UNO on winning play! Drawing 2 cards.`);
                                this.drawCardsForPlayer(state, userId, 2);
                            }
                            player.hasCalledUno = false;
                        }

                        if (player.hand.length === 0) {
                            this.declareWinner(state, userId);
                        } else {
                            this.nextTurn(state, userId);
                            this.triggerSound(state, "play_card");
                        }

                        state.awaitingColorChoice = null;
                        state.lastPlayedWildCard = null;
                    } else {
                        this.log("Invalid choose-wild-color action by", userName);
                    }
                    break;
                }
                case "choose-seven-swap": {
                    // 7-0 rule: player who played a 7 chooses who to swap hands with
                    if (data && data.targetPlayerId && !state.players[data.targetPlayerId] && state.seatTakeovers && state.seatTakeovers[data.targetPlayerId]) {
                        data = { ...data, targetPlayerId: state.seatTakeovers[data.targetPlayerId] };
                    }
                    if (state.awaitingSevenSwapChoice === userId && data.targetPlayerId && state.players[data.targetPlayerId]) {
                        // Prevent self-swap exploit
                        if (data.targetPlayerId === userId) {
                            this.log("Cannot swap hands with yourself.");
                            break;
                        }

                        const swapTarget = state.players[data.targetPlayerId];
                        const tempHand = [...player.hand];
                        player.hand = [...swapTarget.hand];
                        swapTarget.hand = tempHand;

                        state.awaitingSevenSwapChoice = null;
                        setNetTime(state, 'turnStartTime');

                        // Issue B fix: Only check UNO penalty for the initiator (the one who played the 7).
                        // The swap target did NOT play a card — they were passively swapped into 0 cards,
                        // so penalizing them for not calling UNO is incorrect.
                        if (player.hand.length === 0 && (!state.houseRules || state.houseRules.autoUnoPenalty !== false)) {
                            if (!player.hasCalledUno) {
                                this.log(`${player.name} did not call UNO on winning play! Drawing 2 cards.`);
                                this.drawCardsForPlayer(state, userId, 2);
                            }
                        }
                        // Reset UNO flags for both after the check
                        player.hasCalledUno = false;
                        swapTarget.hasCalledUno = false;
                        swapTarget.unoOpen = false;

                        // Check for win after swap — either player may now have 0 cards
                        if (player.hand.length === 0) {
                            this.declareWinner(state, userId);
                        } else if (swapTarget.hand.length === 0) {
                            this.declareWinner(state, data.targetPlayerId);
                        } else {
                            // Pass true for skipUnoCheck so the player who swapped into a 1-card hand
                            // is given the opportunity to call UNO rather than being auto-penalized immediately.
                            this.nextTurn(state, userId, true);
                            this.triggerSound(state, "play_card");
                        }
                    } else {
                        this.log("Invalid choose-seven-swap action by", userName);
                    }
                    break;
                }
                case "set-house-rules":
                    // Only host can change house rules, and only before game starts
                    if (state.currentHostUid === userId && !state.gameStarted && data.houseRules) {
                        const allowedKeys = ["stacking", "playAnyAfterDraw", "autoUnoPenalty", "forcePlay", "drawToPlay", "sevenZero", "jumpIn"];
                        if (!state.houseRules) {
                            state.houseRules = { stacking: true, playAnyAfterDraw: true, autoUnoPenalty: true, forcePlay: false, drawToPlay: false, sevenZero: false, jumpIn: false };
                        }
                        for (const key of allowedKeys) {
                            if (typeof data.houseRules[key] === "boolean") {
                                state.houseRules[key] = data.houseRules[key];
                            }
                        }
                    }
                    break;
                case "timeout-player":
                    const timedOutPlayerId = data.timedOutPlayerId;
                    if (state.players[timedOutPlayerId]) {
                        this.log(`Player ${timedOutPlayerId} timed out and is being removed.`);
                        const facingDraw = state.awaitingColorChoice !== timedOutPlayerId; // (as in leave-game: their own +4 stays for the next player)

                        // If the timed out player was awaiting a wild color choice, resolve it with a random color
                        if (state.awaitingColorChoice === timedOutPlayerId && state.lastPlayedWildCard) {
                            const colors = ["red", "green", "blue", "yellow"];
                            state.lastPlayedWildCard.chosenColor = colors[Math.floor(Math.random() * colors.length)];
                            state.currentCard = state.lastPlayedWildCard;
                            this.applyCardEffect(state, state.currentCard);
                            this.log(`Timed out player ${timedOutPlayerId}'s wild card auto-resolved to ${state.lastPlayedWildCard.chosenColor}. Effect applied.`);
                            state.awaitingColorChoice = null;
                            state.lastPlayedWildCard = null;
                        }

                        // If the timed out player was awaiting a 7-0 swap choice, cancel it
                        if (state.awaitingSevenSwapChoice === timedOutPlayerId) {
                            state.awaitingSevenSwapChoice = null;
                        }

                        // If the timed out player was the current player, advance turn before deleting
                        if (state.currentPlayerId === timedOutPlayerId) {
                            if (facingDraw) state.pendingDraw = 0;
                            this.nextTurn(state, timedOutPlayerId);
                        }
                        this.rememberSeat(state, state.players[timedOutPlayerId]);
                        delete state.players[timedOutPlayerId];
                        // Preserving seat positions by not reassigning them on timeout

                        // Reassign a timed-out host unless staff are exempt
                        if (state.currentHostUid === timedOutPlayerId && !isStaff(timedOutPlayerId, state)) {
                            state.currentHostUid = null; // driveHostLogic will reassign
                        }

                        // If not enough players to continue game
                        if (Object.keys(state.players).length < 2 && state.gameStarted) {
                            state.gameStarted = false;
                            state.winner = null;
                            state.currentPlayerId = null;
                            state.pendingDraw = 0;
                            state.awaitingColorChoice = null;
                            state.lastPlayedWildCard = null;
                            state.awaitingSevenSwapChoice = null;
                            state.turnStartTime = null; // No active turn, no timer
                            this.seatQueue(state); // game over: the queue sits down
                        }
                        if (data.playSound !== false) { // Only play sound if explicitly not false
                            this.triggerSound(state, "leave"); // Changed to triggerSound
                        }
                    }
                    break;
            }

            // Refused, or nothing to do: nothing is saved. (Writing the whole table again anyway could undo
            // another player's move made at the same moment.)
            if (JSON.stringify(state) === before) return null;

            state.lastAction = { action, userId, data, timestamp: netNow() };
            return state;
        }

        // Whether this player went down to one card without calling UNO, and nobody has caught them yet.
        canCatch(state, player) {
            return !!state.houseRules && state.houseRules.autoUnoPenalty === false && !!player.unoOpen && !player.hasCalledUno && (player.hand || []).length === 1;
        }

        // Notes where a leaving player sat, so they get the same seat back if they rejoin.
        rememberSeat(state, player) {
            if (!player) return;
            if (!state.leftPlayers) state.leftPlayers = {};
            // (timestamp saved with its internet-time copy, so it is only read as internet time if it was one)
            state.leftPlayers[player.id] = { position: player.position, ...netField('timestamp') };
        }

        // Gives a seat to a player: the one they had before if they left within 10 minutes and it's
        // still free, otherwise the lowest free one. Returns false if the table is full.
        seatPlayer(state, userId, userName) {
            if (state.players[userId] || Object.keys(state.players).length >= MAX_PLAYERS) return false;
            const usedPositions = Object.values(state.players).map(p => p.position);
            let availablePos = -1;

            if (state.leftPlayers) {
                // Forget seats older than 10 minutes (by internet time when saved with it, else from when this
                // device first saw them)
                for (const uid of Object.keys(state.leftPlayers)) {
                    const lp = state.leftPlayers[uid];
                    if (!lp || savedAge(lp, 'timestamp', `left:${uid}`) > 600000) delete state.leftPlayers[uid];
                }
                const remembered = state.leftPlayers[userId];
                if (remembered && !usedPositions.includes(remembered.position)) availablePos = remembered.position;
                delete state.leftPlayers[userId];
            }

            if (availablePos === -1) {
                availablePos = 0;
                while (usedPositions.includes(availablePos)) availablePos++;
            }
            state.players[userId] = {
                id: userId,
                name: userName,
                hand: [],
                score: 0,
                position: availablePos,
                hasCalledUno: false,
                hasDrawnThisTurn: false
            };
            return true;
        }

        // When a game ends, everyone in the queue who is still in the space sits down.
        seatQueue(state) {
            const queue = state.queue || [];
            state.queue = [];
            // People who are getting their old seat back sit down first, so a newcomer doesn't take it
            const left = state.leftPlayers || {};
            const ordered = [...queue.filter(q => left[q.id]), ...queue.filter(q => !left[q.id])];
            for (const q of ordered) {
                if (!scene.users[q.id]) continue; // left while waiting
                if (!this.seatPlayer(state, q.id, q.name)) state.queue.push(q); // table full: keep waiting
            }
        }

        // Uno Game Logic Helpers
        initializeNewGame(state) {
            // Anyone still waiting in the queue plays in this game
            this.seatQueue(state);

            // Preserve house rules across games — they persist from pre-game configuration
            const existingRules = state.houseRules;

            state.deck = this.createUnoDeck();
            this.shuffleDeck(state.deck);
            state.discardPile = [];
            state.gameStarted = true;
            state.winner = null;
            state.pendingDraw = 0;
            state.direction = 1;
            state.awaitingColorChoice = null;
            state.lastPlayedWildCard = null;
            state.awaitingSevenSwapChoice = null;
            state.turnStartTime = null; // Reset turnStartTime
            state.turnDuration = TURN_DURATION; // Set turnDuration
            state.houseRules = existingRules || { stacking: true, playAnyAfterDraw: true, autoUnoPenalty: true, forcePlay: false, drawToPlay: false, sevenZero: false, jumpIn: false };

            const playerIds = Object.keys(state.players);
            playerIds.forEach(id => {
                state.players[id].hand = [];
                state.players[id].hasCalledUno = false;
                state.players[id].unoOpen = false;
                state.players[id].hasDrawnThisTurn = false; // Initialize for new game
                state.players[id].lastDrawnCardId = null; // Reset drawn card tracking
                this.drawCardsForPlayer(state, id, 7); // Deal 7 cards
            });

            // Start with a non-action card on the discard pile
            // Safeguard: limit attempts to prevent theoretical infinite loop
            let firstCard;
            let attempts = 0;
            do {
                firstCard = state.deck.shift();
                if (firstCard.type === "action" || firstCard.type === "wild" || firstCard.type === "wild_draw_4") {
                    state.deck.push(firstCard); // Put action cards back and reshuffle
                    this.shuffleDeck(state.deck);
                }
                attempts++;
            } while ((firstCard.type === "action" || firstCard.type === "wild" || firstCard.type === "wild_draw_4") && attempts < 108);

            state.currentCard = firstCard;
            state.discardPile.push(firstCard);

            state.currentPlayerId = playerIds[0]; // First player starts
            setNetTime(state, 'turnStartTime'); // Start timer for the first player
            return state;
        }

        createUnoDeck() {
            const colors = ["red", "green", "blue", "yellow"];
            const values = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "skip", "reverse", "draw_2"];
            let deck = [];
            let cardIdCounter = 0;

            colors.forEach(color => {
                deck.push({ id: cardIdCounter++, color, value: "0", type: "number" }); // One '0' of each color
                for (let i = 0; i < 2; i++) { // Two of each 1-9, skip, reverse, draw_2
                    values.slice(1).forEach(value => {
                        deck.push({ id: cardIdCounter++, color, value, type: value.includes("draw") || value.includes("skip") || value.includes("reverse") ? "action" : "number" });
                    });
                }
            });

            for (let i = 0; i < 4; i++) { // Four Wild cards
                deck.push({ id: cardIdCounter++, color: "black", value: "wild", type: "wild" });
                deck.push({ id: cardIdCounter++, color: "black", value: "wild_draw_4", type: "wild_draw_4" });
            }
            return deck;
        }

        shuffleDeck(deck) {
            for (let i = deck.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [deck[i], deck[j]] = [deck[j], deck[i]];
            }
        }

        drawCardsForPlayer(state, playerId, count) {
            const player = state.players[playerId];
            if (!player) return;

            for (let i = 0; i < count; i++) {
                if (state.deck.length === 0) {
                    // Reshuffle discard pile into deck, keeping top card
                    const currentTopCard = state.discardPile.pop();
                    state.deck = state.discardPile;
                    // Clear chosen colors of wild cards being reshuffled
                    state.deck.forEach(card => {
                        if (card.type === "wild" || card.type === "wild_draw_4") {
                            delete card.chosenColor;
                        }
                    });
                    this.shuffleDeck(state.deck);
                    state.discardPile = [currentTopCard];
                    if (state.deck.length === 0) {
                        this.log("No more cards to draw! Both deck and discard pile are empty.");
                        break; // No cards left to draw
                    }
                }
                player.hand.push(state.deck.shift());
            }
        }

        declareWinner(state, winnerId) {
            state.winner = winnerId;
            state.gameStarted = false;
            const winnerPlayer = state.players[winnerId];
            if (winnerPlayer) {
                let roundScore = 0;
                for (const id in state.players) {
                    if (id === winnerId) continue;
                    const hand = state.players[id].hand || [];
                    hand.forEach(card => {
                        if (card.type === "number") roundScore += parseInt(card.value, 10) || 0;
                        else if (card.type === "action") roundScore += 20;
                        else if (card.type === "wild" || card.type === "wild_draw_4") roundScore += 50;
                    });
                }
                winnerPlayer.score = (winnerPlayer.score || 0) + roundScore;
                this.log(`Player ${winnerPlayer.name} wins the round! Awarded ${roundScore} points (Total: ${winnerPlayer.score}).`);
            }
            this.triggerSound(state, "win");
            this.seatQueue(state); // game over: the queue sits down
        }

        // Shared card-play finalization used by play-card, draw-card (force play / draw-to-play)
        executeCardPlay(state, playingPlayer, playingUserId, cardToPlay) {
            playingPlayer.hand = playingPlayer.hand.filter(c => c.id !== cardToPlay.id);
            state.discardPile.push(cardToPlay);
            playingPlayer.hasDrawnThisTurn = false;
            playingPlayer.lastDrawnCardId = null;
            setNetTime(state, 'turnStartTime');

            if (cardToPlay.type === "wild" || cardToPlay.type === "wild_draw_4") {
                state.awaitingColorChoice = playingUserId;
                state.lastPlayedWildCard = cardToPlay;
                this.triggerSound(state, "play_card");
            } else {
                state.currentCard = cardToPlay;
                this.applyCardEffect(state, cardToPlay);

                // 7-0 rule: playing a 7 triggers hand swap choice
                if (state.houseRules && state.houseRules.sevenZero && cardToPlay.value === "7") {
                    const otherPlayers = Object.keys(state.players).filter(id => id !== playingUserId);
                    if (otherPlayers.length > 0) {
                        // Check UNO penalty before suspending for swap choice
                        if (playingPlayer.hand.length === 0 && (!state.houseRules || state.houseRules.autoUnoPenalty !== false)) {
                            if (!playingPlayer.hasCalledUno) {
                                this.log(`${playingPlayer.name} did not call UNO on winning play! Drawing 2 cards.`);
                                this.drawCardsForPlayer(state, playingUserId, 2);
                            }
                            playingPlayer.hasCalledUno = false;
                        }
                        // A 7 that was the last card wins: there is no hand left to swap (the other player would
                        // get the empty hand, and the win).
                        if (playingPlayer.hand.length === 0) {
                            this.declareWinner(state, playingUserId);
                            return;
                        }
                        state.awaitingSevenSwapChoice = playingUserId;
                        this.triggerSound(state, "play_card");
                        return; // Suspend turn — awaiting swap choice
                    }
                }

                // 7-0 rule: playing a 0 triggers hand rotation
                // (not on the last card: that wins, and its empty hand would go on to the next player)
                if (state.houseRules && state.houseRules.sevenZero && cardToPlay.value === "0" && playingPlayer.hand.length > 0) {
                    this.rotateHands(state);
                }

                if (playingPlayer.hand.length === 0 && (!state.houseRules || state.houseRules.autoUnoPenalty !== false)) {
                    if (!playingPlayer.hasCalledUno) {
                        this.log(`${playingPlayer.name} did not call UNO on winning play! Drawing 2 cards.`);
                        this.drawCardsForPlayer(state, playingUserId, 2);
                    }
                    playingPlayer.hasCalledUno = false;
                }

                if (playingPlayer.hand.length === 0) {
                    this.declareWinner(state, playingUserId);
                } else {
                    // Skip immediate UNO check on 0-rotation since players just acquired new hands
                    const isZeroCard = cardToPlay.value === "0" && !!(state.houseRules && state.houseRules.sevenZero);
                    this.nextTurn(state, playingUserId, isZeroCard);
                    this.triggerSound(state, "play_card");
                }
            }
        }

        isValidPlay(cardToPlay, currentCard, pendingDraw, houseRules) {
            if (!cardToPlay || !currentCard) return false;

            // If there's a pending draw, check stacking rules
            if (pendingDraw > 0) {
                // If stacking is disabled, no cards can be played — player must draw
                if (houseRules && houseRules.stacking === false) {
                    return false;
                }
                // Stacking rules (official house rule):
                // - A Draw 2 can only be stacked on another Draw 2 (color doesn't matter)
                if (currentCard.value === "draw_2") {
                    return cardToPlay.value === "draw_2";
                }
                // - A Wild Draw 4 can only stack on another Wild Draw 4
                if (currentCard.value === "wild_draw_4") {
                    return cardToPlay.value === "wild_draw_4";
                }
                return false;
            }

            // Wild cards can always be played
            if (cardToPlay.type === "wild" || cardToPlay.type === "wild_draw_4") {
                return true;
            }

            // If the current card is a wild card with a chosen color, match that color
            if ((currentCard.type === "wild" || currentCard.type === "wild_draw_4") && currentCard.chosenColor) {
                return cardToPlay.color === currentCard.chosenColor;
            }

            // Match color or value
            return cardToPlay.color === currentCard.color || cardToPlay.value === currentCard.value;
        }

        applyCardEffect(state, playedCard) {
            switch (playedCard.value) {
                case "skip":
                    this.skipNextPlayer(state);
                    break;
                case "reverse":
                    state.direction *= -1;
                    // If only 2 players, reverse acts as skip
                    if (Object.keys(state.players).length === 2) {
                        this.skipNextPlayer(state);
                    }
                    break;
                case "draw_2":
                    state.pendingDraw += 2;
                    // Removed this.skipNextPlayer(state); - nextTurn will handle the skip after draw
                    break;
                case "wild_draw_4":
                    state.pendingDraw += 4;
                    // Removed this.skipNextPlayer(state); - nextTurn will handle the skip after draw
                    // Color is chosen by player, already set in playedCard.chosenColor
                    break;
                case "wild":
                    // Color is chosen by player, already set in playedCard.chosenColor
                    break;
            }
        }

        skipNextPlayer(state) {
            const playerIds = Object.values(state.players)
                .sort((a, b) => a.position - b.position)
                .map(p => p.id);
            if (playerIds.length === 0) return;

            const currentIndex = playerIds.indexOf(state.currentPlayerId);
            let nextIndex = currentIndex + state.direction;

            if (nextIndex >= playerIds.length) {
                nextIndex = 0;
            } else if (nextIndex < 0) {
                nextIndex = playerIds.length - 1;
            }
            state.currentPlayerId = playerIds[nextIndex]; // Set to the skipped player
            // Reset hasDrawnThisTurn for the skipped player
            if (state.players[state.currentPlayerId]) {
                state.players[state.currentPlayerId].hasDrawnThisTurn = false;
            }
        }

        nextTurn(state, actualPreviousPlayerId, skipUnoCheck = false) {
            const playerIds = Object.values(state.players)
                .sort((a, b) => a.position - b.position)
                .map(p => p.id);
            if (playerIds.length === 0) {
                state.currentPlayerId = null;
                state.turnStartTime = null; // No current player, no timer
                return;
            }

            // Use the explicitly passed previous player ID if provided (handles skip/reverse correctly),
            // otherwise fall back to state.currentPlayerId for backward compatibility.
            const previousPlayerId = actualPreviousPlayerId || state.currentPlayerId;
            const previousPlayer = state.players[previousPlayerId];

            let currentIndex = playerIds.indexOf(state.currentPlayerId);

            // If current player is not found or null, start with the first player
            if (currentIndex === -1) {
                state.currentPlayerId = playerIds[0];
                if (state.players[state.currentPlayerId]) {
                    state.players[state.currentPlayerId].hasDrawnThisTurn = false;
                }
                setNetTime(state, 'turnStartTime'); // Start timer for the new current player
                return; // Turn set to first player, no further advancement needed for this call
            }

            let nextIndex = currentIndex + state.direction;
            if (nextIndex >= playerIds.length) {
                nextIndex = 0;
            } else if (nextIndex < 0) {
                nextIndex = playerIds.length - 1;
            }
            state.currentPlayerId = playerIds[nextIndex];

            // Apply Uno penalty to previous player if applicable (respects autoUnoPenalty house rule)
            // Skip check if previous player just acquired their hand via 7-swap or 0-rotation
            if (!skipUnoCheck && (!state.houseRules || state.houseRules.autoUnoPenalty !== false)) {
                if (previousPlayer && previousPlayer.hand.length === 1 && !previousPlayer.hasCalledUno) {
                    this.log(`${previousPlayer.name} did not call UNO! Drawing 2 cards.`);
                    this.drawCardsForPlayer(state, previousPlayerId, 2);
                }
            }
            // With the automatic penalty off, the other players can catch them instead (see catch-uno), until
            // they call it. Not someone who was handed one card by the 7-0 rule.
            if (previousPlayer) {
                previousPlayer.unoOpen = !skipUnoCheck && !!state.houseRules && state.houseRules.autoUnoPenalty === false &&
                    previousPlayer.hand.length === 1 && !previousPlayer.hasCalledUno;
            }
            // The call counts for as long as they are down to one card, so it isn't needed again before the
            // last card is played. Any other hand size (if not skipping the check): the next one needs its own call.
            if (previousPlayer && !skipUnoCheck && previousPlayer.hand.length !== 1) {
                previousPlayer.hasCalledUno = false;
            }

            // Reset hasDrawnThisTurn for the new current player
            const newCurrentPlayer = state.players[state.currentPlayerId];
            if (newCurrentPlayer) {
                newCurrentPlayer.hasDrawnThisTurn = false;
            }

            // Auto-resolve forced draw (+2/+4) if the new current player has no valid stackable card to play
            if (state.pendingDraw > 0 && newCurrentPlayer) {
                const canStack = (newCurrentPlayer.hand || []).some(card => 
                    this.isValidPlay(card, state.currentCard, state.pendingDraw, state.houseRules)
                );

                if (!canStack) {
                    const drawAmount = state.pendingDraw;
                    this.log(`${newCurrentPlayer.name} has no valid card to stack on +${drawAmount}. Auto-drawing ${drawAmount} cards and skipping turn.`);
                    this.drawCardsForPlayer(state, state.currentPlayerId, drawAmount);
                    state.pendingDraw = 0;
                    this.triggerSound(state, "draw_card");

                    // Turn is skipped after taking forced draw cards — advance turn to next player
                    return this.nextTurn(state, state.currentPlayerId);
                }
            }

            setNetTime(state, 'turnStartTime'); // Start timer for the new current player
        }

        triggerSound(state, name) {
            state._triggerSound = name;
        }

        rotateHands(state) {
            // 7-0 rule: rotate all hands in the current direction of play
            const playerIds = Object.values(state.players)
                .sort((a, b) => a.position - b.position)
                .map(p => p.id);
            if (playerIds.length < 2) return;

            const hands = playerIds.map(id => [...state.players[id].hand]);

            for (let i = 0; i < playerIds.length; i++) {
                // Each player receives the hand of the player before them in play direction
                let sourceIndex = i - state.direction;
                if (sourceIndex < 0) sourceIndex = playerIds.length - 1;
                if (sourceIndex >= playerIds.length) sourceIndex = 0;
                state.players[playerIds[i]].hand = hands[sourceIndex];
                // Reset UNO flags since hand sizes changed
                state.players[playerIds[i]].hasCalledUno = false;
                state.players[playerIds[i]].unoOpen = false;
            }
        }

        onCardClick(index) {
            if (!this.gameState || this.isConfirmationDialogOpen) return;
            const localPlayer = this.gameState.players[scene.localUser.uid];
            if (!localPlayer || !localPlayer.hand) return;
            const card = localPlayer.hand[this.handPage * MAX_HAND_CARDS + index];
            if (!card) return;

            // In Uno, typically only one card is selected to play
            if (this.selectedCardIds.includes(card.id)) {
                this.selectedCardIds = []; // Deselect if already selected
            } else {
                this.selectedCardIds = [card.id]; // Select this card
            }
            this.updateUI();
        }

        updateUI() {
            this.updateHostButton(this.ui.claimHostBtn);
            if (this.culled) return;
            if (!this.gameState || !this.gameState.players || !scene.localUser) return;
            const players = this.gameState.players;
            const localUid = scene.localUser.uid;
            const isPlaying = !!players[localUid];
            const localPlayer = players[localUid];
            const isMyTurn = this.gameState.currentPlayerId === localUid;
            const userIsHost = this.isHost(); // Get host status
            this.checkConfirm();

            const numPlayers = Object.keys(players).length;
            const queue = this.gameState.queue || [];
            const isQueued = queue.some(q => q.id === localUid);

            // Update Central Hub. During a game, JOIN puts you in the queue for the next one.
            const hasRoom = numPlayers + queue.length < MAX_PLAYERS;
            const numAI = Object.keys(players).filter(isAIId).length;
            const takesAISeat = !hasRoom && numAI > 0; // a full table with an AI: joining takes its seat now
            this.ui.joinBtn.text = this.gameState.gameStarted && !takesAISeat ? "JOIN NEXT GAME" : "JOIN GAME";
            this.ui.joinBtn.SetStyles({ display: (!isPlaying && !isQueued && (hasRoom || takesAISeat)) ? 'flex' : 'none' });
            const between = !this.gameState.gameStarted || !!this.gameState.winner;
            this.ui.addAIBtn.SetStyles({ display: userIsHost && between && hasRoom ? 'flex' : 'none' });
            this.ui.removeAIBtn.SetStyles({ display: userIsHost && numAI > 0 ? 'flex' : 'none' });
            this.ui.aiLevelBtn.text = this.gameState.aiLevel === 'easy' ? "AI: EASY" : "AI: HARD";
            this.ui.aiLevelBtn.SetStyles({ display: userIsHost && numAI > 0 ? 'flex' : 'none' });
            this.ui.leaveBtn.text = isQueued ? "LEAVE QUEUE" : "LEAVE GAME";
            this.ui.leaveBtn.SetStyles({ display: (isPlaying || isQueued) ? 'flex' : 'none' });
            this.ui.creditLabel.SetStyles({ display: isPlaying ? 'none' : 'flex' });
            this.ui.claimHostBtn.SetStyles({ display: 'flex' }); // CLAIM/TAKE HOST for others, GIVE UP/KEEP HOST for the host

            const minPlayers = 2; // Uno needs at least 2 players

            if (!this.gameState.gameStarted) {
                if (numPlayers < minPlayers) {
                    this.ui.statusLabel.text = `Waiting for players... (${numPlayers}/${minPlayers} joined) ${MAX_PLAYERS} Max`;
                    this.ui.statusLabel.SetStyles({ display: 'flex' });
                    this.ui.dealBtn.SetStyles({ display: 'none' });
                } else {
                    this.ui.statusLabel.SetStyles({ display: 'none' });
                    // Only host can start the game
                    this.ui.dealBtn.SetStyles({ display: userIsHost ? 'flex' : 'none' });
                }
            } else {
                if (queue.length > 0) {
                    this.ui.statusLabel.text = `Joining next game: ${queue.map(q => q.name).join(", ")}`;
                    this.ui.statusLabel.SetStyles({ display: 'flex' });
                } else {
                    this.ui.statusLabel.SetStyles({ display: 'none' });
                }
                this.ui.dealBtn.SetStyles({ display: 'none' });
            }

            // Current Card Display
            if (this.gameState.gameStarted && this.gameState.currentCard) {
                this.ui.currentCard.label.text = this.getCardText(this.gameState.currentCard);
                this.ui.currentCard.container.SetStyles({
                    display: 'flex',
                    backgroundColor: this.getCardColor(this.gameState.currentCard)
                });
            } else {
                this.ui.currentCard.container.SetStyles({ display: 'none' });
            }
            this.updateTurnLabel();

            // Winner Display
            if (this.gameState.winner) {
                const winnerPlayer = players[this.gameState.winner];
                this.ui.winnerLabel.text = `WINNER: ${winnerPlayer?.name || "???"}`;
                this.ui.winnerLabel.SetStyles({ display: 'flex' });
            } else {
                this.ui.winnerLabel.SetStyles({ display: 'none' });
            }

            // House Rules Settings Panel
            const showSettingsBtn = userIsHost && !this.gameState.gameStarted;
            this.ui.settingsBtn.SetStyles({ display: showSettingsBtn ? 'flex' : 'none' });

            if (this.ui.settingsPanel) {
                const showSettings = showSettingsBtn && this.settingsPanelOpen;
                this.ui.settingsPanel.container.SetStyles({ display: showSettings ? 'flex' : 'none' });

                // Update toggle button states to reflect current house rules
                if (showSettings && this.gameState.houseRules) {
                    const rules = this.gameState.houseRules;
                    this.ui.settingsPanel.toggles.forEach(toggle => {
                        const isOn = rules[toggle.ruleKey] !== undefined ? !!rules[toggle.ruleKey] : toggle.defaultValue;
                        toggle.btn.text = isOn ? "ON" : "OFF";
                        toggle.btn.SetStyles({
                            backgroundColor: isOn ? '#4CAF50' : '#F44336'
                        });
                    });
                }
            }

            // Rules summary label — show active rules during gameplay for all players
            if (this.ui.rulesLabel && this.gameState.houseRules) {
                const rules = this.gameState.houseRules;
                const ruleTexts = [];
                if (rules.stacking === false) ruleTexts.push("No Stacking");
                if (rules.playAnyAfterDraw === false) ruleTexts.push("Draw-Only Play");
                if (rules.autoUnoPenalty === false) ruleTexts.push("No Auto UNO Penalty (use CATCH)");
                if (rules.forcePlay) ruleTexts.push("Force Play");
                if (rules.drawToPlay) ruleTexts.push("Draw to Play");
                if (rules.sevenZero) ruleTexts.push("7-0");
                if (rules.jumpIn) ruleTexts.push("Jump-In");

                if (ruleTexts.length > 0 && this.gameState.gameStarted) {
                    this.ui.rulesLabel.text = "Rules: " + ruleTexts.join(" | ");
                    this.ui.rulesLabel.SetStyles({ display: 'flex' });
                } else {
                    this.ui.rulesLabel.SetStyles({ display: 'none' });
                }
            }

            // Update Slices
            for (let i = 0; i < MAX_PLAYERS; i++) {
                const slice = this.ui.slices[i];
                if (!slice) continue;
                const playerAtPos = Object.values(players).find(p => p.position === i);

                if (!playerAtPos) {
                    slice.nameText.text = "Empty Seat";
                    slice.statusText.text = "";
                    slice.timerText.text = "";
                    slice.sRoot.SetStyles({ display: 'none' });
                    this.showHandPanel(slice, i, false);
                    if (slice.wedgeMat) slice.wedgeMat.color = new BS.Vector4(0.15, 0.15, 0.15, 1);
                    continue;
                }

                slice.sRoot.SetStyles({ display: 'flex', backgroundColor: 'rgba(20, 20, 20, 0.93)' });
                slice.nameText.text = playerAtPos.name + ` (${(playerAtPos.hand || []).length} cards | ${playerAtPos.score || 0} pts)`;

                // Timer display is handled by updateTimerDisplay()
                // slice.timerText.text = "";

                const isLocalUser = playerAtPos.id === localUid;
                const isCurrentPlayer = this.gameState.currentPlayerId === playerAtPos.id;

                if (isCurrentPlayer) {
                    slice.wedgeMat.color = new BS.Vector4(0.2, 0.6, 1.0, 1); // Vibrant Blue for current player
                } else if (isLocalUser) {
                    slice.wedgeMat.color = new BS.Vector4(0.4, 1.0, 0.4, 1); // Vibrant Green for Local
                } else {
                    slice.wedgeMat.color = new BS.Vector4(0.3, 0.3, 0.3, 1); // Lighter Grey for Others
                }

                if (isLocalUser) {
                    // Always show the hand UI for the local player so they can see confirmation dialogs
                    const isGameActive = this.gameState.gameStarted && !this.gameState.winner;
                    this.showHandPanel(slice, i, true);
                    if (!slice.handReady) { // still being built: updateUI runs again when it's there
                        slice.statusText.text = isGameActive ? (isMyTurn ? "YOUR TURN" : "WAITING") : "";
                        continue;
                    }
                    slice.hRoot.SetStyles({ display: 'flex' });

                    if (isGameActive) {
                        slice.statusText.text = isMyTurn ? "YOUR TURN" : "WAITING";

                        // If it's my turn and I just played a wild card, open color choice dialog
                        if (this.gameState.awaitingColorChoice === localUid && this.gameState.lastPlayedWildCard) {
                            if (!this.isConfirmationDialogOpen) { // Prevent opening multiple times
                                this.confirm("Choose a color for your Wild card:", (chosenColor) => {
                                    this.sendAction("choose-wild-color", { chosenColor });
                                }, null, 'choose-color');
                            }
                        } else if (this.gameState.awaitingSevenSwapChoice === localUid) {
                            // 7-0 rule: player must choose who to swap hands with
                            if (!this.isConfirmationDialogOpen) {
                                this.confirm("Choose a player to swap hands with:", (targetPlayerId) => {
                                    this.sendAction("choose-seven-swap", { targetPlayerId });
                                }, null, 'choose-player-swap');
                            }
                        } else {
                            // Normal hand display logic
                            // Forget a selected card that's no longer in the hand (played, or swapped
                            // away by the 7-0 rule): it can't be seen or unselected, and it hid DRAW.
                            this.selectedCardIds = this.selectedCardIds.filter(id => localPlayer.hand.some(c => c.id === id));

                            let selectedCard = null;
                            if (this.selectedCardIds.length > 0) {
                                selectedCard = localPlayer.hand.find(c => c.id === this.selectedCardIds[0]);
                            }
                            let canPlaySelectedCard = selectedCard && this.isValidPlay(selectedCard, this.gameState.currentCard, this.gameState.pendingDraw, this.gameState.houseRules);

                            // Enforce play-after-draw restriction on UI
                            if (canPlaySelectedCard && localPlayer.hasDrawnThisTurn && this.gameState.houseRules && !this.gameState.houseRules.playAnyAfterDraw) {
                                if (selectedCard.id !== localPlayer.lastDrawnCardId) {
                                    canPlaySelectedCard = false;
                                }
                            }

                            // First, hide all card UI elements
                            slice.cardUIs.forEach(cardUI => {
                                cardUI.container.SetStyles({ display: 'none' });
                            });

                            const pages = Math.max(1, Math.ceil(localPlayer.hand.length / MAX_HAND_CARDS));
                            if (this.handPage >= pages) this.handPage = 0;
                            const firstShown = this.handPage * MAX_HAND_CARDS;
                            slice.moreBtn.text = `CARDS ${firstShown + 1}-${Math.min(firstShown + MAX_HAND_CARDS, localPlayer.hand.length)} OF ${localPlayer.hand.length}: MORE`;
                            slice.moreBtn.SetStyles({ display: pages > 1 ? 'flex' : 'none' });

                            localPlayer.hand.slice(firstShown, firstShown + MAX_HAND_CARDS).forEach((card, idx) => {
                                const cardUI = slice.cardUIs[idx];
                                if (cardUI && card) {
                                    const isSelected = this.selectedCardIds.includes(card.id);
                                    let isValid = this.isValidPlay(card, this.gameState.currentCard, this.gameState.pendingDraw, this.gameState.houseRules);

                                    // If playAnyAfterDraw is disabled and player has drawn, only the drawn card is playable
                                    if (localPlayer.hasDrawnThisTurn && this.gameState.houseRules && !this.gameState.houseRules.playAnyAfterDraw) {
                                        if (card.id !== localPlayer.lastDrawnCardId) {
                                            isValid = false;
                                        }
                                    }

                                    cardUI.label.text = this.getCardText(card);
                                    cardUI.container.SetStyles({
                                        display: 'flex',
                                        borderColor: isSelected ? '#4CAF50' : this.getCardColor(card),
                                        borderWidth: isSelected ? '6px' : '3px',
                                        opacity: isValid ? (isSelected ? '0.8' : '1') : '0.4', // Dim if not valid
                                        backgroundColor: this.getCardColor(card)
                                    });
                                }
                            });

                            // Jump-In: show play button for matching cards even when not your turn
                            const jumpInEnabled = this.gameState.houseRules && this.gameState.houseRules.jumpIn;
                            let canJumpIn = false;
                            if (jumpInEnabled && !isMyTurn && selectedCard && this.gameState.currentCard &&
                                selectedCard.color !== "black" &&
                                selectedCard.color === this.gameState.currentCard.color &&
                                selectedCard.value === this.gameState.currentCard.value &&
                                this.gameState.pendingDraw === 0 &&
                                !this.gameState.awaitingColorChoice &&
                                !this.gameState.awaitingSevenSwapChoice) {
                                canJumpIn = true;
                            }

                            slice.playBtn.SetStyles({ display: (isMyTurn && canPlaySelectedCard) || canJumpIn ? 'flex' : 'none' });
                            if (canJumpIn) {
                                slice.playBtn.text = "JUMP IN!";
                            } else {
                                slice.playBtn.text = "PLAY CARD";
                            }
                            // DRAW stays available on your turn even with a card selected, so picking a
                            // card you can't play never leaves you without a move.
                            const pendingDraw = this.gameState.pendingDraw || 0;
                            slice.drawBtn.text = pendingDraw > 0 ? `TAKE +${pendingDraw}` : "DRAW CARD";
                            slice.drawBtn.SetStyles({ display: isMyTurn && !localPlayer.hasDrawnThisTurn ? 'flex' : 'none' });
                            if (!selectedCard) {
                                slice.selectionLabel.text = "";
                            } else if (isMyTurn && !canPlaySelectedCard) {
                                slice.selectionLabel.text = "That card can't be played now (tap it again to unselect)";
                            } else {
                                slice.selectionLabel.text = "Card Selected";
                            }
                            slice.passBtn.SetStyles({ display: isMyTurn && localPlayer.hasDrawnThisTurn ? 'flex' : 'none' });
                            // Show UNO button at 2 cards (before playing second-to-last) or 1 card (after playing). This is intentional design.
                            slice.unoBtn.SetStyles({ display: (localPlayer.hand.length === 1 || localPlayer.hand.length === 2) && !localPlayer.hasCalledUno ? 'flex' : 'none' });

                            const forgot = Object.values(players).find(p => p.id !== localUid && this.canCatch(this.gameState, p));
                            slice.catchBtn._targetId = forgot ? forgot.id : null;
                            slice.catchBtn.text = forgot ? `CATCH ${forgot.name.toUpperCase()}!` : "CATCH!";
                            slice.catchBtn.SetStyles({ display: forgot ? 'flex' : 'none' });

                            const currentPlayer = players[this.gameState.currentPlayerId];
                            const currentPlayerName = currentPlayer ? currentPlayer.name : "Unknown";
                            slice.turnIndicatorBtn.text = `${currentPlayerName.toUpperCase()}'S TURN`;
                            slice.turnIndicatorBtn.SetStyles({ display: isMyTurn ? 'none' : 'flex' });
                        }
                    } else {
                        // Game not active (waiting to start or game ended)
                        slice.statusText.text = "";

                        // Hide game-specific buttons and labels
                        slice.playBtn.SetStyles({ display: 'none' });
                        slice.drawBtn.SetStyles({ display: 'none' });
                        slice.passBtn.SetStyles({ display: 'none' });
                        slice.unoBtn.SetStyles({ display: 'none' });
                        slice.catchBtn.SetStyles({ display: 'none' });
                        slice.moreBtn.SetStyles({ display: 'none' });
                        slice.turnIndicatorBtn.SetStyles({ display: 'none' });
                        slice.selectionLabel.text = "";

                        // Hide cards
                        slice.cardUIs.forEach(cardUI => {
                            cardUI.container.SetStyles({ display: 'none' });
                        });
                    }
                } else {
                    this.showHandPanel(slice, i, false); // other players' hands aren't shown here
                    let status = isCurrentPlayer ? "PLAYING" : "WAITING";
                    if (playerAtPos.isDisconnected) status = "DISCONNECTED";
                    slice.statusText.text = status;
                }
            }
        }

        getCardColor(card) {
            if (!card) return '#999999'; // Changed from #ffffff
            // If it's a wild card and a color has been chosen, use that color
            if ((card.type === "wild" || card.type === "wild_draw_4") && card.chosenColor) {
                switch (card.chosenColor) {
                    case 'red': return '#ff0000';
                    case 'blue': return '#00b3ff';
                    case 'green': return '#00FF00';
                    case 'yellow': return '#FFFF00';
                    default: return '#dfdfdf'; // Default for chosen color if something goes wrong
                }
            }
            // Original logic for non-wild cards or wild cards without chosen color yet
            switch (card.color) {
                case 'red': return '#FF0000';
                case 'blue': return '#00b3ff';
                case 'green': return '#00FF00';
                case 'yellow': return '#FFFF00';
                case 'black': return '#a7a7a7'; // Grey for unchosen wild cards
                default: return '#dfdfdf'; // Changed from #ffffff
            }
        }

        // The text for the center panel's turn line: who is playing and their time left.
        // Returns null when no turn is running.
        turnText() {
            const state = this.gameState;
            if (!state || !state.gameStarted || state.winner || !state.currentPlayerId) return null;
            const player = state.players[state.currentPlayerId];
            if (!player) return null;
            const isLocal = scene.localUser && state.currentPlayerId === scene.localUser.uid;
            const name = player.name || "Player";

            let text;
            if (state.awaitingColorChoice === state.currentPlayerId) {
                text = isLocal ? "YOUR TURN: pick a color" : `${name} is picking a color`;
            } else if (state.awaitingSevenSwapChoice === state.currentPlayerId) {
                text = isLocal ? "YOUR TURN: pick who to swap with" : `${name} is picking who to swap with`;
            } else {
                text = isLocal ? "YOUR TURN" : `${name}'s turn`;
            }

            let secondsLeft = null;
            if (state.turnStartTime) {
                secondsLeft = Math.max(0, Math.ceil(((state.turnDuration || TURN_DURATION) - savedAge(state, 'turnStartTime')) / 1000));
                text += ` - ${secondsLeft}s`;
            }
            return { text, isLocal, secondsLeft };
        }

        updateTurnLabel() {
            const label = this.ui.turnLabel;
            if (!label) return;
            const turn = this.turnText();
            if (!turn) {
                label.SetStyles({ display: 'none' });
                return;
            }
            label.text = turn.text;
            // Green when it's you, white for others, red for the last 15 seconds
            const color = turn.secondsLeft !== null && turn.secondsLeft <= 15 ? '#ff5252' : (turn.isLocal ? '#4CAF50' : 'white');
            label.SetStyles({ display: 'flex', color });
        }

        updateTimerDisplay() {
            if (this.culled) return;
            if (!this.gameState || !this.gameState.players || !scene.localUser) return;
            const players = this.gameState.players;
            this.updateTurnLabel();

            for (let i = 0; i < MAX_PLAYERS; i++) {
                const slice = this.ui.slices[i];
                if (!slice) continue;
                const playerAtPos = Object.values(players).find(p => p.position === i);

                if (playerAtPos && this.gameState.gameStarted && this.gameState.currentPlayerId === playerAtPos.id && this.gameState.turnStartTime) {
                    const timeLeft = Math.max(0, Math.ceil((this.gameState.turnDuration - savedAge(this.gameState, 'turnStartTime')) / 1000));
                    slice.timerText.text = `(${timeLeft}s)`;
                } else if (playerAtPos && playerAtPos.isDisconnected && playerAtPos.disconnectTime) {
                    const timeLeft = Math.max(0, Math.ceil((DISCONNECT_TIMEOUT_MS - savedAge(playerAtPos, 'disconnectTime')) / 1000));
                    slice.timerText.text = `(Disc: ${timeLeft}s)`;
                } else {
                    slice.timerText.text = "";
                }
            }
        }

        tick() { // Renamed from tickTimers
            if (!this.gameState || !scene.localUser) return;

            // Update only the timer display every second
            this.updateTimerDisplay();

            // Host logic
            if (this.isHost()) {
                this.driveHostLogic();
            }
        }

        driveHostLogic() {
            const now = Date.now();
            let stateChanged = false;

            // We're running this, so we're the host (see hostFor). Save it if the old host left.
            if (this.gameState.currentHostUid !== scene.localUser.uid) {
                this.log(`Taking over as host from ${this.gameState.currentHostUid || 'nobody'}.`);
                this.gameState.currentHostUid = scene.localUser.uid;
                setNetTime(this.gameState, 'hostSince');
                this.gameState.hostOpen = false;
                stateChanged = true;
            }

            const hostIsAdmin = !!scene.localUser.isSpaceAdmin;
            if (this.gameState.hostIsAdmin !== hostIsAdmin) {
                this.gameState.hostIsAdmin = hostIsAdmin;
                stateChanged = true;
            }

            // Handle disconnected players and automatic timeouts
            for (const userId in this.gameState.players) {
                const player = this.gameState.players[userId];
                if (isAIId(userId)) continue; // AI players never disconnect
                const isPresent = !!scene.users[userId];

                if (isPresent && player.isDisconnected) {
                    // Player reconnected
                    this.log(`Player ${userId} reconnected.`);
                    player.isDisconnected = false;
                    player.disconnectTime = null;
                    stateChanged = true;
                } else if (!isPresent && !player.isDisconnected) {
                    // Player just became absent, start grace period
                    this.log(`Player ${userId} detected as gone, starting grace period.`);
                    player.isDisconnected = true;
                    setNetTime(player, 'disconnectTime');
                    stateChanged = true;
                } else if (player.isDisconnected && player.disconnectTime && (savedAge(player, 'disconnectTime') >= DISCONNECT_TIMEOUT_MS)) {
                    // Player's grace period expired
                    this.log(`Player ${userId} grace period expired. Removing.`);
                    const wasInitiallyDisconnected = this.playersInitiallyLoaded.hasOwnProperty(userId) && this.playersInitiallyLoaded[userId];
                    this.applyGameLogic(this.gameState, "timeout-player", userId, player.name, { timedOutPlayerId: userId, playSound: !wasInitiallyDisconnected });
                    stateChanged = true;
                }
            }

            // Turn timer logic
            if (this.gameState.gameStarted && this.gameState.currentPlayerId && this.gameState.turnStartTime) {
                const timeElapsed = savedAge(this.gameState, 'turnStartTime');

                if (timeElapsed >= this.gameState.turnDuration) {
                    this.log(`Player ${this.gameState.currentPlayerId} timed out!`);
                    this.applyGameLogic(this.gameState, "timeout-player", this.gameState.currentPlayerId, "System", { timedOutPlayerId: this.gameState.currentPlayerId, playSound: true });
                    stateChanged = true;
                }
            }

            // Safety net: nobody should be waiting in the queue while no game is running. Every
            // client writes the whole state, so a write from an older copy can put the queue back
            // after the game-over step seated it.
            if (!this.gameState.gameStarted && (this.gameState.queue || []).length > 0) {
                const before = JSON.stringify([this.gameState.queue, Object.keys(this.gameState.players)]);
                this.seatQueue(this.gameState);
                if (JSON.stringify([this.gameState.queue, Object.keys(this.gameState.players)]) !== before) stateChanged = true;
            }

            if (this.driveAI(this.gameState)) stateChanged = true;

            if (stateChanged) {
                this.updateState({});
            }
        }

        // Host: plays one step for an AI player whose move it is, a moment after it becomes its move.
        // True if the state changed.
        driveAI(state) {
            if (!state.gameStarted || state.winner) return false;
            const aiId = [state.awaitingColorChoice, state.awaitingSevenSwapChoice, state.currentPlayerId].find(isAIId);
            if (!aiId || !state.players[aiId]) { this._aiStep = null; return false; }
            // Wait 1-2 seconds from when this step first came up, so people can follow it.
            const step = `${aiId}|${state.currentCard && state.currentCard.id}|${state.awaitingColorChoice}|${state.awaitingSevenSwapChoice}|${state.players[aiId].hand.length}`;
            if (!this._aiStep || this._aiStep.key !== step) this._aiStep = { key: step, at: Date.now() + 1000 + Math.random() * 1000 };
            if (Date.now() < this._aiStep.at) return false;
            this._aiStep = null;

            const me = state.players[aiId];
            const hard = state.aiLevel !== 'easy';
            const colors = ["red", "green", "blue", "yellow"];
            // The colour it holds most of (ignoring wilds); random on easy.
            const bestColor = () => {
                if (!hard) return colors[Math.floor(Math.random() * 4)];
                const count = { red: 0, green: 0, blue: 0, yellow: 0 };
                for (const c of me.hand) if (count[c.color] !== undefined) count[c.color]++;
                return colors.reduce((a, b) => count[b] > count[a] ? b : a, colors[Math.floor(Math.random() * 4)]);
            };
            const act = (action, data = {}) => !!this.applyGameLogic(state, action, aiId, me.name, data);

            if (state.awaitingColorChoice === aiId) return act("choose-wild-color", { chosenColor: bestColor() });
            if (state.awaitingSevenSwapChoice === aiId) {
                const others = Object.values(state.players).filter(p => p.id !== aiId);
                others.sort((a, b) => a.hand.length - b.hand.length);
                const target = hard ? others[0] : others[Math.floor(Math.random() * others.length)];
                return act("choose-seven-swap", { targetPlayerId: target.id });
            }
            if (state.currentPlayerId !== aiId || state.awaitingColorChoice || state.awaitingSevenSwapChoice) return false;

            const rules = state.houseRules || {};
            let playable = me.hand.filter(c => this.isValidPlay(c, state.currentCard, state.pendingDraw, rules));
            if (me.hasDrawnThisTurn && rules.playAnyAfterDraw === false) playable = playable.filter(c => c.id === me.lastDrawnCardId);
            // UNO is called before playing the second-to-last (or last) card. Decided before drawing too,
            // because Draw-to-Play and Force Play can play the drawn card straight away, leaving no
            // chance to call it afterwards.
            // A step of its own, saved before the card is played, so its sound isn't replaced by the play's.
            if (me.hand.length > 0 && me.hand.length <= 2 && !me.hasCalledUno && (hard || Math.random() < 0.6) && act("call-uno")) return true;
            if (!playable.length) return act(me.hasDrawnThisTurn ? "pass-turn" : "draw-card");

            let card;
            if (!hard) {
                card = playable[Math.floor(Math.random() * playable.length)];
            } else {
                // Next player in turn order, to see whether they are close to going out.
                const order = Object.values(state.players).sort((a, b) => a.position - b.position).map(p => p.id);
                const nextId = order[(order.indexOf(aiId) + state.direction + order.length) % order.length];
                const nextClose = state.players[nextId] && state.players[nextId].hand.length <= 2;
                const count = {};
                for (const c of me.hand) count[c.color] = (count[c.color] || 0) + 1;
                const score = c => {
                    if (c.type === "wild_draw_4") return nextClose ? 50 : -30;
                    if (c.type === "wild") return -20;
                    let v = (count[c.color] || 0) * 3;
                    if (c.type === "action") v += nextClose ? 25 : 2;
                    return v + Math.random();
                };
                card = playable.reduce((a, b) => score(b) > score(a) ? b : a);
            }
            return act("play-card", { cardId: card.id });
        }
    }

    const game = new UnoGame();

    if (window.BS) {
        game.init();
    } else {
        window.addEventListener("bs-loaded", () => game.init());
    }

})();