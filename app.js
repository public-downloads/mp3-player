/* Folder Player — saved playlists, an ambience track under the music, and an EQ. */
'use strict';

const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('fp.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fp.' + k, JSON.stringify(v)); } catch {} },
};
const clean = n => n.replace(/\.[^.]+$/, '').replace(/_/g, ' ');
const fmt = s => isFinite(s) ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : '0:00';
const size = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + ' MB';
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// iPhones and iPads can pick a folder from iOS 18.4 on; before that the folder picker only took a file.
// The version is "OS 18_4" in the user agent (the home-screen app leaves out "Version/"), or only
// "Version/18.4" on an iPad that asks for desktop sites. With neither, it's taken as new enough.
const iosOld = (() => {
  const m = navigator.userAgent.match(/ OS (\d+)_(\d+)/) || navigator.userAgent.match(/Version\/(\d+)\.(\d+)/);
  return !!m && m[1] * 100 + +m[2] < 1804;
})();
const folderOK = !(isIOS && iosOld) && 'webkitdirectory' in document.createElement('input');

let toastTimer;
function toast(msg, sticky) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => t.hidden = true, 3800);
}

const probe = document.createElement('audio');
const TYPES = {mp3:'audio/mpeg',m4a:'audio/mp4',aac:'audio/aac',wav:'audio/wav',
               flac:'audio/flac',ogg:'audio/ogg',oga:'audio/ogg',opus:'audio/ogg',
               wma:'audio/x-ms-wma',aiff:'audio/aiff',aif:'audio/aiff'};
function playable(f) {
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  const t = f.type || TYPES[ext] || '';
  if (!t) return true;
  return probe.canPlayType(t) !== '';
}
const isAudio = f => /^audio\//.test(f.type) || /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|wma|aiff?|caf)$/i.test(f.name);
const isPlaylistFile = f => /\.m3u8?$/i.test(f.name);
const isLrc = f => /\.lrc$/i.test(f.name);
const stem = p => p.replace(/\.[^./]+$/, '').toLowerCase();  // a path or file name without its extension

// ---------- storage (IndexedDB) ----------
// playlists {id, name, note, tracks: [trackId]} · sounds {id, name, size, dur}
// tracks {id, name, type, size, path, and once sorted: title, artist, genre, mood, dur, f, sorted} (see record())
// files: the audio itself, keyed 't<id>' for tracks and 's<id>' for ambience sounds, 'c<id>' for a
// track's cover, shrunk, and 'l<id>' for its lyrics (text)
const db = (() => {
  let conn;
  // Version 2 added 'history' {id, t: track id, at, n: its name then} (see "ratings and history"). An upgrade only
  // adds the stores missing, so everything already kept stays as it is.
  const open = () => conn ||= new Promise((ok, bad) => {
    const r = indexedDB.open('folder-player', 2);
    r.onupgradeneeded = () => {
      const has = s => r.result.objectStoreNames.contains(s);
      for (const s of ['playlists', 'tracks', 'sounds', 'history']) if (!has(s)) r.result.createObjectStore(s, { keyPath: 'id', autoIncrement: true });
      if (!has('files')) r.result.createObjectStore('files');
    };
    // An older copy of the app open in another tab holds the upgrade up until it's closed.
    let held = false;
    r.onblocked = () => { held = true; toast('Close Folder Player in your other tabs or windows so it can update its storage.', true); };
    r.onsuccess = () => { if (held) $('toast').hidden = true; r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onerror = () => bad(r.error);
  });
  // One transaction; resolves with fn's return value (a request's result once committed).
  async function tx(stores, mode, fn) {
    const d = await open();
    return new Promise((ok, bad) => {
      const t = d.transaction(stores, mode), out = fn(t);
      t.oncomplete = () => ok(out instanceof IDBRequest ? out.result : out);
      t.onerror = t.onabort = () => bad(t.error || new Error('Storage failed'));
    });
  }
  return {
    all: s => tx(s, 'readonly', t => t.objectStore(s).getAll()),
    file: key => tx('files', 'readonly', t => t.objectStore('files').get(key)),
    put: (s, v) => tx(s, 'readwrite', t => t.objectStore(s).put(v)),
    add: (s, meta, blob, prefix) => tx([s, 'files'], 'readwrite', t => {
      const r = t.objectStore(s).add(meta);
      r.onsuccess = () => t.objectStore('files').put(blob, prefix + r.result);
      return r;
    }),
    del: (s, ids, ...prefixes) => tx([s, 'files'], 'readwrite', t => {
      for (const id of ids) { t.objectStore(s).delete(id); for (const p of prefixes) t.objectStore('files').delete(p + id); }
    }),
    keys: s => tx(s, 'readonly', t => t.objectStore(s).getAllKeys()),
    clear: s => tx(s, 'readwrite', t => t.objectStore(s).clear()),
    save: (key, blob) => tx('files', 'readwrite', t => t.objectStore('files').put(blob, key)),
    drop: key => tx('files', 'readwrite', t => t.objectStore('files').delete(key)),
  };
})();
let dbOK = 'indexedDB' in window;
let tempId = -1; // ids for things that couldn't be saved; they last until the app closes

// ---------- playlists ----------
let a = $('a');  // the plain <audio> of the deck you hear (see "decks"); it changes with each crossfade
const list = $('list'), footer = $('foot');
const nowEl = $('now'), seek = $('seek'), curEl = $('cur'), durEl = $('dur'), playBtn = $('play');
let lists = [];       // [{id, name, tracks: [{id, name, type, size, blob, temp}], temp}]
let view = null;      // playlist on screen
let playing = null;   // playlist the queue comes from
let order = [], pos = -1, shuffle = store.get('shuffle', false), seeking = false, pendingSeek = 0, editing = false, fails = 0;
let djOn = false;    // DJ mode (see "DJ mode"): the song you hear is the loudest deck's
// Up next (see "up next"): songs queued by hand play before the playlist goes on. qCur is the queued song
// playing (null for a playlist song); pos then stays on the playlist song before it, so the playlist resumes there.
let upq = [], qCur = null;
const current = () => djOn ? deck().t || null : qCur || order[pos] || null;
// Every song on the device, once, in playlist order.
const library = () => [...new Set(lists.flatMap(pl => pl.tracks))];
const dirOf = f => { const p = f.webkitRelativePath || ''; return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''; };
// What's stored about a track; f holds what vibe.js measured when it listened, myVibe one picked by hand,
// art whether it has a cover (stored as 'c<id>'; undefined until looked for), lyr where its lyrics
// (stored as 'l<id>') came from: 'file', 'lrc', 'web' or 'mine', false for none, undefined until looked for.
// info is a summary of its song details (format, bitrate, album…), kept once they've been read (see detailsOf()).
// mix: where its sound really starts and ends, {lead, end, dur} (see edgesOf()), once auto-mix has measured it.
// bpm and key (a Camelot code, '8A'): from its tags, else heard (tagged: 'b' and/or 'k' for the tags'); myBpm and
// myKey set by hand (see "tempo and key"). Its waveform is stored as 'w<id>' (see "waveform").
// plays / last: how often it's been played (30 s or half of it, whichever is first) and when last; added: when it came
// in (ms; unknown for songs from before this was kept). Smart playlists use them (see "smart playlists").
// rating: 0–5 stars, set by hand (see "ratings and history"). cue: its cue points, loop and trim (see "cue points").
const record = ({ name, type, size, path, title, artist, genre, mood, dur, f, sorted, myVibe, art, lyr, info, mix, bpm, key, tagged, myBpm, myKey, plays, last, added, rating, cue }) =>
  ({ name, type, size, path, title, artist, genre, mood, dur, f, sorted, myVibe, art, lyr, info, mix, bpm, key, tagged, myBpm, myKey, plays, last, added, rating, cue });
const vibeOf = t => t.myVibe || window.Vibe?.classify(t) || '';

async function loadLibrary() {
  try {
    const [pls, trs] = await Promise.all([db.all('playlists'), db.all('tracks')]);
    const byId = new Map(trs.map(t => [t.id, t]));
    for (const t of trs) t.vibe = vibeOf(t);
    lists = pls.map(p => ({ id: p.id, name: p.name, note: p.note || '', rules: p.rules || undefined, tracks: p.tracks.map(id => byId.get(id)).filter(Boolean) }));
  } catch { dbOK = false; }
}

// Blob handles are cheap (the audio stays on disk), so a playlist's are fetched up
// front. That keeps play() inside the tap, which iOS insists on.
function blobs(pl) {
  return pl.ready ||= Promise.all(pl.tracks.map(async t => { if (!t.blob) t.blob = await db.file('t' + t.id).catch(() => null); }));
}

function savePl(pl) {
  if (pl.id < 0 || !lists.includes(pl)) return Promise.resolve();
  return db.put('playlists', { id: pl.id, name: pl.name, note: pl.note || '', rules: pl.rules, tracks: pl.tracks.filter(t => !t.temp).map(t => t.id) }).catch(() => {});
}

// Files from the picker. Playlist files (.m3u/.m3u8, e.g. from Audio Grabber) become playlists of the
// songs they list, picked along with them or already on the device. Without any, a folder pick with songs
// in several folders asks whether to make one playlist or one per folder, and plain file picks make one
// playlist (or join `target`).
// Picking a folder again only adds what's new: a song already here (same file name and size) is reused,
// and a folder whose playlist already has some of its songs adds the rest to that playlist. Picked as one
// playlist, that's also a playlist with every song from last time, even if it's been renamed or merged.
// Lyrics files (.lrc) go with the song of the same name, in the same folder if there are folders.
async function addFiles(picked, target) {
  picked = [...picked];
  const files = picked.filter(isAudio), listFiles = picked.filter(isPlaylistFile), have = library();
  const lrcs = picked.filter(isLrc), lrcAt = new Map(lrcs.map(f => [stem(f.webkitRelativePath || f.name), f]));
  const lrcNamed = new Map(lrcs.map(f => [stem(f.name), f]));
  if (lrcs.length && !files.length && !listFiles.length) {  // lyrics on their own, for songs already here
    const found = lrcs.map(f => [f, have.find(t => stem(t.name) === stem(f.name))]).filter(([, t]) => t && t.lyr !== 'mine');
    for (const [f, t] of found) setLyrics(t, await f.text(), 'lrc');
    return toast(found.length ? `Added lyrics to ${plural(found.length, 'song')}.`
      : "None of those lyrics files has the same name as a song that's here.");
  }
  if (!files.length && !(listFiles.length && have.length && !target)) return toast('No audio files in that selection.');
  let groups = listFiles.length && !target ? await playlistGroups(listFiles, files, have) : folderGroups(files);
  if (!target && !listFiles.length && groups.length > 1) {
    const how = await askFolders(groups);
    if (!how) return;
    if (how === 'one') groups = [{ name: rootName(groups), songs: groups.flatMap(g => g.songs), whole: true }];
  }
  if (!groups.length) return toast(files.length ? "The playlist files don't list any of the chosen songs."
    : "The playlist file doesn't list any songs that are on this device. Pick it together with the songs.");
  // One item per song, even when it's in several playlists, so it's stored on the device only once.
  const known = new Map(have.map(t => [t.name + '|' + t.size, t]));
  const lyricsFor = new Map();  // track → its .lrc file
  const itemFor = f => {
    if (!(f instanceof Blob)) return f;  // a song already here, listed in a playlist file
    const k = f.name + '|' + f.size;
    let t = known.get(k);
    if (t) t.blob ||= f;
    else t = known.set(k, { id: tempId--, name: f.name, type: f.type, size: f.size, path: dirOf(f), blob: f, temp: true, added: Date.now() }).get(k);
    const lrc = lrcAt.get(stem(f.webkitRelativePath || f.name)) || lrcNamed.get(stem(f.name));
    if (lrc && t.lyr !== 'mine') lyricsFor.set(t, lrc);  // lyrics you typed in win
    return t;
  };
  const fresh = [];
  for (const { name, songs, whole } of groups) {
    const items = songs.map(itemFor), old = items.filter(t => !t.temp);
    fresh.push(gather(items, name, target || lists.find(p => name && p.name === name && items.some(t => p.tracks.includes(t)))
      || (whole && old.length ? lists.find(p => old.every(t => p.tracks.includes(t))) : undefined)));
  }
  // A new song's lyrics wait in memory until persist() has saved the song.
  for (const [t, f] of lyricsFor) f.text().then(text => setLyrics(t, text, 'lrc'), () => {});
  const first = fresh.find(g => g.items.length);
  showPl((first || fresh[0]).pl);
  if (!first) return toast(lyricsFor.size ? `Added lyrics to ${plural(lyricsFor.size, 'song')}.`
    : fresh.length > 1 ? 'Those songs are already in these playlists.' : `Those songs are already in “${view.name}”.`);
  const bad = files.filter(f => !playable(f)).length, w = $('warn');
  w.hidden = !bad;
  if (bad) w.textContent = bad + ' of ' + files.length + " files use a codec this browser can't decode (usually Ogg or Opus). Convert them to MP3 or M4A, or play those in VLC.";

  if (!target && first.isNew && first.items[0].blob) { queue(first.pl, first.items[0]); load(first.items[0]); start(); }
  if (listFiles.length && !target) toast(`${groups.length} playlists from playlist files.`);
  for (const { pl, items } of fresh) if (items.length) persist(pl, items);
}

// Adds songs to the end of a playlist (`into`, or a new one called `name`), skipping ones it has.
function gather(songs, name, into) {
  const isNew = !into, pl = into || { id: tempId--, name: name || 'Playlist ' + (lists.length + 1), tracks: [], ready: null };
  if (isNew) lists.push(pl);
  const items = [...new Set(songs)].filter(t => !pl.tracks.includes(t));
  pl.tracks.push(...items);
  pl.ready = null;  // fetch the new songs' files too
  return { pl, items, isNew };
}

function showPl(pl) {
  view = pl; editing = false;
  blobs(pl); render();
}

// [{dir, name, songs}], one per folder in folder order, songs sorted by name.
const natural = (x, y) => x.localeCompare(y, undefined, { numeric: true });
function folderGroups(files) {
  const groups = new Map();
  for (const f of files) {
    const dir = dirOf(f);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(f);
  }
  return [...groups].sort(([x], [y]) => natural(x, y)).map(([dir, songs]) => ({
    dir, name: dir ? dir.split('/').pop() : '',
    songs: songs.sort((x, y) => natural(x.name, y.name)),
  }));
}

// The name of the folder that holds all the groups' folders: the one that was picked.
function rootName(groups) {
  let common = null;
  for (const { dir } of groups) {
    const parts = dir.split('/');
    let i = 0;
    if (common) while (i < common.length && parts[i] === common[i]) i++;
    common = common ? common.slice(0, i) : parts;
  }
  return (common || []).filter(Boolean).pop() || '';
}

// [{name, songs}], one per playlist file, in its order. Its lines (apart from # comments) are song paths,
// relative to the playlist file. A path that doesn't fit (e.g. songs picked as files, which have no
// folders) is matched by file name instead, first among the picked files, then among the songs already
// here (`have`). Songs it lists that are in neither are left out.
async function playlistGroups(listFiles, files, have) {
  const key = p => p.replace(/\\/g, '/').toLowerCase();
  const byPath = new Map(files.map(f => [key(f.webkitRelativePath || f.name), f]));
  const byName = new Map(), stored = new Map();
  for (const f of files) byName.set(f.name.toLowerCase(), byName.has(f.name.toLowerCase()) ? null : f);  // null: not unique
  for (const t of have) if (!stored.has(t.name.toLowerCase())) stored.set(t.name.toLowerCase(), t);
  const groups = [];
  for (const list of listFiles) {
    const rel = list.webkitRelativePath || '';
    const base = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')).split('/') : [];
    const songs = [];
    for (let line of (await list.text()).split(/\r?\n/)) {
      line = line.trim().replace(/^﻿/, '');
      if (!line || line.startsWith('#')) continue;
      const parts = [...base];
      for (const part of key(line).split('/')) {
        if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part);
      }
      const name = key(line).split('/').pop();
      const f = byPath.get(parts.join('/')) || byName.get(name) || stored.get(name);
      if (f && !songs.includes(f)) songs.push(f);
    }
    if (songs.length) groups.push({ name: list.name.replace(/\.m3u8?$/i, ''), songs });
  }
  return groups;
}

// Tracks no playlist uses any more. A song can be in several playlists but is stored only once.
// Smart playlists don't count: they only show songs other playlists have.
const unused = tracks => tracks.filter(t => !t.temp && !lists.some(pl => !pl.rules && pl.tracks.includes(t)));

// Copies new tracks into storage one at a time (in the background, in order), then sorts them.
// `said` replaces the closing message ('' for none).
let saving = Promise.resolve();
function persist(pl, items, said) {
  saving = saving.then(async () => {
    if (!dbOK) { pl.temp = true; renderBar(); return toast("This browser won't save files, so the playlist lasts until you close the app."); }
    try { if (pl.id < 0) pl.id = await db.put('playlists', { name: pl.name, tracks: [] }); }
    catch { pl.temp = true; renderBar(); return; }
    let n = 0, full = false;
    for (const t of items) {
      if (!lists.includes(pl) || !pl.tracks.includes(t)) continue;
      if (!t.temp) { n++; continue; }  // already saved for another playlist
      toast(`Saving to this device… ${++n} of ${items.length}`, true);
      if (full) continue;
      try {
        t.id = await db.add('tracks', record(t), t.blob, 't'); t.temp = false;
        if (t.lyr && lyrText.get(t)) await db.save('l' + t.id, lyrText.get(t)).catch(() => {});
      } catch { full = true; }
    }
    await savePl(pl);
    if (!lists.includes(pl)) db.del('tracks', unused(items).map(t => t.id), 't', 'c', 'l', 'w').catch(() => {});
    if (full) toast("Storage is full. Some tracks will only play until you close the app.");
    else if (said !== '') toast(said || `Saved “${pl.name}” on this device.` + (/^Playlist \d+$/.test(pl.name) ? ' Tap its name to rename it.' : ''));
    navigator.storage?.persist?.().catch(() => {});
    renderBar();
    remember(true);
    sortSongs();
    srchDirty(); smartSoon();
  });
}

async function deletePl(pl) {
  if (pl.rules) {
    if (!confirm(`Delete the smart playlist “${pl.name}”? Its songs stay in your other playlists.`)) return;
    if (playing === pl) stopMusic();
    lists.splice(lists.indexOf(pl), 1);
    if (view === pl) { view = lists[0] || null; editing = false; }
    render();
    if (pl.id > 0) await db.del('playlists', [pl.id]).catch(() => {});
    return true;
  }
  const shared = pl.tracks.filter(t => lists.some(other => other !== pl && other.tracks.includes(t))).length;
  if (!confirm(`Delete “${pl.name}” and its ${pl.tracks.length - shared} tracks from this device?`
    + (shared ? ` ${shared} more stay, because other playlists have them too.` : ''))) return;
  if (playing === pl) stopMusic();
  lists.splice(lists.indexOf(pl), 1);
  if (view === pl || !lists.includes(view)) { view = lists[0] || null; editing = false; }
  render();
  if (pl.id > 0) await db.del('playlists', [pl.id]).catch(() => {});
  await db.del('tracks', unused(pl.tracks).map(t => t.id), 't', 'c', 'l', 'w').catch(() => {});
  qPrune(); smartAll();
  return true;
}

async function removeTrack(pl, t) {
  if (playing === pl) {
    if (current() === t) stopMusic();
    else { const cur = order[pos]; order = order.filter(x => x !== t); pos = order.indexOf(cur); }
  }
  pl.tracks.splice(pl.tracks.indexOf(t), 1);
  qPrune(); smartSoon();
  render();
  await savePl(pl);
  if (unused([t]).length) db.del('tracks', [t.id], 't', 'c', 'l', 'w').catch(() => {});
}

// Turns the playlist's tab into a text field: Enter or tapping away saves, Esc cancels.
function renamePl(pl) {
  const tab = $('tabs').querySelector('.tab.on');
  if (!tab) return;
  const input = document.createElement('input');
  input.className = 'tab rename'; input.value = pl.name; input.maxLength = 40;
  input.enterKeyHint = 'done'; input.setAttribute('aria-label', 'Playlist name');
  tab.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = save => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name && name !== pl.name) { pl.name = name; savePl(pl); session(); }
    renderTabs();
  };
  input.onkeydown = e => { if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); };
  input.onblur = () => finish(true);
}

function render() { srchDirty(); renderTabs(); renderBar(); renderList(); }

function renderTabs() {
  const nav = $('tabs'), all = $('plAllBtn');
  $('tabrow').hidden = !lists.length; nav.textContent = '';
  // A button left of the tabs opens the playlists sheet.
  all.hidden = lists.length < 2;
  all.textContent = 'All ' + lists.length;
  all.setAttribute('aria-label', `All ${lists.length} playlists`);
  for (const pl of lists) {
    const b = document.createElement('button');
    b.className = 'tab' + (pl === view ? ' on' : '') + (pl === playing ? ' playing' : '');
    nameOf(b, pl);
    // Tapping the playlist you're already on renames it; the pencil says so.
    if (pl === view) {
      b.insertAdjacentHTML('beforeend', '<svg class="pen" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/></svg>');
      b.setAttribute('aria-label', pl.name + ', rename');
    }
    b.onclick = () => {
      if (pl === view) return renamePl(pl);
      $('warn').hidden = true; showPl(pl);
    };
    nav.appendChild(b);
  }
  const add = document.createElement('button');
  add.className = 'tab add'; add.textContent = '+ New';
  add.onclick = () => pickMusic(null);
  nav.appendChild(add);
  renderSide();  // the second pane shows the playlists too
  nav.querySelector('.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}

// A mouse wheel scrolls the tabs sideways (touch screens swipe them).
$('tabs').addEventListener('wheel', e => {
  const nav = $('tabs');
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || nav.scrollWidth <= nav.clientWidth) return;
  nav.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
  e.preventDefault();
}, { passive: false });

$('plAllBtn').onclick = () => {
  picking = null; renderAll(); openSheet('plSheet');
  $('plAll').querySelector('.on')?.scrollIntoView({ block: 'center' });
};

// The playlists sheet: a card for each, with its covers, length and description. Tapping one opens it,
// its ⋯ opens its About sheet. Merge picks several to put together.
let picking = null;  // the playlists picked to merge, while picking
function renderAll() {
  const ul = $('plAll');
  cardArt.clear();
  ul.textContent = '';
  for (const pl of lists) {
    const li = document.createElement('li');
    li.className = 'plcard' + (pl === view ? ' on' : '') + (pl === playing ? ' playing' : '');
    li.innerHTML = '<button class="open"><div class="art"></div><b></b><small></small><span class="desc"></span></button>'
      + '<button class="more"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>';
    const [open, more] = li.children, [box, name, stats, desc] = open.children;
    nameOf(name, pl);
    stats.textContent = plStats(pl);
    desc.textContent = pl.note || '';
    desc.hidden = !pl.note;
    box.style.setProperty('--h', hue(pl.name));
    if (plArtSeen.has(pl)) paintArt(box, plArtSeen.get(pl));
    cardArt.add(box, async () => paintArt(box, await plArt(pl)));
    open.onclick = () => {
      if (picking) { if (pl.rules) return toast('Smart playlists can’t be merged.'); picking.has(pl) ? picking.delete(pl) : picking.add(pl); return paintPicking(); }
      closeSheet($('plSheet')); $('warn').hidden = true; showPl(pl);
    };
    more.setAttribute('aria-label', 'About ' + pl.name);
    more.onclick = () => openInfo(pl);
    ul.appendChild(li);
  }
  paintPicking();
}

function paintPicking() {
  const on = !!picking, n = picking ? picking.size : 0;
  $('plSheet').classList.toggle('picking', on);
  $('plHead').textContent = !on ? 'Playlists' : n ? plural(n, 'playlist') + ' picked' : 'Pick playlists';
  $('plNew').hidden = $('plDone').hidden = on;
  $('plPick').hidden = on || lists.length < 2;
  $('plMerge').hidden = $('plCancel').hidden = $('plPickNote').hidden = !on;
  $('plMerge').disabled = n < 2;
  $('plMerge').textContent = n >= 2 ? 'Merge ' + n : 'Merge';
  [...$('plAll').children].forEach((li, i) => {
    li.classList.toggle('sel', !!picking?.has(lists[i]));
    li.firstChild.setAttribute('aria-pressed', on ? !!picking.has(lists[i]) : 'false');
  });
}
$('plPick').onclick = () => { picking = new Set(); paintPicking(); };
$('plCancel').onclick = () => { picking = null; paintPicking(); };
$('plMerge').onclick = () => mergePls(lists.filter(p => picking?.has(p)));

// Puts the songs of several playlists into the first of them (in order, each song once) and removes the
// others. No song is deleted: they're all in the merged playlist.
function mergePls(pls) {
  if (pls.length < 2) return;
  const [into, ...rest] = pls, n = new Set(pls.flatMap(p => p.tracks)).size;
  if (!confirm(`Put ${pls.length} playlists together as “${into.name}”, with ${plural(n, 'song')}? `
    + `The other ${plural(rest.length, 'playlist')} go away; no songs are deleted.`)) return;
  const { items } = gather(rest.flatMap(p => p.tracks), into.name, into);
  for (const p of rest) lists.splice(lists.indexOf(p), 1);
  if (rest.includes(playing)) playing = into;
  picking = null;
  // After any saving under way, so that playlists still being saved have their ids.
  saving.then(() => db.del('playlists', rest.map(p => p.id).filter(id => id > 0))).catch(() => {});
  persist(into, items, `Merged ${pls.length} playlists into “${into.name}”.`);
  closeSheet($('plSheet'));
  $('warn').hidden = true;
  showPl(into);
  remember(true);
  openInfo(into);
}

// "12 songs · 48 min"; the time once every song's length is known.
function plStats(pl) {
  const secs = pl.tracks.reduce((s, t) => s + (t.dur || 0), 0);
  return plural(pl.tracks.length, 'song') + (secs && pl.tracks.every(t => t.dur) ? ' · ' + hours(secs) : '');
}
const hours = s => {
  const m = Math.round(s / 60);
  return m < 60 ? Math.max(1, m) + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + m % 60 + ' min' : '');
};

// ---------- a playlist's About sheet ----------
// Its name and a description you write, with Play, Shuffle, Export and Delete.
let infoPl = null, noteTimer = 0;
function openInfo(pl) {
  infoPl = pl;
  $('infoName').value = pl.name;
  $('infoNote').value = pl.note || '';
  $('infoStats').textContent = plStats(pl) + ' · ' + size(plBytes(pl)) + (pl.rules ? ' · smart playlist' : '');
  $('infoRules').hidden = !pl.rules;
  $('infoEnergy').hidden = !!pl.rules;  // a smart playlist's order comes from its rules (sort: Energy curve)
  const box = $('infoArt');
  box.style.setProperty('--h', hue(pl.name));
  paintArt(box, plArtSeen.get(pl) || []);
  plArt(pl).then(urls => { if (infoPl === pl) paintArt(box, urls); });
  openSheet('infoSheet');
}

// Keeps what's typed; the name only if it isn't blank.
function saveInfo() {
  clearTimeout(noteTimer);
  const pl = infoPl;
  if (!pl) return;
  const name = $('infoName').value.trim(), note = $('infoNote').value.trim();
  if ((!name || name === pl.name) && note === (pl.note || '')) return;
  if (name) pl.name = name;
  pl.note = note;
  savePl(pl); renderTabs(); renderBar(); session();
  if (!$('plSheet').hidden) renderAll();
}
$('infoName').onchange = saveInfo;
$('infoName').onkeydown = e => { if (e.key === 'Enter') e.target.blur(); };
$('infoNote').oninput = () => { clearTimeout(noteTimer); noteTimer = setTimeout(saveInfo, 700); };
$('infoPlay').onclick = () => playPl(infoPl, false);
$('infoShuf').onclick = () => playPl(infoPl, true);
$('infoExport').onclick = () => exportPl(infoPl);
$('infoDelete').onclick = async () => {
  saveInfo();
  if (!await deletePl(infoPl)) return;
  infoPl = null;
  closeSheet($('infoSheet'));
  if (!$('plSheet').hidden) renderAll();
};
$('plinfo').onclick = () => openInfo(view);
$('plnote').onclick = () => openInfo(view);
$('plnote').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openInfo(view); } };

// Plays a playlist from the top, or shuffled from a random song.
function playPl(pl, mix) {
  for (const id of ['infoSheet', 'plSheet']) if (!$(id).hidden) closeSheet($(id));
  $('warn').hidden = true;
  if (view !== pl) showPl(pl);
  if (shuffle !== mix) { shuffle = mix; store.set('shuffle', shuffle); paintShuffle(); }
  const go = () => {
    const songs = pl.tracks.filter(t => t.blob);
    if (!songs.length) return toast(pl.tracks.length ? "This playlist's songs are missing from this device." : 'This playlist has no songs yet.');
    tapTrack(pl, mix ? songs[Math.random() * songs.length | 0] : songs[0]);
  };
  pl.tracks.some(t => t.blob) ? go() : blobs(pl).then(go);
}

function renderBar() {
  $('empty').hidden = !!lists.length;
  $('plbar').hidden = !view;
  $('czoom').hidden = !view || !coverView || editing;
  $('plnote').hidden = !view?.note;
  if (view) nameOf($('mainTitle'), view); else $('mainTitle').textContent = '';  // stands in for the tabs when the playlists pane is open
  if (!view) return;
  $('plnote').textContent = view.note;
  const n = view.tracks.length, unsaved = view.temp || view.tracks.some(t => t.temp);
  $('plinfo').textContent = `${n} track${n === 1 ? '' : 's'} · ${size(plBytes(view))}` + (unsaved ? ' · not saved yet' : '');
  $('viewSeg').hidden = editing;
  $('viewList').setAttribute('aria-pressed', !coverView);
  $('viewCovers').setAttribute('aria-pressed', coverView);
  $('plAdd').hidden = editing || !!view.rules;
  $('plEdit').hidden = !!view.rules && !editing;  // a smart playlist's songs come from its rules
  $('plRename').hidden = $('plDelete').hidden = !editing;  // Export stays: it's not an edit
  $('plEdit').textContent = editing ? 'Done' : 'Edit';
  $('plEdit').classList.toggle('act', editing);
}
const plBytes = pl => pl.tracks.reduce((s, t) => s + (t.size || 0), 0);

let coverView = store.get('covers', false);  // songs as a grid of covers instead of a list

function renderList() {
  list.textContent = '';
  songArt.clear(); sharpArt.clear();
  list.classList.toggle('covers', coverView);
  paintBkBar();
  if (!view) return;
  view.tracks.forEach((t, i) => {
    const li = document.createElement('li');
    if (coverView) {
      li.innerHTML = '<div class="art"></div><span class="t"></span><span class="s"><span class="ar"></span><button class="v"></button></span><small class="i"></small>';
      showArt(li.firstChild, t);
      paintNames(li, t);
      if (showInfo && !infoOK(t)) songArt.add(li, () => detailsOf(t).then(() => paintNames(li, t)));
    } else songRow(li, t, i, songArt);
    const v = li.querySelector('.v');
    paintVibe(v, t);
    v.onclick = e => { e.stopPropagation(); openVibe(t); };
    // Long press on Android, right-click elsewhere.
    li.oncontextmenu = e => { e.preventDefault(); openVibe(t); };
    if (!playable(t)) li.classList.add('bad');
    if (editing) {
      const x = document.createElement('button');
      x.className = 'rm'; x.textContent = coverView ? '×' : 'Remove';
      x.setAttribute('aria-label', 'Remove ' + (t.title || clean(t.name)));
      x.onclick = e => { e.stopPropagation(); removeTrack(view, t); };
      li.appendChild(x);
    } else draggable(li, t, view, 'main');
    li.onclick = () => { if (!editing) tapTrack(view, t, 'main'); };
    list.appendChild(li);
  });
  if (coverView) sharpen();
  bkApply();
  if (!view.tracks.length) {
    const li = document.createElement('li');
    li.className = 'none'; li.textContent = 'No tracks. Tap Add to put some in.';
    list.appendChild(li);
  }
  paintList();
}

function paintList() {
  const t = current();
  [...list.children].forEach((li, i) => li.classList.toggle('on', view === playing && view.tracks[i] === t));
  if (bkf.key === 'fit') bkApply();
  paintSide();
}

// In the covers view: the title and artist from the song's tags once it's been read, its file name till then.
// With song details on, the album, format and bitrate under them.
function paintNames(li, t) {
  li.querySelector('.t').textContent = t.title || t.info?.title || clean(t.name);
  li.querySelector('.ar').textContent = t.artist || t.info?.artist || '';
  li.querySelector('.i').textContent = [bkShown() && bkText(t), showInfo && t.info?.album, showInfo && audioLine(t.info)].filter(Boolean).join(' · ');
}

// A song's row in a list: its number and file name. With song details on, the title from its tags instead,
// and a line under it of artist, album, format and bitrate, read once the row scrolls into view (`jobs`).
function songRow(li, t, i, jobs) {
  li.innerHTML = '<span class="n"></span><span class="tx"><span class="t"></span><small class="i"></small></span><button class="bk" tabindex="-1"></button><button class="v"></button>';
  li.firstChild.textContent = i + 1;
  li.querySelector('.bk').onclick = e => { e.stopPropagation(); openVibe(t); };
  paintRow(li, t);
  if (showInfo && !infoOK(t)) jobs.add(li, () => detailsOf(t).then(() => paintRow(li, t)));
}
function paintRow(li, t) {
  li.querySelector('.t').textContent = showInfo ? t.title || t.info?.title || clean(t.name) : clean(t.name);
  li.querySelector('.i').textContent = showInfo ? infoLine(t) : '';
  const bk = li.querySelector('.bk');
  bk.textContent = bkShown() ? bkText(t) : '';
  bk.classList.toggle('set', !!(t.myBpm || t.myKey));
  bk.setAttribute('aria-label', 'Tempo and key: ' + (bkText(t) || 'not known yet') + ', change');
}

function setCoverView(on) {
  if (on === coverView) return;
  // Keep the same songs in view across the switch.
  const top = list.getBoundingClientRect().top;
  const first = [...list.children].findIndex(li => li.getBoundingClientRect().bottom > top + 1);
  coverView = on; store.set('covers', on);
  renderBar(); renderList();
  if (first > 0) list.children[first]?.scrollIntoView({ block: 'start' });
  else list.scrollTop = 0;
}
$('viewList').onclick = () => setCoverView(false);
$('viewCovers').onclick = () => setCoverView(true);

// How big the covers are in the covers view: the narrowest a tile may be (CSS pixels); the grid fits as many
// across as it can. The slider, Ctrl+wheel (or a trackpad pinch) and a two-finger pinch change it. Per device.
const TILE = { min: 70, max: 360, base: 140 };
let tileW = Math.min(TILE.max, Math.max(TILE.min, +store.get('coverSize', TILE.base) || TILE.base)), tileSave = 0;
function setTile(px, save = true) {
  px = Math.round(Math.min(TILE.max, Math.max(TILE.min, px)));
  if (px !== tileW) keepPlace(() => { tileW = px; list.style.setProperty('--tile', px + 'px'); });
  $('czSize').value = px;
  clearTimeout(tileSave);
  if (save) { store.set('coverSize', px); sharpen(); }
  else tileSave = setTimeout(() => setTile(tileW), 400);  // once the wheel or fingers stop
}
// Runs fn (which changes how the list is laid out) without moving the song at the top of the view.
function keepPlace(fn) {
  const top = list.getBoundingClientRect().top;
  const li = [...list.children].find(el => el.getBoundingClientRect().bottom > top + 1), was = li?.getBoundingClientRect().top;
  fn();
  if (li && list.scrollTop > 0) list.scrollTop += li.getBoundingClientRect().top - was;
}
list.style.setProperty('--tile', tileW + 'px');
$('czSize').value = tileW;
$('czSize').oninput = e => setTile(+e.target.value, false);
$('czSize').onchange = e => setTile(+e.target.value);
$('czOut').onclick = () => setTile(tileW / 1.25);
$('czIn').onclick = () => setTile(tileW * 1.25);
list.addEventListener('wheel', e => {
  if (!coverView || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();  // instead of zooming the whole page
  setTile(tileW * Math.exp(-e.deltaY / (e.deltaMode ? 8 : 300)), false);
}, { passive: false });
let pinch = null;
const fingers = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
list.addEventListener('touchstart', e => {
  if (coverView && e.touches.length === 2) pinch = { d: fingers(e.touches), px: tileW };
}, { passive: true });
list.addEventListener('touchmove', e => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();  // instead of zooming the whole page
  setTile(pinch.px * fingers(e.touches) / pinch.d, false);
}, { passive: false });
const pinchEnd = e => { if (pinch && e.touches.length < 2) { pinch = null; setTile(tileW); } };
list.addEventListener('touchend', pinchEnd);
list.addEventListener('touchcancel', pinchEnd);
list.addEventListener('gesturestart', e => { if (coverView) e.preventDefault(); });  // Safari's own pinch

// Big tiles get a sharper cover than the stored one (ART pixels), made from the song's picture as each comes
// into view. Those are kept in memory only, the last SHARP_KEEP of them, so storage stays as small as it was.
const SHARP_KEEP = 80;
const sharpUrl = new Map();  // track → { url, n }, oldest first
const sharpArt = lazy(list);
const tilePx = () => (list.querySelector('.art')?.getBoundingClientRect().width || tileW) * (devicePixelRatio || 1);
const sharpSize = () => Math.min(1200, Math.ceil(tilePx() / 200) * 200);
function sharpen() {
  if (!coverView || !view || tilePx() <= ART * 1.15) return;
  const n = sharpSize();
  [...list.children].forEach((li, i) => {
    const box = li.querySelector('.art'), t = view.tracks[i];
    if (box && t && !(box.dataset.sharp >= n)) sharpArt.add(box, () => sharpen1(box, t, n));
  });
}
let sharpLater = 0;
addEventListener('resize', () => { clearTimeout(sharpLater); sharpLater = setTimeout(sharpen, 300); });
async function sharpen1(box, t, n) {
  let got = sharpUrl.get(t);
  if (!got || got.n < n) {
    if (t.art === false || !window.Vibe?.cover) return;
    const blob = t.blob || await db.file('t' + t.id).catch(() => null);
    const pic = blob && await Vibe.cover(blob).catch(() => null);
    if (!pic) return;
    const img = await shrink(pic, n).catch(() => null);
    if (!img) return;
    if (got) URL.revokeObjectURL(got.url);
    got = { url: URL.createObjectURL(img), n };
  }
  sharpUrl.delete(t); sharpUrl.set(t, got);  // now the newest
  for (const [old, o] of sharpUrl) {
    if (sharpUrl.size <= SHARP_KEEP) break;
    URL.revokeObjectURL(o.url); sharpUrl.delete(old);
  }
  if (box.isConnected) { box.dataset.sharp = got.n; paintArt(box, [got.url]); }
}

// ---------- covers ----------
// A song's cover is read from its file the first time it's on screen, shrunk to a small JPEG and stored
// ('c<id>'), so a grid of hundreds stays light and opens quickly next time. t.art says whether it has one.
const ART = 384;            // pixels across
const artUrl = new Map();   // track → object URL of its cover, '' for none
const artKey = new Map();   // track → its shrunk cover's size, which tells one album's identical covers apart
const artJob = new Map();   // track → the read in progress

function artFor(t) {
  if (artUrl.has(t)) return Promise.resolve(artUrl.get(t));
  if (!artJob.has(t)) artJob.set(t, readArt(t).catch(() => null).then(img => {
    artJob.delete(t);
    if (img === null) return '';  // couldn't read the song; try again another time
    const url = img ? URL.createObjectURL(img) : '';
    artUrl.set(t, url);
    if (img) artKey.set(t, img.size);
    return url;
  }));
  return artJob.get(t);
}

// The shrunk cover, false if the song has none, or null if the song can't be read right now.
async function readArt(t) {
  if (t.art && !t.temp) { const img = await db.file('c' + t.id).catch(() => null); if (img) return img; }
  if (t.art === false) return false;
  const blob = t.blob || await db.file('t' + t.id).catch(() => null);
  if (!blob || !window.Vibe?.cover) return null;
  const pic = await Vibe.cover(blob);
  const img = pic ? await shrink(pic).catch(() => false) : false;
  if (!t.temp && library().includes(t)) {
    t.art = !!img;
    if (img) await db.save('c' + t.id, img).catch(() => {});
    db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
  }
  return img;
}

// A square JPEG of the middle of the picture, at most `most` pixels across.
async function shrink(pic, most = ART) {
  if (!window.createImageBitmap) return pic;
  const bmp = await createImageBitmap(pic), side = Math.min(bmp.width, bmp.height), n = Math.min(most, side);
  const c = document.createElement('canvas'), g = c.getContext('2d');
  c.width = c.height = n;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, n, n);
  bmp.close?.();
  return new Promise((ok, bad) => c.toBlob(b => b ? ok(b) : bad(new Error('encode')), 'image/jpeg', 0.82));
}

// Up to four different covers from the start of a playlist (fewer if its songs share one).
const plArtSeen = new Map();  // playlist → the covers it showed last, to draw straight away next time
async function plArt(pl) {
  const urls = [], keys = new Set();
  for (const t of pl.tracks.slice(0, 12)) {
    const url = await artFor(t);
    if (url && !keys.has(artKey.get(t))) { keys.add(artKey.get(t)); urls.push(url); if (urls.length === 4) break; }
  }
  plArtSeen.set(pl, urls);
  return urls;
}

// Fills a cover box: one picture, four in a square, or (with none) a tinted square with a note.
function paintArt(box, urls) {
  const show = urls.length >= 4 ? urls.slice(0, 4) : urls.slice(0, 1).filter(Boolean);
  const imgs = box.querySelectorAll('img');
  box.classList.toggle('none', !show.length);
  box.classList.toggle('four', show.length === 4);
  if (imgs.length === show.length && show.every((u, i) => imgs[i].src === u)) return;
  box.textContent = '';
  for (const url of show) { const img = new Image(); img.alt = ''; img.decoding = 'async'; img.src = url; box.appendChild(img); }
}

// A song's cover box, drawn now if its cover is known, else once it scrolls into view.
function showArt(box, t) {
  box.style.setProperty('--h', hue(t.artist || t.title || t.name));
  if (artUrl.has(t)) paintArt(box, [artUrl.get(t)]);
  else songArt.add(box, async () => { const url = await artFor(t); if (!box.dataset.sharp) paintArt(box, [url]); });
}

// The same colour for the same name, for boxes with no cover.
const hue = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) | 0; return Math.abs(h) % 360; };

// Runs a job for each element once it scrolls near view in root, one job at a time, so only what's
// looked at gets read. clear() drops the jobs of a list that's been drawn again.
function lazy(root) {
  const jobs = new Map(), want = new Set();
  let busy = false;
  const io = window.IntersectionObserver && new IntersectionObserver(es => {
    for (const e of es) e.isIntersecting ? want.add(e.target) : want.delete(e.target);
    pump();
  }, { root, rootMargin: '300px 0px' });
  async function pump() {
    if (busy) return;
    busy = true;
    for (let el; (el = want.values().next().value);) {
      want.delete(el); if (io) io.unobserve(el);
      const job = jobs.get(el);
      jobs.delete(el);
      if (job && el.isConnected) await job().catch(() => {});
    }
    busy = false;
  }
  return {
    add(el, job) { jobs.set(el, job); if (io) io.observe(el); else { want.add(el); pump(); } },
    clear() { if (io) io.disconnect(); jobs.clear(); want.clear(); },
  };
}
const songArt = lazy(list), cardArt = lazy($('plSheet').querySelector('.panel'));

// ---------- sorting by genre and vibe ----------
// Each song is read once, in the background: its genre from its tags, its vibe from how it sounds (vibe.js).
const SORTED = 3;  // bump when vibe.js measures differently, so every song is read again (2: tempo refined, key, tags' key;
                   // 3: tempo from three bands and the genre, key without overtones, how sure both are: f.bc, f.kc)
let sortRun = null, sortPaint = 0;
function sortSongs() {
  if (!window.Vibe || sortRun) return;
  sortRun = (async () => {
    const tried = new Set();
    // the songs playing (and on the decks) first, so their tempo and key are known soonest
    const due = x => x && x.sorted !== SORTED && !tried.has(x);
    for (let t; (t = [current(), ...decks.map(d => d.t)].find(x => due(x) && library().includes(x)) || library().find(due));) {
      tried.add(t);
      const blob = t.blob || await db.file('t' + t.id).catch(() => null);
      if (!blob) continue;
      Object.assign(t, await Vibe.read(blob, { name: t.name, path: t.path, dur: t.dur || await duration(blob) }), { sorted: SORTED });
      t.vibe = vibeOf(t);
      if (!t.temp && library().includes(t)) await db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
      clearTimeout(sortPaint); sortPaint = setTimeout(paintSort, 300);
      await new Promise(r => setTimeout(r, 50));  // room for taps between songs
    }
  })().finally(() => { sortRun = null; paintSort(); });
}

function paintSort() {
  if (view) [...list.children].forEach((li, i) => {
    const v = li.querySelector('.v'), t = view.tracks[i];
    if (v && t) { paintVibe(v, t); coverView ? paintNames(li, t) : paintRow(li, t); }
  });
  bkApply();
  if (!$('mixSheet').hidden) renderMix();
  if (djOn) djPaint();
  if (mode('two') && sidePl) [...$('sideList').children].forEach((li, i) => {
    const v = li.querySelector('.v'), t = sidePl.tracks[i];
    if (v && t) { paintVibe(v, t); paintRow(li, t); }
  });
  if (mode('lists')) [...$('sidePls').children].forEach((li, i) => { if (lists[i]) li.querySelector('small').textContent = plStats(lists[i]); });
  paintNowMeta();
  if (!$('sortSheet').hidden) renderSort();
  if (!$('energySheet').hidden) renderEnergy();
  srchDirty(); smartSoon();
}

// A track's vibe label, which opens the vibe sheet. Hand-picked vibes show brighter.
function paintVibe(b, t) {
  b.textContent = t.vibe || (t.sorted ? 'Set vibe' : '');
  b.hidden = !b.textContent;
  b.classList.toggle('set', !!t.myVibe);
  b.setAttribute('aria-label', (t.vibe ? 'Vibe: ' + t.vibe : 'Set vibe') + ', change');
}

// The vibe sheet for one song: tap a vibe to set it by hand, tap it again (or tap the guess) to go back
// to the guess.
let vibeSong = null;
function openVibe(t) { vibeSong = t; renderVibe(); paintStars(); openSheet('vibeSheet'); }

function renderVibe() {
  const t = vibeSong, guess = window.Vibe?.classify(t) || '';
  $('vibeTitle').textContent = t.title || clean(t.name);
  $('vibeInfo').textContent = [t.artist, t.genre].filter(Boolean).join(' · ');
  paintBkEdit(t);
  const host = $('vibeChips');
  host.textContent = '';
  for (const v of window.Vibe?.VIBES || []) {
    const b = document.createElement('button');
    b.className = 'chip' + (t.vibe === v ? ' act' : '');
    b.textContent = v;
    b.setAttribute('aria-pressed', t.vibe === v);
    b.onclick = () => setVibe(t, t.myVibe === v || v === guess ? '' : v);
    host.appendChild(b);
  }
  $('vibeNote').textContent = t.myVibe
    ? `You picked ${t.myVibe}. ` + (guess ? `The guess was ${guess}; tap it to go back.` : 'Tap it again to clear it.')
    : guess ? 'Guessed from how it sounds. Tap another vibe if it’s wrong.'
    : t.sorted ? "Couldn't tell from this song. Pick one." : 'Not listened to yet. You can pick one now.';
  // A playlist named after the vibe (e.g. from "A playlist for each vibe") that doesn't have the song yet.
  const pl = t.vibe && lists.find(p => p.name === t.vibe && !p.rules), add = $('vibeAdd');
  add.hidden = !pl || pl.tracks.includes(t);
  if (!add.hidden) {
    add.textContent = `Add it to “${pl.name}”`;
    add.onclick = () => { const g = gather([t], pl.name, pl); persist(pl, g.items, `Added to “${pl.name}”.`); renderVibe(); };
  }
}

function setVibe(t, v) {
  t.myVibe = v || undefined;
  t.vibe = vibeOf(t);
  if (!t.temp && library().includes(t)) db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
  renderVibe(); paintSort();
}

// The sheet: tap vibes and genres (several in a group means any of them), then make a playlist of the
// songs that fit. Making one again with the same name adds the songs it doesn't have yet.
const pickedVibes = new Set(), pickedGenres = new Set();
const genreOf = t => t.genre || 'No genre';
const sortedSongs = () => library().filter(t => t.sorted || t.myVibe);
const fits = (t, vibes, genres) => (!vibes.size || vibes.has(t.vibe)) && (!genres.size || genres.has(genreOf(t)));
const sortName = () => [[...pickedVibes].join(' & '), [...pickedGenres].join(' & ')].filter(Boolean).join(' · ').slice(0, 40);
const plural = (n, word, many) => n + ' ' + (n === 1 ? word : many || word + 's');
function tally(songs, key) {
  const m = new Map();
  for (const t of songs) { const k = key(t); if (k) m.set(k, (m.get(k) || 0) + 1); }
  return m;
}

function openSort() { renderSort(); openSheet('sortSheet'); sortSongs(); }

function renderSort() {
  const all = library(), songs = sortedSongs(), left = all.filter(t => t.sorted !== SORTED).length;
  $('sortNote').textContent = left
    ? `Listening to your songs: ${all.length - left} of ${all.length} sorted so far. The rest join in as they're done.`
    : "Genres come from the songs' tags, vibes from how they sound (tap a song's vibe in the list to change it). Tap one or more, then make a playlist.";
  const vibesAll = tally(songs, t => t.vibe), genresAll = tally(songs, genreOf);
  const vibes = (window.Vibe?.VIBES || []).filter(v => vibesAll.has(v));
  const genres = [...genresAll.keys()].sort((a, b) =>
    (a === 'No genre') - (b === 'No genre') || genresAll.get(b) - genresAll.get(a) || a.localeCompare(b));
  for (const v of pickedVibes) if (!vibes.includes(v)) pickedVibes.delete(v);
  for (const g of pickedGenres) if (!genres.includes(g)) pickedGenres.delete(g);
  // Each chip counts the songs it would add, given what's picked in the other group.
  chipRow($('sortVibes'), vibes, tally(songs.filter(t => fits(t, new Set(), pickedGenres)), t => t.vibe), pickedVibes);
  chipRow($('sortGenres'), genres, tally(songs.filter(t => fits(t, pickedVibes, new Set())), genreOf), pickedGenres);
  $('sortNoTags').hidden = !songs.length || genres.some(g => g !== 'No genre');

  const name = sortName(), match = songs.filter(t => fits(t, pickedVibes, pickedGenres));
  const same = lists.find(p => p.name === name), fresh = same ? match.filter(t => !same.tracks.includes(t)) : match;
  const mk = $('sortMake');
  mk.disabled = !name || !fresh.length;
  mk.textContent = !name ? 'Tap a vibe or genre' : !match.length ? 'No songs fit that'
    : !same ? `Make “${name}” · ${plural(match.length, 'song')}`
    : fresh.length ? `Add ${plural(fresh.length, 'song')} to “${name}”` : `“${name}” has them all`;
  $('sortEachV').hidden = !vibes.length;
  $('sortEachG').hidden = !genres.some(g => g !== 'No genre');
}

function chipRow(host, names, counts, picked) {
  host.textContent = '';
  if (!names.length) host.innerHTML = '<span class="note">None yet.</span>';
  for (const name of names) {
    const b = document.createElement('button'), n = counts.get(name) || 0;
    b.className = 'chip' + (picked.has(name) ? ' act' : n ? '' : ' zero');
    b.innerHTML = '<span></span> <small></small>';
    b.firstChild.textContent = name; b.lastChild.textContent = n;
    b.setAttribute('aria-pressed', picked.has(name));
    b.onclick = () => { picked.has(name) ? picked.delete(name) : picked.add(name); renderSort(); };
    host.appendChild(b);
  }
}

$('sortMake').onclick = () => {
  const name = sortName(), songs = sortedSongs().filter(t => fits(t, pickedVibes, pickedGenres));
  const { pl, items, isNew } = gather(songs, name, lists.find(p => p.name === name));
  closeSheet($('sortSheet'));
  showPl(pl);
  if (items.length) persist(pl, items, isNew ? `Made “${pl.name}” with ${plural(items.length, 'song')}.` : `Added ${plural(items.length, 'song')} to “${pl.name}”.`);
};

// A playlist named after each vibe or genre; ones that exist get their new songs.
function sortEach(key, names, what) {
  const songs = sortedSongs(), made = [];
  for (const name of names) {
    const g = gather(songs.filter(t => key(t) === name), name, lists.find(p => p.name === name));
    if (g.items.length) made.push(g);
  }
  closeSheet($('sortSheet'));
  if (!made.length) return toast(`Your playlists by ${what} are up to date.`);
  const n = made.filter(g => g.isNew).length, said = [n && 'made ' + plural(n, 'playlist'), made.length > n && 'updated ' + (made.length - n)];
  showPl(made[0].pl);
  made.forEach((g, i) => persist(g.pl, g.items, i < made.length - 1 ? '' : `By ${what}: ${said.filter(Boolean).join(', ')}.`));
}
$('sortEachV').onclick = () => sortEach(t => t.vibe, Vibe.VIBES.filter(v => sortedSongs().some(t => t.vibe === v)), 'vibe');
$('sortEachG').onclick = () => sortEach(t => t.genre, [...tally(sortedSongs(), t => t.genre).keys()], 'genre');

// ---------- tempo and key ----------
// Each song's tempo (BPM) and key, kept as a Camelot code ('8A' = A minor, '8B' = C major; see vibe.js): from its
// tags if it has them, else heard while it was sorted (t.bpm, t.key), unless set by hand in the vibe sheet
// (t.myBpm, t.myKey, which win). Shown next to each song (Settings › Show tempo and key, or while the BPM bar is
// open), and used by the BPM bar (filter and sort the playlist) and by "Mixes well next" (renderMix).
const bpmOf = t => t?.myBpm || t?.bpm || t?.f?.bpm || 0;
const keyOf = t => t?.myKey || t?.key || t?.f?.key || '';
const CAMELOT = Array.from({ length: 24 }, (_, i) => (i >> 1) + 1 + (i & 1 ? 'B' : 'A'));
const keyLabel = k => k ? k + ' · ' + (window.Vibe?.keyName(k) || '') : '';
// Heard (not tagged or set by hand) and vibe.js wasn't sure (f.bc / f.kc under 0.5: about one in three of those is
// off, often by half or double, or a neighbour on the wheel): shown with a "~" in front. what: 'b' tempo, 'k' key.
const unsure = (t, what) => !(what === 'b' ? t?.myBpm : t?.myKey) && !(t?.tagged || '').includes(what) && t?.f?.[what + 'c'] < 0.5;
const bkText = t => [bpmOf(t) && (unsure(t, 'b') ? '~' : '') + Math.round(bpmOf(t)), keyOf(t) && (unsure(t, 'k') ? '~' : '') + keyOf(t)].filter(Boolean).join(' · ');
let showBk = store.get('bk', false);
const bkf = { open: false, lo: 0, hi: 0, key: '', ...store.get('bkf', {}) };  // the BPM bar (store 'bkf')
const bkShown = () => showBk || bkf.open;
const saveTrack = t => { if (!t.temp && library().includes(t)) db.put('tracks', { id: t.id, ...record(t) }).catch(() => {}); };

// The key picker's options: '' (any / unknown), then the 24 keys round the wheel.
function keyOptions(sel, first, extra = []) {
  sel.textContent = '';
  for (const [v, txt] of [['', first], ...extra, ...CAMELOT.map(k => [k, keyLabel(k)])]) sel.add(new Option(txt, v));
}
keyOptions($('bkKey'), 'Any', [['fit', 'Fits the song playing']]);
keyOptions($('vbKey'), 'Not known');

// Does t pass the BPM bar's filter? With "Fits the song playing" its key must be the same, next to it on the
// wheel, or its relative (see keyStep).
const bkActive = () => bkf.open && !!(bkf.lo || bkf.hi || bkf.key);
function bkPass(t) {
  const b = bpmOf(t), k = keyOf(t);
  if ((bkf.lo || bkf.hi) && !b) return false;
  if (bkf.lo && b < bkf.lo - 0.05 || bkf.hi && b > bkf.hi + 0.05) return false;
  if (bkf.key === 'fit') { const r = keyOf(current()); return !r || keyStep(r, k) <= 1; }
  return !bkf.key || k === bkf.key;
}
// What a playlist queues from: with the bar filtering the playlist on screen, only the songs it shows (and t).
const queueSrc = (pl, t) => pl === view && bkActive() ? pl.tracks.filter(x => x === t || bkPass(x)) : [...pl.tracks];

// Hides the rows the filter leaves out (the rows stay, so row i is still view.tracks[i]).
function bkApply() {
  if (!view) return;
  const on = bkActive();
  let n = 0;
  [...list.children].forEach((li, i) => {
    const t = view.tracks[i];
    if (!t) return;
    const ok = !on || bkPass(t);
    li.hidden = !ok; n += ok;
  });
  $('bkCount').textContent = on ? `${n} of ${plural(view.tracks.length, 'song')}` : '';
  $('bkClear').hidden = !on;
}

function paintBkBar() {
  const b = $('bkBar');
  b.hidden = !bkf.open || !view;
  $('plBk').setAttribute('aria-pressed', bkf.open);
  $('plBk').classList.toggle('act', bkf.open);
  $('bkLo').value = bkf.lo || ''; $('bkHi').value = bkf.hi || '';
  $('bkKey').value = bkf.key;
  $('bkUndo').hidden = !bkUndo || bkUndo.pl !== view;
}
function setBk(patch) {
  Object.assign(bkf, patch);
  store.set('bkf', { open: bkf.open, lo: bkf.lo, hi: bkf.hi, key: bkf.key });
  paintBkBar(); bkApply();
}
$('plBk').onclick = () => {
  setBk({ open: !bkf.open });
  renderList(); if (mode('two')) renderSideTwo();  // the rows show tempo and key while it's open
  if (bkf.open) sortSongs();
};
const num = el => { const v = parseFloat(String(el.value).replace(',', '.')); return v > 0 ? v : 0; };
$('bkLo').oninput = () => setBk({ lo: num($('bkLo')) });
$('bkHi').oninput = () => setBk({ hi: num($('bkHi')) });
$('bkKey').onchange = () => setBk({ key: $('bkKey').value });
$('bkClear').onclick = () => setBk({ lo: 0, hi: 0, key: '' });

// Orders the playlist on screen by tempo (slowest first, unknown last) or round the Camelot wheel (1A, 1B, 2A…,
// then by tempo). It's saved like a drag; Undo puts back the order it had before you sorted it.
let bkUndo = null;
function bkSort(by) {
  const pl = view;
  if (!pl || pl.tracks.length < 2) return;
  if (bkUndo?.pl !== pl) bkUndo = { pl, tracks: [...pl.tracks] };  // Undo goes back to before the first sort
  const kv = t => { const k = keyOf(t); return k ? parseInt(k) * 2 + (k.endsWith('B') ? 1 : 0) : 1e9; };
  const bv = t => bpmOf(t) || 1e9;
  pl.tracks.sort(by === 'key' ? (x, y) => kv(x) - kv(y) || bv(x) - bv(y) : (x, y) => bv(x) - bv(y) || kv(x) - kv(y));
  bkReorder(pl);
  toast(by === 'key' ? 'Sorted by key, round the Camelot wheel.' : 'Sorted by tempo, slowest first.');
}
function bkReorder(pl) {
  savePl(pl);
  if (playing === pl && !shuffle && !djOn) { const c = order[pos]; order = queueSrc(pl, c); pos = order.indexOf(c); mixLook(); }
  renderList(); paintBkBar();
  if (mode('two')) renderSideTwo();
}
$('bkSortB').onclick = () => bkSort('bpm');
$('bkSortK').onclick = () => bkSort('key');
$('bkUndo').onclick = () => {
  const u = bkUndo;
  if (!u || !lists.includes(u.pl)) return;
  u.pl.tracks = u.tracks.filter(t => u.pl.tracks.includes(t)).concat(u.pl.tracks.filter(t => !u.tracks.includes(t)));
  bkUndo = null; bkReorder(u.pl); toast('Back to the order it had.');
};

// The vibe sheet's tempo and key fields. A value typed, halved, doubled or tapped is yours (myBpm / myKey) unless
// it's what the file or the listening said anyway; "Back to the file's values" clears both.
function paintBkEdit(t) {
  const auto = { bpm: t.bpm || t.f?.bpm || 0, key: t.key || t.f?.key || '' };
  if (document.activeElement !== $('vbBpm')) $('vbBpm').value = bpmOf(t) ? +bpmOf(t).toFixed(1) : '';
  $('vbKey').value = keyOf(t);
  const from = what => (t.tagged || '').includes(what) ? 'the file’s tags' : 'listening to it';
  const say = [];
  if (t.myBpm) say.push(`Tempo set by you${auto.bpm ? ` (${from('b')} said ${Math.round(auto.bpm)})` : ''}.`);
  else if (auto.bpm) say.push(`Tempo from ${from('b')}${unsure(t, 'b') ? ', not sure: it may be half or double' : ''}.`);
  if (t.myKey) say.push(`Key set by you${auto.key ? ` (${from('k')} said ${auto.key})` : ''}.`);
  else if (auto.key) say.push(`Key from ${from('k')}${unsure(t, 'k') ? ', not sure' : ''}.`);
  if (!t.sorted && !auto.bpm) say.push('Not listened to yet.');
  else if (!auto.bpm && !auto.key) say.push('Couldn’t tell from this song.');
  if (!t.myBpm && !t.myKey) say.push('Wrong? Tap “Tap” along with the beat, or ÷2 / ×2 if it’s half or double.');
  $('vbNote').textContent = say.join(' ');
  $('vbReset').hidden = !t.myBpm && !t.myKey;
  $('vbTap').textContent = taps.length > 1 && taps.t === t ? `Tap · ${taps.length}` : 'Tap';
  $('vbTap').classList.toggle('act', taps.length > 0 && taps.t === t);
}
function setBpmKey(t, { bpm, key }) {
  if (bpm !== undefined) {
    const auto = t.bpm || t.f?.bpm || 0;
    bpm = bpm >= 30 && bpm <= 300 ? Math.round(bpm * 10) / 10 : 0;
    t.myBpm = bpm && Math.abs(bpm - auto) >= 0.05 ? bpm : undefined;
  }
  if (key !== undefined) t.myKey = key && key !== (t.key || t.f?.key || '') ? key : undefined;
  saveTrack(t);
  if (vibeSong === t && !$('vibeSheet').hidden) paintBkEdit(t);
  paintSort();
}
$('vbBpm').onchange = () => setBpmKey(vibeSong, { bpm: num($('vbBpm')) });
$('vbHalf').onclick = () => bpmOf(vibeSong) && setBpmKey(vibeSong, { bpm: bpmOf(vibeSong) / 2 });
$('vbDouble').onclick = () => bpmOf(vibeSong) && setBpmKey(vibeSong, { bpm: bpmOf(vibeSong) * 2 });
$('vbKey').onchange = () => setBpmKey(vibeSong, { key: $('vbKey').value });
$('vbReset').onclick = () => { const t = vibeSong; t.myBpm = t.myKey = undefined; saveTrack(t); paintBkEdit(t); paintSort(); };
// Tap tempo: the average beat over the taps; a pause of over 2 s starts again. From the 4th tap on it's set.
const taps = [];
$('vbTap').onpointerdown = e => {
  e.preventDefault();
  const now = performance.now(), t = vibeSong;
  if (taps.t !== t || now - taps[taps.length - 1] > 2000) { taps.length = 0; taps.t = t; }
  taps.push(now);
  if (taps.length > 16) taps.shift();
  if (taps.length >= 4) setBpmKey(t, { bpm: 60000 * (taps.length - 1) / (now - taps[0]) });
  else paintBkEdit(t);
};
$('vbTap').onclick = e => e.preventDefault();  // keyboard: Enter/Space fire click only
$('vbTap').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('vbTap').onpointerdown(e); } };

// ---------- mixes well next ----------
// For the song playing (or a deck's song in DJ mode): the songs that mix into it well, by the Camelot rule —
// the same key, one step round the wheel (same letter), or its relative major/minor (same number) — and a tempo
// within MIX_BPM of it (or of half or double it). Ranked by how close both are. Tap Next to queue one after
// the song playing; in DJ mode, Load puts it on the other deck.
const MIX_BPM = 0.06;
// 0: the same key, 1: a neighbour or the relative key, 9: anything else; null if either isn't known.
function keyStep(r, k) {
  if (!r || !k) return null;
  const a = parseInt(r), b = parseInt(k), d = Math.min((a - b + 12) % 12, (b - a + 12) % 12), same = r.slice(-1) === k.slice(-1);
  return same && !d ? 0 : same && d === 1 || !same && !d ? 1 : 9;
}
// How u fits after a song at tempo B in key K: {score (lower is better), tempo, ratio, step}, or null.
function mixFit(B, K, u) {
  const b = bpmOf(u), k = keyOf(u);
  let tempo = null, ratio = 1;
  if (B) {
    if (!b) return null;
    for (const m of [1, 2, 0.5]) { const d = Math.abs(b * m / B - 1); if (tempo === null || d < tempo - 1e-9) { tempo = d; ratio = m; } }
    if (tempo > MIX_BPM) return null;
  }
  const step = keyStep(K, k);
  if (K && step !== 0 && step !== 1) return null;
  return { score: (step ?? 1) + (tempo ?? MIX_BPM / 2) / MIX_BPM + (ratio !== 1 ? 0.6 : 0), tempo, ratio, step, signed: B ? b * ratio / B - 1 : 0 };
}
const plOf = t => (playing?.tracks.includes(t) && playing) || (view?.tracks.includes(t) && view) || lists.find(p => p.tracks.includes(t)) || null;

let mixDeck = null;  // the deck the sheet is for (DJ mode), or null for the song playing
function openMix(d = null) { mixDeck = djOn ? d || deck() : null; renderMix(); openSheet('mixSheet'); sortSongs(); }
$('mixOpen').onclick = () => openMix();

function renderMix() {
  const d = mixDeck, r = d ? d.t : current(), host = $('mixList');
  host.textContent = '';
  if (!r) { $('mixFor').textContent = ''; $('mixNote').textContent = 'Play a song first.'; return; }
  const B = bpmOf(r) * (d ? d.rate || 1 : 1), K = keyOf(r), name = r.title || r.info?.title || clean(r.name);
  $('mixFor').textContent = `After “${name}”` + (B || K ? ` · ${[B && +B.toFixed(1) + ' BPM', K && keyLabel(K)].filter(Boolean).join(' · ')}` : '');
  const other = d && otherDeck(d);
  const fits = !B && !K ? [] : library().filter(u => u !== r && u !== other?.t && playable(u))
    .map(u => ({ u, m: mixFit(B, K, u) })).filter(x => x.m).sort((x, y) => x.m.score - y.m.score).slice(0, 40);
  const left = library().filter(t => t.sorted !== SORTED).length;
  $('mixNote').textContent = !B && !K ? (r.sorted ? 'This song’s tempo and key aren’t known. Set them in its vibe sheet (tap its vibe label).' : 'Still listening to this song…')
    : !fits.length ? 'No songs match its key and tempo (±6 %).' + (left ? ` ${plural(left, 'song')} still to listen to.` : '')
    : `Same or neighbouring key on the Camelot wheel, tempo within 6 % (or half/double).` + (left ? ` ${plural(left, 'song')} still to listen to.` : '');
  for (const { u, m } of fits) {
    const li = document.createElement('li');
    li.innerHTML = '<button class="mx-t"><b></b><small></small></button><span class="mx-bk"><span></span><i></i></span><button class="chip mx-go"></button>';
    const [t, bk, go] = li.children;
    t.firstChild.textContent = u.title || u.info?.title || clean(u.name);
    t.lastChild.textContent = u.artist || u.info?.artist || plOf(u)?.name || '';
    bk.firstChild.textContent = bkText(u);
    const keyWhy = m.step === 0 ? 'same key' : m.step === 1 ? (keyOf(u).slice(-1) === K.slice(-1) ? 'key ±1' : 'relative') : '';
    const tempoWhy = m.tempo === null ? '' : (m.ratio === 2 ? '½× ' : m.ratio === 0.5 ? '2× ' : '') + (Math.abs(m.signed) < 0.005 ? '=' : (m.signed > 0 ? '+' : '−') + Math.abs(m.signed * 100).toFixed(1) + ' %');
    bk.lastChild.textContent = [keyWhy, tempoWhy].filter(Boolean).join(' · ');
    go.textContent = d ? 'Load ' + DECK(decks.indexOf(other)) : 'Next';
    const act = () => d ? mixLoad(other, u) : playNext(u);
    go.onclick = act; t.onclick = act;
    host.appendChild(li);
  }
}

async function needBlob(t) { if (!t.blob && t.id > 0) t.blob = await db.file('t' + t.id).catch(() => null); return t.blob; }
// Plays u after the song playing: first in Up next (see "up next"); with nothing playing, plays it now.
const playNext = u => qAdd(u, true);
async function mixLoad(d, u) {
  if (!await needBlob(u)) return toast('That file is missing from this device. Remove it and add it again.');
  djLoad(d, u, plOf(u));
  closeSheet($('mixSheet'));
}

// ---------- energy curve ----------
// Orders a playlist so its energy follows a shape: by default it starts calm, builds to a peak about 70 % of the
// way in and winds down again (About this playlist › Energy curve; smart playlists: sort by "Energy curve").
// Each song gets one energy score, 0 (still) to 1 (flat out):
//   listened to:  0.7 × Vibe.energy(f)   loudness, how much is going on, drums and distortion (see vibe.js)
//               + 0.2 × tempo            70 BPM or slower → 0, 160 or faster → 1 (a BPM set by hand wins)
//               + 0.1 × f.beat           how steady the beat is, 0–1
//   then a vibe picked by hand counts for 30 % (ENERGY_VIBE), since you know the song better than the listening.
//   Not listened to yet: guessed from its vibe (from its tags or genre) and tagged BPM; with neither it can't be
//   placed and goes at the end, in the order it had.
// The songs are matched to the shape by rank (the calmest to the lowest point of the curve, the next calmest to
// the next lowest…), so any playlist spreads over the whole curve, however close its songs are. Then songs a few
// places apart with nearly the same energy swap where that makes smoother transitions: a close tempo (or half or
// double) and a key that fits on the Camelot wheel (see keyStep).
const ENERGY_VIBE = { Calm: 0.12, Chill: 0.3, Moody: 0.4, Upbeat: 0.62, Dance: 0.72, Intense: 0.88 };
const energyClamp = v => Math.max(0, Math.min(1, v));
const energyTempo = b => energyClamp((b - 70) / 90);
// {e, est (a guess, not heard)} or null when there's nothing to go on.
function energyOf(t) {
  const b = bpmOf(t), v = ENERGY_VIBE[t.myVibe || t.vibe];
  if (t.f && window.Vibe?.energy) {
    const e = 0.7 * Vibe.energy(t.f) + 0.2 * (b ? energyTempo(b) : 0.4) + 0.1 * energyClamp(t.f.beat || 0);
    return { e: t.myVibe && v != null ? 0.7 * e + 0.3 * v : e, est: false };
  }
  if (v != null) return { e: b ? 0.75 * v + 0.25 * energyTempo(b) : v, est: true };
  if (b) return { e: 0.15 + 0.6 * energyTempo(b), est: true };
  return null;
}
const energyEase = x => x * x * (3 - 2 * x);
// Each shape: where along the playlist (0–1) wants how much energy (only the ups and downs matter, see above).
const ENERGY_SHAPES = {
  arc: { name: 'Build up and wind down', at: x => x <= 0.7 ? 0.05 + 0.95 * energyEase(x / 0.7) : 1 - 0.7 * energyEase((x - 0.7) / 0.3) },
  rise: { name: 'Warm up', at: x => x },
  fall: { name: 'Cool down', at: x => 1 - x },
  mid: { name: 'Peak in the middle', at: x => Math.sin(Math.PI * x) },
};
// How rough going from song x to song y is: 0 (same tempo and key) to about 2.3.
function energyStep(x, y) {
  let tp = 0.4;  // a tempo not known: a middling guess
  if (x.b && y.b) {
    tp = Infinity;
    for (const m of [1, 2, 0.5]) tp = Math.min(tp, Math.abs(y.b * m / x.b - 1) + (m !== 1 ? 0.03 : 0));
    tp = Math.min(1.5, tp / MIX_BPM * 0.5);  // 6 % apart costs 0.5
  }
  const k = keyStep(x.k, y.k);
  return tp + (k == null ? 0.4 : k === 0 ? 0 : k === 1 ? 0.15 : 0.8);
}
// → {tracks (the new order, unplaceable songs last), e and est per placed song, want (the shape), unknown}.
// The same songs in always give the same order, so a smart playlist doesn't reshuffle on every pick.
function energyOrder(tracks, shape = 'arc') {
  const at = (ENERGY_SHAPES[shape] || ENERGY_SHAPES.arc).at, known = [], rest = [];
  tracks.forEach((t, i) => { const g = energyOf(t); g ? known.push({ t, i, e: g.e, est: g.est, b: bpmOf(t), k: keyOf(t) }) : rest.push(t); });
  const n = known.length, want = Array.from({ length: n }, (_, i) => at(n > 1 ? i / (n - 1) : 0.5));
  const slots = want.map((_, i) => i).sort((x, y) => want[x] - want[y] || x - y);
  const byE = [...known].sort((x, y) => x.e - y.e || x.i - y.i), seq = [], lvl = [];
  slots.forEach((p, r) => { seq[p] = byE[r]; lvl[p] = byE[r].e; });
  // Smoothing: swap songs up to 4 places apart when the transitions get smoother by more than the curve suffers.
  // Straying from the curve is measured against the playlist's own spread of energy.
  const span = n ? Math.max(0.05, byE[n - 1].e - byE[0].e) : 1;
  const off = (s, p) => 40 * ((s.e - lvl[p]) / span) ** 2;
  const local = (i, j) => {
    let c = off(seq[i], i) + off(seq[j], j);
    for (const g of new Set([i - 1, i, j - 1, j])) if (g >= 0 && g < n - 1) c += energyStep(seq[g], seq[g + 1]);
    return c;
  };
  for (let pass = 0, better = true; pass < 6 && better; pass++) {
    better = false;
    for (let i = 0; i < n; i++) for (let j = i + 1; j <= Math.min(n - 1, i + 4); j++) {
      const was = local(i, j);
      [seq[i], seq[j]] = [seq[j], seq[i]];
      if (local(i, j) < was - 1e-9) better = true;
      else [seq[i], seq[j]] = [seq[j], seq[i]];
    }
  }
  return { tracks: [...seq.map(s => s.t), ...rest], e: seq.map(s => s.e), est: seq.map(s => s.est), want, unknown: rest.length };
}

// The sheet: pick a shape, see the energy song by song in the new order (and faintly in the order now), apply.
let ecPl = null, ecRes = null, ecShape = ENERGY_SHAPES[store.get('energyShape')] ? store.get('energyShape') : 'arc';
function openEnergy(pl) {
  ecPl = pl;
  if (!$('infoSheet').hidden) closeSheet($('infoSheet'));
  openSheet('energySheet'); renderEnergy(); sortSongs();  // shown first, so the graph can take its width
}
$('infoEnergy').onclick = () => infoPl && openEnergy(infoPl);

function renderEnergy() {
  const pl = ecPl;
  if (!pl) return;
  const res = ecRes = energyOrder(pl.tracks, ecShape), placed = res.e.length, est = res.est.filter(Boolean).length;
  $('ecFor').textContent = `“${pl.name}” · ${plural(pl.tracks.length, 'song')}`;
  const host = $('ecShapes');
  host.textContent = '';
  for (const [k, s] of Object.entries(ENERGY_SHAPES)) {
    const b = document.createElement('button');
    b.className = 'chip' + (k === ecShape ? ' act' : '');
    b.textContent = s.name; b.setAttribute('aria-pressed', k === ecShape);
    b.onclick = () => { ecShape = k; store.set('energyShape', k); renderEnergy(); };
    host.appendChild(b);
  }
  energySvg($('ecSvg'), pl.tracks.map(t => energyOf(t)?.e ?? null), res, pl.tracks.length);
  const same = res.tracks.every((t, i) => t === pl.tracks[i]), left = pl.tracks.filter(t => t.sorted !== SORTED).length;
  $('ecNote').textContent = !placed
    ? (left ? 'None of these songs has been listened to yet, so their energy isn’t known. They’re being listened to now; this fills in as they’re done.' : 'The energy of these songs isn’t known.')
    : [`Energy song by song in the new order (the faint line is the order now, the dashed one the shape).`,
       est && `${plural(est, 'song')} not listened to yet: guessed from vibe or tempo (hollow dots).`,
       res.unknown && `${plural(res.unknown, 'song')} can’t be placed yet and go at the end (shaded).`,
       left && sortRun && 'Listening to the rest now; this updates as they’re done.'].filter(Boolean).join(' ');
  const go = $('ecApply');
  go.disabled = placed < 2 || same;
  go.textContent = placed < 2 ? 'Put in this order' : same ? 'It’s in this order already' : 'Put in this order';
}

// The preview: x is the place in the playlist, y the energy, scaled to the songs' own range so the shape shows.
function energySvg(svg, now, res, total) {
  // as wide as it's shown and 120 high, so it's no taller on a wide screen and the dots stay round
  const W = Math.max(240, svg.clientWidth || 320), H = 120, P = 8, e = res.e, n = e.length;
  const lo = Math.min(...e, ...now.filter(v => v != null)), hi = Math.max(...e, ...now.filter(v => v != null));
  const X = i => P + (total > 1 ? i / (total - 1) : 0.5) * (W - 2 * P);
  const Y = v => H - P - (hi > lo ? (v - lo) / (hi - lo) : 0.5) * (H - 2 * P);
  const line = vals => { let d = '', up = true; vals.forEach((v, i) => { if (v == null) { up = true; return; } d += (up ? 'M' : 'L') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1); up = false; }); return d; };
  const wLo = Math.min(...res.want), wHi = Math.max(...res.want);
  const want = res.want.map(w => lo + (wHi > wLo ? (w - wLo) / (wHi - wLo) : 0.5) * (hi - lo));
  let s = '';
  if (res.unknown && n) s += `<rect class="ec-unk" x="${((X(n - 1) + X(n)) / 2).toFixed(1)}" y="0" width="${(W - (X(n - 1) + X(n)) / 2).toFixed(1)}" height="${H}"/>`;
  if (n) s += `<path class="ec-now" d="${line(now)}"/><path class="ec-want" d="${line(want)}"/><path class="ec-new" d="${line(e)}"/>`;
  if (n <= 120) e.forEach((v, i) => { s += `<circle class="${res.est[i] ? 'ec-est' : 'ec-dot'}" cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="${n > 50 ? 1.6 : 2.4}"/>`; });
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = s;
}

// Puts the playlist in the new order (saved like a drag). Undo, in the message or the BPM bar, puts back the old one.
$('ecApply').onclick = () => {
  const pl = ecPl, res = ecRes;
  if (!pl || !res || !lists.includes(pl)) return;
  const before = [...pl.tracks], name = ENERGY_SHAPES[ecShape].name.toLowerCase(), mine = bkUndo?.pl !== pl;
  // songs that came in while the sheet was open stay, at the end
  pl.tracks = res.tracks.filter(t => pl.tracks.includes(t)).concat(pl.tracks.filter(t => !res.tracks.includes(t)));
  if (mine) bkUndo = { pl, tracks: before };
  closeSheet($('energySheet'));
  if (view !== pl) showPl(pl);
  bkReorder(pl);
  energyToast(`“${pl.name}” now goes: ${name}.`, () => {
    if (!lists.includes(pl)) return;
    pl.tracks = before.filter(t => pl.tracks.includes(t)).concat(pl.tracks.filter(t => !before.includes(t)));
    if (mine && bkUndo?.pl === pl) bkUndo = null;
    bkReorder(pl); toast('Back to the order it had.');
  });
};
// A message with an Undo button, up a little longer than others so there's time to tap it.
function energyToast(msg, undo) {
  toast(msg);
  const b = document.createElement('button');
  b.className = 'chip'; b.textContent = 'Undo';
  b.onclick = () => { $('toast').hidden = true; undo(); };
  $('toast').append(' ', b);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 9000);
}

// ---------- waveform ----------
// A song's overview waveform behind its seek bars (the player's #seekw, each deck's .dk-seekw): WAVE_N peaks,
// worked out once from the decoded song (Vibe.peaks, at a low sample rate, in pieces) and kept as 'w<id>' in
// the files store. Only songs that are played or loaded get one, one at a time. Settings › Waveform (store 'wave').
const WAVE_N = 600;
let waveOn = store.get('wave', true);
const waveMem = new Map();  // track → Promise of its peaks (Uint8Array) or null
let waveChain = Promise.resolve();
function waveOf(t) {
  if (!waveMem.has(t)) waveMem.set(t, waveChain = waveChain.then(async () => {
    if (t.id > 0 && !t.temp) { const w = await db.file('w' + t.id).catch(() => null); if (w && w.length) return new Uint8Array(w); }
    const blob = await needBlob(t);
    if (!blob || !window.Vibe?.peaks) return null;
    const pk = await Vibe.peaks(blob, { name: t.name, n: WAVE_N }).catch(() => null);
    if (pk && t.id > 0 && !t.temp) db.save('w' + t.id, pk).catch(() => {});
    return pk;
  }).catch(() => null));
  return waveMem.get(t);
}
const seekW = $('seekw'), waveBoxes = new Set([seekW]);
const waveSeen = window.ResizeObserver && new ResizeObserver(es => { for (const e of es) wavePaint(e.target); });
waveSeen?.observe(seekW);
function waveSet(box, t) {
  if (!waveBoxes.has(box)) { waveBoxes.add(box); waveSeen?.observe(box); }
  box.t = t; box.pk = null;
  box.classList.remove('on');
  if (!waveOn || !t) return;
  waveOf(t).then(pk => { if (box.t === t && waveOn && pk) { box.pk = pk; box.classList.add('on'); wavePaint(box); } });
}
// Draws a box's waveform: bars 2 px wide, the part before the slider's thumb in the theme's colour.
function wavePaint(box) {
  if (!box?.pk || !box.classList.contains('on')) return;
  const c = box.firstElementChild, inp = box.querySelector('input'), r = box.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const dpr = window.devicePixelRatio || 1, W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const g = c.getContext('2d'), cs = getComputedStyle(box), pk = box.pk;
  const step = Math.max(2, Math.round(3 * dpr)), bw = Math.max(1, Math.round(2 * dpr)), n = Math.floor(W / step);
  const cut = inp.value / (+inp.max || 1000) * W;
  g.clearRect(0, 0, W, H);
  const live = cs.getPropertyValue('--live').trim() || '#6fd3b8', dim = cs.getPropertyValue('--dim').trim() || '#888';
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = Math.floor(i * pk.length / n), e = Math.max(j + 1, Math.floor((i + 1) * pk.length / n)); j < e; j++) if (pk[j] > m) m = pk[j];
    const h = Math.max(dpr, m / 255 * H * 0.94), x = i * step, played = x + bw / 2 < cut;
    g.globalAlpha = played ? 1 : 0.45;
    g.fillStyle = played ? live : dim;
    g.fillRect(x, Math.round((H - h) / 2), bw, Math.round(h));
  }
  g.globalAlpha = 1;
}
// a theme change: draw them again in its colours
new MutationObserver(() => { for (const b of waveBoxes) wavePaint(b); })
  .observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] });

// ---------- playlist files ----------
// Writes the playlist as .m3u8, listing songs by file name: other players find them when it's saved next
// to the songs, and this app matches them by name when it's opened again.
function exportPl(pl) {
  const lines = ['#EXTM3U', '#PLAYLIST:' + pl.name];
  for (const t of pl.tracks) {
    const title = t.title ? (t.artist ? t.artist + ' - ' : '') + t.title : clean(t.name);
    lines.push(`#EXTINF:${t.dur ? Math.round(t.dur) : -1},${title.replace(/[\r\n]+/g, ' ')}`, t.name);
  }
  saveFile(pl.name.replace(/[\\/:*?"<>|]+/g, '_') + '.m3u8', lines.join('\n') + '\n');
}

// Phones get the share sheet (Save to Files, Drive…) if it takes the file; otherwise it downloads.
async function saveFile(name, text, type = 'audio/x-mpegurl') {
  const file = new File([text], name, { type });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { return await navigator.share({ files: [file] }); }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file); link.download = name;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  // The Windows app (desktop/folder_player.py) asks where to save it instead.
  if (!window.pywebview) toast(`Saved ${name} to your downloads.`);
}

// ---------- record a mix ----------
// A playlist as one audio file, sounding the way the player plays it: its crossfades and auto-mix (the
// player's own plan, mixPlan), trims (t.cue), the EQ, the player's tempo, and the ambience if you ask.
// The volume isn't in it: that's how loud you listen, not part of the mix. Loops and cue points aren't either.
//
// Rendered offline, not recorded while it plays (MediaRecorder on a MediaStreamDestination). Recording would
// take as long as the playlist, stop when an iPhone locks or a background tab is throttled, keep every glitch,
// pause and tap on the way, and give a different format on each browser (WebM, MP4, nothing on older Safari).
// Offline, each song is decoded and run through an OfflineAudioContext of its own with the nodes a deck goes
// through (its fader → preamp → 10 peaking filters, as eqBuild wires them), so the fades are sample-exact and
// it runs many times faster than real time. The EQ is linear, so rendering the songs apart and adding up
// their overlaps sounds the same as one chain playing both. What Web Audio can't do offline is key lock (an
// element's preservesPitch has no node), so a song at another tempo with key lock on is stretched here first
// (recStretch, WSOLA: fine for the ±8 % the player allows); with key lock off it just plays faster, pitch
// and all, as in the player.
// Out comes a 16-bit 44.1 kHz WAV: nothing smaller can be encoded faster than real time without a muxer of
// our own. That's about 10 MB a minute, so it's written out in parts as each song is done (a Blob of parts,
// which browsers may keep on disk), and only the overlap of a fade is held as floats.
const recOK = typeof OfflineAudioContext === 'function';
const REC_SR = 44100, REC_MAX = 6.5 * 3600;  // a WAV can't pass 4 GB: about 6¾ hours of this
const recOpt = { eq: true, tempo: true, amb: false, how: 'list' };  // the ambience only if you ask
let recPl = null, recSeen = null;  // the playlist in the sheet; the one whose songs have been looked up
let recJob = null;  // { pl, state: 'run' | 'done', n, i, part, title, sec, stop, missed, name, blob, len }

// Its songs in its order, or (`how` 'now', the playlist playing) in the order they're playing, from the one playing.
const recSongs = pl => (recOpt.how === 'now' && pl === playing && order.length
  ? [...order.slice(Math.max(0, pos)), ...order.slice(0, Math.max(0, pos))] : pl.tracks).filter(t => t.blob);
// About how long the mix runs, from the songs' lengths, trims and crossfade, before anything is decoded.
function recGuess(songs) {
  const fade = mix.len || (mix.auto ? AUTO_FADE : 0);
  const s = songs.reduce((s, t, i) => s + Math.max(0, Math.min(t.dur || 0, t.cue?.end ?? Infinity) - (i ? cueFrom(t) : t.cue?.start || 0)), 0);
  return Math.max(0, s - fade * (songs.length - 1)) / (recOpt.tempo ? tempo.rate : 1);
}

function openRec(pl) {
  if (recJob?.state === 'run') pl = recJob.pl;  // one at a time: the sheet shows the one being made
  else if (recJob && recJob.pl !== pl) recJob = null;
  if (pl !== playing) recOpt.how = 'list';
  recPl = pl;
  recPaint(); openSheet('recSheet');
  blobs(pl).then(() => { recSeen = pl; recPaint(); });
}

function recPaint() {
  const pl = recPl, job = recJob, run = job?.state === 'run', done = job?.state === 'done';
  if (!pl) return;
  const songs = recSongs(pl), len = recGuess(songs), pc = Math.round((tempo.rate - 1) * 1000) / 10;
  $('recFor').textContent = pl.name;
  $('recHow').hidden = pl !== playing || !order.length;
  for (const b of $('recHow').children) { b.setAttribute('aria-pressed', b.dataset.v === recOpt.how); b.disabled = run; }
  const opt = (id, txt) => {
    $(id + 'Row').hidden = !txt;
    $(id).setAttribute('aria-checked', recOpt[$(id).dataset.k]); $(id).disabled = run;
    if (txt) $(id + 'Txt').textContent = txt;
  };
  opt('recEq', eq.on && `As you hear it: ${presetMatch()?.name || 'your own settings'}.`);
  opt('recTempo', pc && `${pc > 0 ? '+' : '−'}${Math.abs(pc).toFixed(1)} %, ${tempo.lock ? 'key lock on' : 'the pitch follows the tempo'}. Off: each song at its own tempo.`);
  opt('recAmb', ambSel && `${ambSel.name}, under the music at its level.`);
  let note;
  if (run) note = job.title ? `Song ${job.i + 1} of ${job.n}: ${job.title}. ${fmt(job.sec)} of the mix done.` : 'Starting…';
  else if (done) note = `Ready: ${fmt(job.len)}, ${size(job.blob.size)}.`;
  else if (!songs.length) note = recSeen !== pl ? '' : pl.tracks.length ? "This playlist's songs aren't on this device." : 'This playlist has no songs yet.';
  else {
    const fx = [mix.len ? `${mix.len} s crossfades` : 'no crossfade', mix.auto && 'auto-mix',
                songs.some(t => t.cue?.start != null || t.cue?.end != null) && 'trims'].filter(Boolean).join(', ');
    const lost = recSeen === pl ? pl.tracks.filter(t => !t.blob).length : 0;
    note = `${songs.length} song${songs.length === 1 ? '' : 's'}, about ${fmt(len)}: a WAV file of about ${size(len * REC_SR * 4)}. `
      + `With ${fx}, as set in Settings › Playback.`
      + (lost ? ` ${lost} song${lost === 1 ? ' isn’t' : 's aren’t'} on this device and ${lost === 1 ? 'is' : 'are'} left out.` : '')
      + (len > REC_MAX ? ' That’s too long for one WAV file: 6½ hours at most.'
        : isIOS && len > 1800 ? ' On iPhone a mix this long may run out of memory, and the app reloads: shorter is safer.'
        : len > 5400 ? ' A mix this long needs a lot of free memory and space.' : '');
  }
  if (job?.missed.length && !run) note += ` Left out, as they can’t be read here: ${job.missed.map(t => clean(t.name)).join(', ')}.`;
  $('recNote').textContent = note;
  $('recBar').hidden = !run;
  if (run) $('recBar').value = (job.i + job.part) / job.n;
  $('recGo').textContent = run ? 'Stop' : done ? 'Record again' : 'Record';
  $('recGo').classList.toggle('act', !done);
  $('recGo').disabled = !run && (!songs.length || len > REC_MAX);
  $('recSave').hidden = !done;
  if (done) $('recSave').textContent = 'Save ' + job.name;
}

async function recRun() {
  const pl = recPl, songs = recSongs(pl);
  if (!songs.length) return;
  const rate = recOpt.tempo ? tempo.rate : 1, lock = tempo.lock;
  const fx = recOpt.eq && eq.on ? { pre: dbGain(eqLevel()), gains: [...eq.gains] } : null;
  const job = recJob = { pl, state: 'run', n: songs.length, i: 0, part: 0, title: '', sec: 0, stop: false, missed: [],
                         name: pl.name.replace(/[\\/:*?"<>|]+/g, '_') + '.wav' };
  recPaint();
  const parts = [];
  try {
    const dec = new OfflineAudioContext(2, 1, REC_SR);  // decodes everything at the mix's rate
    const amb = recOpt.amb && ambSel ? await recAmb(dec, ambSel) : null;
    // The next song from k on that this browser can read, decoded.
    const take = async k => {
      for (; k < songs.length && !job.stop; k++) {
        try { return { t: songs[k], k, buf: await dec.decodeAudioData(await songs[k].blob.arrayBuffer()) }; }
        catch { job.missed.push(songs[k]); }
      }
      return null;
    };
    // from: where the song starts (a tap starts the first at its trim, the rest start as Next would);
    // inF: frames it fades in over; carry: the end of the song before, still fading out; frames: written so far.
    let cur = await take(0), from = cur?.t.cue?.start || 0, inF = 0, carry = null, frames = 0;
    while (cur) {
      if (job.stop) throw 'stop';
      const t = cur.t, dur = cur.buf.duration;
      Object.assign(job, { i: cur.k, part: 0, title: t.title || clean(t.name) }); recPaint();
      if (mix.auto) await edgesOf(t);
      const next = await take(cur.k + 1);
      if (next && mix.auto) await edgesOf(next.t);
      if (job.stop) throw 'stop';
      // Where it stops, and where the next song comes in fading: as the player would plan it.
      const plan = next && mixPlan(t, next.t, dur, true);
      let fin = Math.min(dur, t.cue?.end ?? dur), at = null;
      if (plan) { fin = Math.max(from, plan.at + plan.len); if (fin - Math.max(from, plan.at) >= 0.1) at = Math.max(from, plan.at); }
      const F = Math.max(0, Math.round((fin - from) / rate * REC_SR));
      const S = at == null ? F : Math.round((at - from) / rate * REC_SR);  // the frame the next song comes in at
      const out = F ? await recSong(cur.buf, from, rate, lock, F, Math.min(inF, F), S, fx, job) : null;
      cur.buf = null;
      // The fading end of the song before goes on top; everything up to where the next comes in is written.
      let L = out ? out.getChannelData(0) : new Float32Array(0), R = out ? out.getChannelData(1) : L;
      if (carry && carry[0].length > L.length) {
        const l = new Float32Array(carry[0].length), r = new Float32Array(carry[0].length);
        l.set(L); r.set(R); L = l; R = r;
      }
      if (carry) for (let i = 0; i < carry[0].length; i++) { L[i] += carry[0][i]; R[i] += carry[1][i]; }
      const cut = next ? S : L.length;
      parts.push(recPcm(L, R, cut, amb, frames));
      frames += cut; job.sec = frames / REC_SR;
      carry = cut < L.length ? [L.slice(cut), R.slice(cut)] : null;
      inF = F - S;  // the next one fades in over the frames this one fades out over
      from = next ? cueFrom(next.t) : 0;
      cur = next;
    }
    if (job.stop) throw 'stop';
    if (!frames) throw new Error(job.missed.length ? 'this browser can’t read these songs' : 'the songs are silent');
    Object.assign(job, { state: 'done', len: frames / REC_SR, blob: new Blob([recHead(frames), ...parts], { type: 'audio/wav' }) });
    recPl = pl;
    if ($('recSheet').hidden) openSheet('recSheet');  // the Save button: a phone's share sheet needs the tap
  } catch (e) {
    if (recJob === job) recJob = null;
    if (e !== 'stop') toast('Couldn’t record the mix: ' + (e?.message || e));
  }
  recPaint();
}

// One song through an offline engine of its own, F frames of the mix long: the deck's fader (in over the
// first inF frames, equal-power, and out from frame S to the end, as mixTick fades) → preamp → EQ filters.
async function recSong(buf, from, rate, lock, F, inF, S, fx, job) {
  const ctx = new OfflineAudioContext(2, F, REC_SR), src = ctx.createBufferSource();
  if (lock && rate !== 1 && F > 8192) { src.buffer = await recStretch(ctx, buf, from, F, rate, job); src.start(0); }
  else { src.buffer = buf; src.playbackRate.value = rate; src.start(0, from); }
  const curve = f => Float32Array.from({ length: 256 }, (_, i) => f(i / 255 * Math.PI / 2));
  const gIn = ctx.createGain(), gOut = ctx.createGain();  // two nodes, so a short song's two fades can't clash
  if (inF) gIn.gain.setValueCurveAtTime(curve(Math.sin), 0, inF / REC_SR);
  if (F > S) gOut.gain.setValueCurveAtTime(curve(Math.cos), S / REC_SR, (F - S) / REC_SR);
  let n = src.connect(gIn).connect(gOut);
  if (fx) {
    const pre = ctx.createGain(); pre.gain.value = fx.pre;
    n = n.connect(pre);
    FREQS.forEach((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = 'peaking'; b.frequency.value = f; b.Q.value = Q; b.gain.value = fx.gains[i];
      n = n.connect(b);
    });
  }
  n.connect(ctx.destination);
  return ctx.startRendering();
}

// Key lock, offline: WSOLA. Windows of N samples are taken from the song every N/2 × rate samples and laid
// down every N/2 (Hann windows half over each other add up to 1), each moved by up to ±W samples to where it
// best lines up with what the window before leaves sounding, so the waves join up instead of smearing.
// The search runs on a mono copy at a quarter of the rate, then to the sample. Returns m frames.
async function recStretch(ctx, buf, from, m, rate, job) {
  const N = 2048, H = N / 2, W = 512, D = 4, s0 = Math.min(buf.length, Math.round(from * buf.sampleRate));
  const n = Math.min(buf.length - s0, Math.ceil(m * rate) + N), last = Math.max(0, n - N);
  const ch = [0, buf.numberOfChannels > 1 ? 1 : 0].map(c => buf.getChannelData(c).subarray(s0, s0 + n));
  const out = ctx.createBuffer(2, m, REC_SR), o = [out.getChannelData(0), out.getChannelData(1)];
  const lo = new Float32Array(n / D | 0);
  for (let i = 0; i < lo.length; i++) { let s = 0; for (let j = i * D; j < i * D + D; j++) s += ch[0][j] + ch[1][j]; lo[i] = s; }
  const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  for (let k = 0, at = 0, prev = 0; at < m; k++, at += H) {
    let p = Math.min(last, Math.round(k * H * rate));
    const want = prev + H;  // what follows the window before in the song: the new one should sound like it
    if (k && want <= last && n >= N) {
      let top = -Infinity, best = p;
      for (let c = Math.max(0, p - W), w0 = want / D | 0; c <= Math.min(last, p + W); c += D) {
        let xy = 0, yy = 1e-9;
        for (let j = 0, c0 = c / D | 0; j < H / D; j++) { const y = lo[c0 + j]; xy += lo[w0 + j] * y; yy += y * y; }
        if (xy / Math.sqrt(yy) > top) { top = xy / Math.sqrt(yy); best = c; }
      }
      top = -Infinity; p = best;
      for (let c = Math.max(0, best - D); c <= Math.min(last, best + D); c++) {
        let xy = 0, yy = 1e-9;
        for (let j = 0; j < H; j++) { const y = ch[0][c + j] + ch[1][c + j]; xy += (ch[0][want + j] + ch[1][want + j]) * y; yy += y * y; }
        if (xy / Math.sqrt(yy) > top) { top = xy / Math.sqrt(yy); p = c; }
      }
    }
    for (let i = 0, e = Math.min(N, m - at, n - p); i < e; i++) {
      const w = k || i >= H ? win[i] : 1;  // the very start isn't faded in
      o[0][at + i] += ch[0][p + i] * w; o[1][at + i] += ch[1][p + i] * w;
    }
    prev = p;
    if (k % 256 === 255) {  // let the page breathe
      job.part = at / m * 0.9; recPaint();
      await new Promise(r => setTimeout(r));
      if (job.stop) throw 'stop';
    }
  }
  return out;
}

// The ambience sound as floats, and its level next to the music (the volume is left out of both).
async function recAmb(dec, it) {
  const s = await sourceFor(it);
  if (s.blob) { const b = await dec.decodeAudioData(await s.blob.arrayBuffer()); return { l: b.getChannelData(0), r: b.getChannelData(b.numberOfChannels > 1 ? 1 : 0), g: gainOf(level) }; }
  const l = new Float32Array(s.pcm.length / 2), r = new Float32Array(l.length);  // built-in: 44.1 kHz, interleaved
  for (let i = 0; i < l.length; i++) { l[i] = s.pcm[2 * i] / 32768; r[i] = s.pcm[2 * i + 1] / 32768; }
  return { l, r, g: gainOf(level) };
}

// n frames as 16-bit stereo, with the ambience looping underneath from frame `at` of the mix.
function recPcm(L, R, n, amb, at) {
  const out = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    let l = L[i], r = R[i];
    if (amb) { const j = (at + i) % amb.l.length; l += amb.l[j] * amb.g; r += amb.r[j] * amb.g; }
    out[2 * i] = Math.max(-32768, Math.min(32767, Math.round(l * 32767)));
    out[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(r * 32767)));
  }
  return new Blob([out]);
}
// The WAV header for that many frames of it.
function recHead(frames) {
  const v = new DataView(new ArrayBuffer(44)), s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0))), n = frames * 4;
  s(0, 'RIFF'); v.setUint32(4, 36 + n, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 2, true); v.setUint32(24, REC_SR, true); v.setUint32(28, REC_SR * 4, true); v.setUint16(32, 4, true);
  v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, n, true);
  return v;
}

$('infoRec').hidden = !recOK;
$('infoRec').onclick = () => { const pl = infoPl; closeSheet($('infoSheet')); openRec(pl); };
$('recGo').onclick = () => {
  if (recJob?.state !== 'run') return recRun();
  recJob.stop = true; recJob = null; recPaint();
};
$('recSave').onclick = () => recJob?.blob && saveFile(recJob.name, recJob.blob, 'audio/wav');
for (const b of document.querySelectorAll('#recEq, #recTempo, #recAmb'))
  b.onclick = () => { recOpt[b.dataset.k] = !recOpt[b.dataset.k]; if (recJob?.state === 'done') recJob = null; recPaint(); };
for (const b of $('recHow').children)
  b.onclick = () => { recOpt.how = b.dataset.v; if (recJob?.state === 'done') recJob = null; recPaint(); };

// ---------- decks ----------
// Two players, so one song can fade into the next. A deck is one song's player:
//   el    its plain <audio>: what the UI, the lock screen and the media session follow. It plays out
//         loud unless Web Audio carries the music ("live", see the equalizer); then it plays muted, in
//         step with the twin, so an iPhone still has something to keep playing once it locks.
//   tw    its twin, made with each new audio engine (eqBuild → wire()):
//           tw → src (MediaElementSource) → gain (this deck's fader) → eqPre → 10 filters → eqScope → eqOut (volume) → speakers
//         Everything after `gain` is shared, so the EQ, the spectrum and the volume take in both decks.
//   lvl   the fader, 0…1 (level()): gain.gain for the twin, and el.volume × the volume for the plain
//         element where a page may set it (not on iPhones: there a fade needs the music live).
//   xv    DJ mode's crossfader × the deck's level (fader()), 1 otherwise: the node xf after gain, and
//         el.volume too. cueG taps the deck before both into the headphones (cue) bus.
//   t, pl, cuePt, rate, cueOn: DJ mode's song on the deck, its playlist, cue point, tempo, headphones.
// `a` is always the el of the deck you hear; the other deck is idle, or the song fading out (fade.out).
// Events from the deck that isn't `a` are ignored, apart from what onDeck(…, both) lets through.
class Deck {
  constructor(el) {
    this.el = el; this.lvl = 1; this.xv = 1; this.tw = this.src = this.gain = this.xf = this.cueG = null;
    this.t = this.pl = null; this.cuePt = 0; this.rate = 1; this.cueOn = false;
  }
  // Hooks the deck into a new audio engine, in front of `into` (the shared chain), and `cue` (the headphones).
  wire(ctx, into, cue) {
    if (this.tw) { this.tw.pause(); this.tw.removeAttribute('src'); }
    this.tw = new Audio();
    this.src = ctx.createMediaElementSource(this.tw);
    this.gain = ctx.createGain(); this.gain.gain.value = this.lvl;
    this.xf = ctx.createGain(); this.xf.gain.value = this.xv;
    this.src.connect(this.gain).connect(this.xf).connect(into);
    this.cueG = null;
    if (cue) { this.cueG = ctx.createGain(); this.cueG.gain.value = 0; this.src.connect(this.cueG).connect(cue); }
  }
  // DJ mode's crossfader × level for this deck (1 outside DJ mode).
  fader(v, glide = 0.01) {
    this.xv = v;
    if (this.xf) this.xf.gain.setTargetAtTime(v, this.xf.context.currentTime, glide);
    this.level(this.lvl, 0);
  }
  // Moves the fader; glide is the time constant of the change in seconds, 0 for at once.
  level(v, glide = 0.03) {
    this.lvl = v;
    if (this.gain) {
      const g = this.gain.gain, now = this.gain.context.currentTime;
      if (glide) g.setTargetAtTime(v, now, glide); else g.setValueAtTime(v, now);
    }
    if (volumeWorks) this.el.volume = Math.max(0, Math.min(1, master() * v * this.xv));
  }
}
const decks = [new Deck(a), new Deck(Object.assign(a.cloneNode(), { id: 'a2' }))];
a.after(decks[1].el);
const deck = () => a === decks[1].el ? decks[1] : decks[0];
const otherDeck = d => d === decks[0] ? decks[1] : decks[0];
// Sets el['on' + name] on both decks: fn(deck, event) runs for the deck you hear, or for both with `both`.
function onDeck(name, fn, both = false) {
  for (const d of decks) d.el['on' + name] = e => { if (both || d.el === a) fn(d, e); };
}

// iOS lets an element start without a tap only once it has played from one, so a tap also plays a
// moment of silence on the elements that haven't played yet: the idle deck and the twins.
const unlocked = new WeakSet([a]);
function unlock(el) {
  if (!el || unlocked.has(el) || el.getAttribute('src')) return;
  unlocked.add(el);
  const url = URL.createObjectURL(new Blob([wavOf(new Int16Array(800), 1, 8000)], { type: 'audio/wav' }));
  el.src = url;
  el.play().catch(() => {}).finally(() => {
    URL.revokeObjectURL(url);
    if (el.src === url) { el.pause(); el.removeAttribute('src'); el.load(); }  // unless a song took it meanwhile
  });
}
// A bare 16-bit PCM WAV.
function wavOf(pcm, ch, sr) {
  const v = new DataView(new ArrayBuffer(44)), s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + pcm.byteLength, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, sr, true); v.setUint32(28, sr * ch * 2, true);
  v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, pcm.byteLength, true);
  return new Blob([v, pcm]);
}

// ---------- crossfade and auto-mix ----------
// mix.len: seconds the end of a song and the start of the next overlap, one fading out as the other
//   fades in, equal-power (0 = off). mix.skip: Next and Back fade too, over at most SKIP_FADE seconds.
// mix.auto: auto-mix. The fade ends where the song really ends (trailing silence and the tail of a
//   fade-out skipped, see Vibe.edges) and the next starts where its sound starts. With a known tempo
//   (bpmOf(t): tagged, heard or set by you) the fade is a whole number of bars. With no crossfade length it's a short AUTO_FADE.
// The new song takes over when the fade starts (player, lock screen, lyrics); the old one fades out
// underneath on the other deck. The fade runs on the new song's clock, so a pause (both decks pause)
// holds it, and a seek ends it. Where nothing can fade (an iPhone with the music not live, e.g.
// locked) songs change as before; auto-mix still skips the silences.
const SKIP_FADE = 1.5, AUTO_FADE = 1, BARS_MAX = 16;
const mix = { len: 0, skip: true, auto: false, ...store.get('mix', {}) };
mix.len = Math.max(0, Math.min(12, Math.round(+mix.len || 0)));
let fade = null;  // { out, inn: Deck, from: where the new song started, len, outFrom: out's level then, timer }
const canFade = () => eqLive || volumeWorks;
// Web Audio is wanted for the EQ, and on iPhones for fading (their elements' volume is fixed).
const webWanted = () => djOn || eq.on || (!volumeWorks && (mix.len > 0 || mix.auto));

// The song after the one playing (as Next would pick it), or null.
function upNext() {
  if (upq[0]?.blob) return upq[0];  // Up next comes first
  for (let k = 1; k <= order.length; k++) { const t = order[(pos + k) % order.length]; if (t?.blob) return t; }
  return null;
}

// When to start fading out of t (dur long) into u: { at, len, from: where u starts }, or null for
// "at the end, as before". `live`: whether it can fade (a recorded mix always can).
function mixPlan(t, u, dur, live = canFade()) {
  // a trim (t.cue, see "cue points") wins over auto-mix's measured edges
  const end = Math.min(dur, t.cue?.end ?? (mix.auto && t.mix ? t.mix.end : dur)), from = cueFrom(u);
  if (!live) return mix.auto && end < dur - 0.3 ? { at: end, len: 0, from } : null;
  let len = mix.len || (mix.auto ? AUTO_FADE : 0);
  if (!len) return null;
  const bpm = mix.auto && bpmOf(t);
  if (bpm >= 40 && bpm <= 250 && len >= 2) { const bar = 240 / bpm; len = Math.min(Math.max(1, Math.round(len / bar)) * bar, BARS_MAX); }
  len = Math.min(len, end / 2);
  if (u.dur > 0) len = Math.min(len, Math.max(0.5, (u.dur - from) / 2));
  return { at: end - len, len, from };
}

// As the song plays: starts the fade into the next one once it's time.
function mixWatch() {
  if (djOn || fade || a.paused || !(mix.len || mix.auto) || !current() || cueHold()) return;
  if (gapPair()) return;  // the next song of the album follows with no gap and no fade (see "gapless albums")
  const dur = a.duration, u = upNext();
  if (!u || !(dur > 0) || !isFinite(dur)) return;
  const plan = mixPlan(current(), u, dur);
  if (!plan || a.currentTime < plan.at) return;
  const len = Math.min(plan.len, plan.at + plan.len - a.currentTime);
  qTake(u);
  if (len >= 0.1) return mixTo(u, len, plan.from);
  load(u, plan.from); start();  // no time left to fade: straight on, past the silence
}

// Fades from the song playing into t over len seconds, t starting at `from`.
function mixTo(t, len, from) {
  mixEnd(true);
  const out = deck(), inn = otherDeck(out);
  inn.level(0, 0); inn.el.muted = eqLive;  // live, the twin plays it (eqSync unmutes on a failure)
  a = inn.el;
  fade = { out, inn, len, from, outFrom: out.lvl, timer: setInterval(mixTick, 40) };
  load(t, from); start();
}

function mixTick() {
  if (!fade) return;
  const { out, inn, len, from, outFrom } = fade;
  const p = Math.max(0, Math.min(1, (inn.el.currentTime - from) / len));
  out.level(outFrom * Math.cos(p * Math.PI / 2), 0.015);
  inn.level(Math.sin(p * Math.PI / 2), 0.015);
  if (p >= 1) mixEnd();
}

// Ends a crossfade now: the old song stops, the new one plays on alone, at full level unless `hold`.
function mixEnd(hold = false) {
  if (!fade) return;
  const { out, inn, timer } = fade;
  fade = null; clearInterval(timer);
  out.el.pause(); out.tw?.pause();
  if (out.el.src) URL.revokeObjectURL(out.el.src);
  out.el.removeAttribute('src'); out.el.load();
  out.el.muted = false; out.level(1, 0);
  if (!hold) inn.level(1, 0.015);
}

// Auto-mix needs the edges of the song playing and of the next: measured in the background a moment
// after a song starts, one song at a time, and kept with the song (t.mix).
const edgeJobs = new Map();
function edgesOf(t) {
  if (!t?.blob || t.mix || !window.Vibe?.edges) return Promise.resolve(t?.mix || null);
  if (!edgeJobs.has(t)) {
    const dur = t.dur || (t === current() && isFinite(a.duration) ? a.duration : 0);
    edgeJobs.set(t, Vibe.edges(t.blob, { name: t.name, dur }).then(m => {
      if (!m) return null;
      t.mix = m;
      if (!t.temp && library().includes(t)) db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
      return m;
    }).catch(() => null).finally(() => edgeJobs.delete(t)));
  }
  return edgeJobs.get(t);
}
let lookTimer = 0;
function mixLook() {
  clearTimeout(lookTimer);
  if (mix.auto) lookTimer = setTimeout(async () => { await edgesOf(current()); await edgesOf(upNext()); }, 1500);
}

function setMix(change) {
  Object.assign(mix, change);
  store.set('mix', { len: mix.len, skip: mix.skip, auto: mix.auto });
  paintMix(); mixLook();
  if (current() && !a.paused) eqSync();
}
function paintMix() {
  $('mixLenOut').textContent = mix.len ? mix.len + ' s' : 'Off';
  $('mixLen').querySelector('[data-d="-1"]').disabled = !mix.len;
  $('mixLen').querySelector('[data-d="1"]').disabled = mix.len >= 12;
  $('mixSkip').setAttribute('aria-checked', mix.skip);
  $('mixSkip').disabled = !mix.len;
  $('mixSkipRow').classList.toggle('off', !mix.len);
  $('mixAuto').setAttribute('aria-checked', mix.auto);
  if (!volumeWorks) $('mixHint').textContent = 'The end of a song fades out as the next one fades in, over this many seconds. '
    + 'Here that needs the screen on: while it’s locked, songs change without a fade.';
}
for (const b of $('mixLen').querySelectorAll('[data-d]')) b.onclick = () => setMix({ len: Math.max(0, Math.min(12, mix.len + +b.dataset.d)) });
$('mixSkip').onclick = () => setMix({ skip: !mix.skip });
$('mixAuto').onclick = () => setMix({ auto: !mix.auto });

// ---------- the player's tempo ----------
// Plays faster or slower, ±8 % in 0.1 % steps. Key lock (preservesPitch) keeps the pitch where it is; off,
// the pitch follows the tempo, as on a record player. It goes on every element that carries the song, both
// decks' plain elements and twins (djRate, which DJ mode also uses for its own per-deck tempo), and as their
// default rate too, since a new src resets playbackRate to that. DJ mode has its own tempo per deck: this one
// hides then, hands its rate to the deck with the song on entering, and comes back on leaving.
// Store 'tempo' = { rate 0.92…1.08, lock }. `open`: its panel is showing (the player's Tempo button, see showPop).
const TEMPO_MAX = 0.08;
const tempo = { rate: 1, lock: true, ...store.get('tempo', {}), open: false };
tempo.rate = Math.max(1 - TEMPO_MAX, Math.min(1 + TEMPO_MAX, +tempo.rate || 1));
const tempoIn = $('tempo');

function setTempo(change) {
  Object.assign(tempo, change);
  tempo.rate = Math.round(Math.max(1 - TEMPO_MAX, Math.min(1 + TEMPO_MAX, tempo.rate)) * 1000) / 1000;
  store.set('tempo', { rate: tempo.rate, lock: tempo.lock });
  if (!djOn) { for (const d of decks) djRate(d); position(); }
  paintTempo();
}
function paintTempo() {
  const pc = Math.round((tempo.rate - 1) * 1000) / 10, txt = (pc > 0 ? '+' : pc < 0 ? '−' : '') + Math.abs(pc).toFixed(1) + ' %';
  const b = $('tempoOpen'), bpm = bpmOf(current());
  b.textContent = pc ? txt : 'Tempo';
  b.classList.toggle('act', !!pc);
  b.setAttribute('aria-expanded', tempo.open);
  b.setAttribute('aria-label', 'Tempo ' + txt);
  $('tempoRow').hidden = !tempo.open;
  if (document.activeElement !== tempoIn) tempoIn.value = Math.round(pc * 10);
  $('tempoOut').textContent = txt;
  $('tempoBpm').textContent = bpm && pc ? +(bpm * tempo.rate).toFixed(1) + ' BPM' : '';
  $('tempoLock').setAttribute('aria-pressed', tempo.lock);
  paintMore();
}
tempoIn.oninput = () => setTempo({ rate: 1 + tempoIn.value / 1000 });
tempoIn.ondblclick = () => setTempo({ rate: 1 });  // touch has the 0 button: a double tap would also move it
$('tempoZero').onclick = () => setTempo({ rate: 1 });
$('tempoLock').onclick = () => setTempo({ lock: !tempo.lock });
// the effective BPM follows the song (loadstart: a new src on either deck)
for (const d of decks) d.el.addEventListener('loadstart', () => { if (d.el === a) paintTempo(); });
setTempo({});

// ---------- player ----------
function shuffled(arr) {
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}

function queue(pl, t) {
  if (playing !== pl) { playing = pl; renderTabs(); }
  const src = queueSrc(pl, t);
  order = shuffle ? shuffled(src) : src;
  pos = order.indexOf(t);
}

function tapTrack(pl, t, pane) {
  if (djOn) return djTap(pl, t, pane);
  const go = () => {
    if (!t.blob) return toast('That file is missing from this device. Remove it and add it again.');
    mixEnd(); queue(pl, t); load(t); start();
  };
  t.blob ? go() : blobs(pl).then(go);
}

function load(t, at = 0) {
  if (t !== qCur) { qCur = null; pos = order.indexOf(t); }  // a queued song keeps the playlist's place
  playCount = null;
  if (!gapTake(t)) {  // unless it's already waiting on the other deck (see "gapless albums")
    if (a.src) URL.revokeObjectURL(a.src);
    a.src = URL.createObjectURL(t.blob);
  }
  pendingSeek = at = cueLoad(t, at);
  gapPlace(at);
  paintNowLine();
  curEl.textContent = fmt(at); seek.value = 0; wavePaint(seekW);
  $('music').hidden = false; footer.classList.add('has-music'); placeAmb();
  paintList(); paintNow();
  if (view === playing) list.children[view.tracks.indexOf(t)]?.scrollIntoView({ block: 'nearest' });
  session(); remember(true); mixLook(); sortSongs(); paintQ();
}

function start() {
  a.play().catch(() => {});
  if (fade?.out.el.paused) fade.out.el.play().catch(() => {});  // a paused crossfade carries on
  const tap = tapping();
  eqSync();
  if (tap) for (const d of decks) { unlock(d.el); unlock(d.tw); }
}

function stopMusic() {
  mixEnd();
  a.pause();
  if (a.src) URL.revokeObjectURL(a.src);
  a.removeAttribute('src'); a.load();
  const was = playing;
  playing = null; order = []; pos = -1; qCur = null;
  $('music').hidden = true; footer.classList.remove('has-music'); placeAmb();
  store.set('resume', null);
  if (was) renderTabs();
  paintList(); paintNow(); session();
}

// Next (d = 1) or back (−1). A tap (`tapped`) with crossfade on fades over too, briefly.
// Auto-mix starts the song past its leading silence.
const step = (d, tapped = false) => {
  if (!order.length || djOn) return;
  let t = d > 0 && upNext() === upq[0] ? upq[0] : null;  // Up next first
  if (t) qTake(t);
  else {
    // Back from a queued song: the playlist song before it.
    let p = qCur && d < 0 ? pos : pos + d; qCur = null;
    if (p >= order.length) p = 0; if (p < 0) p = order.length - 1;
    t = order[p];
    if (!t.blob) { pos = p; return fails++ < order.length ? step(d, tapped) : stopMusic(); }
  }
  const from = cueFrom(t);
  if (tapped && mix.skip && mix.len > 0 && !a.paused && canFade()) return mixTo(t, Math.min(mix.len, SKIP_FADE), from);
  mixEnd(); load(t, from); start();
};

let lastSave = 0;
function remember(now) {
  const t = current();
  if (djOn || !t || !playing || (!now && Date.now() - lastSave < 5000)) return;
  lastSave = Date.now();
  store.set('resume', { pl: playing.id, t: (order[pos] || t).id, q: qCur ? qCur.id : undefined, at: a.currentTime || pendingSeek || 0 });
}

// A seek you asked for. It ends a crossfade: the song you seek in plays on alone. The twin moves
// along at once: the drift fix (timeupdate comes before seeked) would pull the plain one back.
function seekTo(s) {
  mixEnd();
  a.currentTime = s;
  if (eqLive && deck().tw) deck().tw.currentTime = s;
}

$('next').onclick = () => { radioSkip(); step(1, true); };
$('prev').onclick = () => { const s = current()?.cue?.start || 0; a.currentTime > s + 3 ? seekTo(s) : step(-1, true); };
playBtn.onclick = () => { held = null; a.paused ? start() : a.pause(); };
const paintShuffle = () => $('shuf').classList.toggle('act', shuffle);
$('shuf').onclick = () => {
  shuffle = !shuffle; store.set('shuffle', shuffle); paintShuffle();
  if (!playing) return;
  const cur = order[pos];
  order = shuffle ? shuffled(queueSrc(playing, cur)) : queueSrc(playing, cur);
  pos = order.indexOf(cur);
  mixLook();
};

// The song fading out ending (or failing) ends the fade; the one you hear ending moves on.
onDeck('ended', d => djOn ? djSync() : d.el === a ? step(1) : fade?.out === d && mixEnd(), true);
onDeck('play', () => { playBtn.textContent = 'Pause'; paintPlaying(true); fails = 0; session(); position(); lyrFollow(); });
onDeck('pause', () => {
  fade?.out.el.pause();  // a crossfade holds while paused
  playBtn.textContent = 'Play'; paintPlaying(false); djOn ? djSync() : eqRelease(); session(); position(); remember(true);
});
const metaReady = () => {
  if (pendingSeek) { a.currentTime = Math.max(0, Math.min(pendingSeek, a.duration - 1)); pendingSeek = 0; }
  durEl.textContent = fmt(a.duration); position();
};
onDeck('loadedmetadata', metaReady);
onDeck('durationchange', metaReady);
onDeck('error', d => {
  if (djOn) return d.el.getAttribute('src') && toast(`Deck ${'AB'[decks.indexOf(d)]}: that format isn’t supported here.`);
  if (d.el !== a) return fade?.out === d && mixEnd();
  const t = current();
  if (!a.getAttribute('src') || !t) return;
  nowEl.innerHTML = '<span class="nl"><b></b> — format not supported</span>';
  nowEl.querySelector('b').textContent = 'Skipped ' + clean(t.name);
  if (++fails < order.length) setTimeout(() => step(1), 900);
}, true);
onDeck('timeupdate', d => {
  // The two elements drift apart a little. Pull the muted plain one back to the twin:
  // seeking the twin, the one you hear, makes an audible gap on iOS.
  if (eqLive && d.tw && !d.tw.paused && Math.abs(d.tw.currentTime - d.el.currentTime) > 0.25) d.el.currentTime = d.tw.currentTime;
  if (fade) mixTick();  // timers may run slow in the background; these events don't
  if (d.el !== a || seeking) return;
  curEl.textContent = fmt(a.currentTime); durEl.textContent = fmt(a.duration);
  seek.value = a.duration ? a.currentTime / a.duration * 1000 : 0;
  wavePaint(seekW);
  mixWatch();
  remember();
  countPlay();
}, true);
// Only a real seek moves the twin, not the small drift fixes above.
onDeck('seeked', d => {
  if (eqLive && d.tw && Math.abs(d.tw.currentTime - a.currentTime) > 0.5) d.tw.currentTime = a.currentTime;
  position();
  lyrUserAt = 0; paintLine(true);  // the lyrics jump along, even if they'd been scrolled
});
seek.oninput = () => { seeking = true; curEl.textContent = fmt(seek.value / 1000 * a.duration); wavePaint(seekW); };
seek.onchange = () => { seekTo(seek.value / 1000 * a.duration); seeking = false; };

// ---------- lock screen / headphone controls ----------
let held = null; // what a lock-screen pause stopped, so play brings back the same things
function pauseAll() {
  if (djOn) {
    held = { dj: decks.filter(d => !d.el.paused), amb: ambOn };
    for (const d of decks) d.el.pause();
    djSync();
    if (ambOn) ambStop();
    return session();
  }
  held = { music: !a.paused, amb: ambOn };
  a.pause();
  if (ambOn) ambStop();
  session();
}
function playAll() {
  if (djOn) {
    const ds = held?.dj?.length ? held.dj : [deck()], amb = held?.amb;
    held = null;
    for (const d of ds) if (d.t && d.el.paused) djToggle(d);
    if (amb && ambSel) ambStart(ambSel);
    return;
  }
  const h = held && (held.music || held.amb) ? held : { music: !!current(), amb: !current() && !!ambSel };
  held = null;
  if (h.music && current()) start();
  if (h.amb && ambSel) ambStart(ambSel);
}

function session() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession, t = current(), amb = ambOn && ambSel ? ambSel.name : '';
  const artwork = [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }];
  if (t) {
    // The title, artist and album from the song's tags once they've been read; the file and playlist names till then.
    const title = t.title || t.info?.title, artist = t.artist || t.info?.artist;
    ms.metadata = new MediaMetadata({ title: title || clean(t.name), artist: (artist || playing.name) + (amb ? ' · ' + amb : ''),
                                      album: t.info?.album || playing.name, artwork });
    if (!title && !infoOK(t)) detailsOf(t).then(d => { if (d && current() === t) session(); });
  } else if (amb) ms.metadata = new MediaMetadata({ title: amb, artist: 'Ambience', artwork });
  ms.playbackState = !a.paused || ambOn ? 'playing' : 'paused';
}
function position() {
  try {
    if (a.duration > 0 && isFinite(a.duration))
      navigator.mediaSession.setPositionState({ duration: a.duration, position: Math.min(a.currentTime, a.duration), playbackRate: a.playbackRate || 1 });
  } catch {}
}
if ('mediaSession' in navigator) {
  const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch {} };
  on('play', playAll);
  on('pause', pauseAll);
  on('nexttrack', () => step(1, true));
  on('previoustrack', () => step(-1, true));
  on('seekto', d => { seekTo(d.seekTime); position(); });
}

// ---------- equalizer ----------
// The music always plays from the plain <audio> element, because that is what an iPhone
// keeps playing with the screen locked. With the EQ on, a twin element plays the same
// track through Web Audio filters while the plain one is muted. Each deck has its own twin
// (see "decks"); on iPhones a crossfade also goes through here, as their volume is fixed. iOS stops Web Audio when
// the app goes to the background, so there the plain element takes over (no EQ while
// locked) and the EQ comes back with the first tap after you return.
//
// Ten bands an octave apart, 31 Hz to 16 kHz, each a peaking filter about an octave wide.
// On the curve's frequency scale octaves are equal steps, so each band gets a column of the
// same width and its dot sits right above its label. Bands go ±12 dB in whole dB.
const FREQS = [31.25, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const LABELS = ['31', '63', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
const Q = 1.4, MAXDB = 12, PRE_LO = -12, PRE_HI = 6;
const PRESETS = {
  Flat:     [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  Bass:     [6, 6, 4, 2, 0, 0, 0, 0, 0, 0],
  Treble:   [0, 0, 0, 0, 0, 0, 1, 3, 5, 6],
  Vocal:    [-3, -2, -1, 0, 2, 3, 3, 2, 0, -1],
  Loudness: [6, 4, 2, 0, -1, -1, 0, 2, 4, 5],
  Rock:     [4, 3, 2, 0, -1, -1, 0, 2, 3, 4],
  Acoustic: [1, 2, 2, 1, 0, 0, 1, 2, 2, 1],
  Speech:   [-6, -5, -3, -1, 1, 3, 4, 3, 0, -2],
  'Small speakers': [-6, -3, 2, 3, 1, 0, 0, 1, 1, 0],
  Soft:     [-1, -1, 0, 0, 0, 0, -1, -2, -3, -4],
};
const clampDb = (v, lo = -MAXDB, hi = MAXDB) => Math.max(lo, Math.min(hi, Math.round(+v || 0)));
const dbText = v => v > 0 ? '+' + v : v < 0 ? '−' + -v : '0';
const dbGain = d => Math.pow(10, d / 20);

// Settings from the old six bands (60 Hz … a 10 kHz shelf): one of its presets becomes the new
// preset of that name, anything else is read off the old sliders at the new bands' frequencies.
function eqFrom6(g) {
  const OLD = { Flat: [0, 0, 0, 0, 0, 0], Bass: [6, 4, 1, 0, 0, 0], Treble: [0, 0, 0, 1, 4, 6],
                Vocal: [-2, -1, 2, 4, 3, 0], Loudness: [5, 2, 0, -1, 2, 5], Soft: [-1, 0, 0, 0, -2, -4] };
  const name = Object.keys(OLD).find(k => OLD[k].every((v, i) => v === +g[i]));
  if (name) return [...PRESETS[name]];
  const at = [60, 170, 450, 1200, 3500, 10000].map(Math.log2);
  return FREQS.map(f => {
    const x = Math.log2(f), i = at.findIndex(v => v >= x);
    if (i === 0) return clampDb(g[0]);
    if (i < 0) return clampDb(g[5]);
    return clampDb(+g[i - 1] + (g[i] - g[i - 1]) * (x - at[i - 1]) / (at[i] - at[i - 1]));
  });
}

const saved = store.get('eq', {});
const eq = {
  on: !!saved.on,
  gains: !Array.isArray(saved.gains) ? [...PRESETS.Flat]
    : saved.gains.length === 6 ? eqFrom6(saved.gains) : FREQS.map((_, i) => clampDb(saved.gains[i])),
  pre: clampDb(saved.pre, PRE_LO, PRE_HI),  // preamp, dB
  auto: saved.auto !== false,                // turn down by the curve's highest boost, so it can't clip
};
const saveEq = () => store.set('eq', { on: eq.on, gains: eq.gains, pre: eq.pre, auto: eq.auto });
if (Array.isArray(saved.gains) && saved.gains.length === 6) saveEq();
// Your own presets: [{ name, gains }].
let eqUser = store.get('eqUser', []).filter(p => p && typeof p.name === 'string' && Array.isArray(p.gains) && p.gains.length === FREQS.length);

let eqCtx = null, eqPre = null, eqNodes = null, eqScope = null, eqOut = null;
let eqLive = false, eqStale = false, eqIdle = 0, eqWaiting = false, eqHeld = false;
const tapping = () => navigator.userActivation ? navigator.userActivation.isActive : true;

// A fresh audio engine and twin elements. Needs a tap: iOS only starts audio from one.
// each deck's twin → its gain → preamp → 10 filters → analyser (the spectrum) → volume → speakers
function eqBuild() {
  try { eqCtx?.close(); } catch {}
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  eqCtx = new (window.AudioContext || window.webkitAudioContext)();
  eqPre = eqCtx.createGain();
  eqNodes = FREQS.map(f => { const n = eqCtx.createBiquadFilter(); n.type = 'peaking'; n.frequency.value = f; n.Q.value = Q; return n; });
  eqScope = eqCtx.createAnalyser();
  eqScope.fftSize = 4096; eqScope.smoothingTimeConstant = 0.8; eqScope.minDecibels = -90; eqScope.maxDecibels = -10;
  eqOut = eqCtx.createGain();
  [eqPre, ...eqNodes, eqScope, eqOut].reduce((prev, n) => { prev.connect(n); return n; }).connect(eqCtx.destination);
  cueBus = cueMain = cueDest = null;
  if (cueWorks) {  // DJ mode's headphones: the decks' cue taps (cueBus) and the master (cueMain), to cueEl
    try {
      cueDest = eqCtx.createMediaStreamDestination();
      cueBus = eqCtx.createGain(); cueMain = eqCtx.createGain(); cueMain.gain.value = 0;
      cueBus.connect(cueDest); eqOut.connect(cueMain).connect(cueDest);
    } catch { cueBus = cueMain = cueDest = null; }
  }
  for (const d of decks) d.wire(eqCtx, eqPre, cueBus);
  eqStale = false;
  eqApply();
}

// Lines the twins up with the plain players that are playing (the deck you hear, and the one
// fading out during a crossfade) and switches over to them, or hands back. The plain elements
// are only muted once the twins are actually playing, so a failure anywhere leaves the music
// audible, just without EQ.
function eqSync() {
  if (djOn) return djSync();
  if (!webWanted() || a.paused || !current() || (isIOS && document.hidden)) return eqRelease();
  if (!eqCtx || eqStale) {
    if (!tapping()) return eqRelease();
    try { eqBuild(); } catch { return eqRelease(); }
  }
  clearTimeout(eqIdle);
  if (eqCtx.state !== 'running') eqCtx.resume().catch(() => {});
  const ctx = eqCtx, on = fade ? [deck(), fade.out] : [deck()];
  Promise.all(on.map(d => {
    // A song still loading starts where it's about to be put (pendingSeek).
    const at = d.el === a && pendingSeek && !d.el.currentTime ? pendingSeek : d.el.currentTime;
    djRate(d);  // the player's tempo, on twins a new engine just made too
    if (d.tw.src !== d.el.src) d.tw.src = d.el.src;
    if (d.tw.paused || Math.abs(d.tw.currentTime - at) > 0.25) d.tw.currentTime = at;
    return d.tw.play();
  })).then(() => {
    if (ctx !== eqCtx || !webWanted() || a.paused || eqCtx.state !== 'running' || (isIOS && document.hidden)) return eqRelease();
    for (const d of on) {
      d.el.muted = true;
      if (Math.abs(d.tw.currentTime - d.el.currentTime) > 0.1 && d.el.readyState) d.el.currentTime = d.tw.currentTime;
    }
    eqLive = true;
    eqWatch();
  }, () => eqRelease());
}

function eqRelease() {
  // An iPhone can't fade the plain elements: a crossfade there ends now rather than play both out loud.
  if (fade && !volumeWorks && !fade.out.el.paused) mixEnd();
  eqLive = false;
  for (const d of decks) { d.el.muted = false; d.tw?.pause(); }
  clearTimeout(eqIdle);
  eqIdle = setTimeout(() => { if (!eqLive && eqCtx?.state === 'running') eqCtx.suspend().catch(() => {}); }, 2000);
}

document.addEventListener('visibilitychange', () => {
  if (!isIOS || !webWanted()) return;
  if (document.hidden) { eqRelease(); eqStale = true; return; }
  if (eqWaiting) return;
  eqWaiting = true;
  document.addEventListener('click', () => { eqWaiting = false; eqSync(); }, { once: true, capture: true });
});

// Held "compare" (eqHeld) and EQ off both play it untouched: flat filters, no preamp.
function eqApply() {
  if (!eqNodes) return;
  const on = eq.on && !eqHeld, t = eqCtx.currentTime;
  eqNodes.forEach((n, i) => n.gain.setTargetAtTime(on ? eq.gains[i] : 0, t, 0.03));
  eqPre.gain.setTargetAtTime(on ? dbGain(eqLevel()) : 1, t, 0.03);
  eqOut.gain.setTargetAtTime(master(), t, 0.03);
}

// Peaking-filter magnitude in dB (RBJ cookbook, as Web Audio implements it), for the curve.
function biquadDb(f0, gain, f, sr) {
  const A = Math.pow(10, gain / 40), w0 = 2 * Math.PI * Math.min(f0, sr / 2) / sr, cs = Math.cos(w0), al = Math.sin(w0) / (2 * Q);
  const b0 = 1 + al * A, b1 = -2 * cs, b2 = 1 - al * A, a0 = 1 + al / A, a1 = -2 * cs, a2 = 1 - al / A;
  const w = 2 * Math.PI * f / sr, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2, ni = b1 * s1 + b2 * s2, dr = a0 + a1 * c1 + a2 * c2, di = a1 * s1 + a2 * s2;
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}
const curveAt = (g, f, sr = eqCtx?.sampleRate || 48000) => FREQS.reduce((s, f0, i) => g[i] ? s + biquadDb(f0, g[i], f, sr) : s, 0);

// The curve's highest point (neighbouring boosts add up, so it can be above any one band).
const PEAK_AT = [...FREQS, ...Array.from({ length: 121 }, (_, i) => 20 * Math.pow(1000, i / 120))];
let peakKey = '', peakDb = 0;
function eqPeak() {
  const key = eq.gains.join();
  if (key !== peakKey) { peakKey = key; peakDb = Math.max(0, ...PEAK_AT.map(f => curveAt(eq.gains, f))); }
  return peakDb;
}
// What the preamp actually does: your setting, less the highest boost while "Prevent clipping" is on.
const eqLevel = () => eq.pre - (eq.auto ? eqPeak() : 0);

// Where things sit on the curve, as fractions of its size: one column per band, and 1 dB is 2.75 %
// of the height from the middle (±16 dB fills 88 %). The dots' CSS uses the same 2.75 %.
const F_LO = FREQS[0] / Math.SQRT2, SPAN = FREQS.length;  // octaves across
const xOf = f => Math.log2(f / F_LO) / SPAN, fOf = x => F_LO * Math.pow(2, x * SPAN);
const yOf = db => 0.5 - db * 0.0275;

let curveKey = '', curvePts = [];
function drawCurve(spec) {
  const cv = $('eqCurve'), r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (!r.width) return;
  const W = r.width, H = r.height, bw = Math.round(W * dpr), bh = Math.round(H * dpr);
  if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const k = W / (cv.offsetWidth || W);  // the panel's zoom, so lines keep their weight
  const css = getComputedStyle(document.documentElement), col = n => css.getPropertyValue('--' + n).trim();
  const live = eq.on && !eqHeld;
  g.lineWidth = k;
  for (const d of [-12, -6, 0, 6, 12]) {
    g.strokeStyle = col(d ? 'press' : 'line2');
    g.beginPath(); g.moveTo(0, H * yOf(d)); g.lineTo(W, H * yOf(d)); g.stroke();
  }
  // The spectrum of what's playing (after the EQ), loudest bin in each few pixels.
  if (spec && eqScope) {
    const bin = eqCtx.sampleRate / eqScope.fftSize, step = 3 * k;
    g.beginPath(); g.moveTo(0, H);
    for (let x = 0; x <= W; x += step) {
      const i0 = Math.max(1, Math.round(fOf(x / W) / bin)), i1 = Math.min(spec.length - 1, Math.max(i0, Math.round(fOf((x + step) / W) / bin)));
      let v = 0;
      for (let i = i0; i <= i1; i++) if (spec[i] > v) v = spec[i];
      g.lineTo(x, H - v / 255 * H * 0.92);
    }
    g.lineTo(W, H); g.closePath();
    g.globalAlpha = 0.16; g.fillStyle = col('dim'); g.fill(); g.globalAlpha = 1;
  }
  const key = eq.gains.join() + '|' + W + '|' + (eqCtx?.sampleRate || 0);
  if (key !== curveKey) {
    curveKey = key; curvePts = [];
    for (let x = 0; x <= W + 1; x += 2 * k) curvePts.push([x, curveAt(eq.gains, fOf(x / W))]);
  }
  g.beginPath();
  curvePts.forEach(([x, db], i) => i ? g.lineTo(x, H * yOf(db)) : g.moveTo(x, H * yOf(db)));
  const c = col(live ? 'live' : 'dim');
  g.strokeStyle = c; g.lineWidth = 2 * k; g.stroke();
  g.lineTo(W, H / 2); g.lineTo(0, H / 2); g.closePath();
  g.globalAlpha = live ? 0.14 : 0.07; g.fillStyle = c; g.fill(); g.globalAlpha = 1;
}

// The spectrum runs only while the EQ panel is open and the music goes through the EQ.
let specRaf = 0, specBuf = null;
function eqWatch() {
  if (specRaf || calm.matches) return;
  const tick = () => {
    if ($('eqSheet').hidden || !eqLive || !eqScope) { specRaf = 0; drawCurve(); return; }
    if (specBuf?.length !== eqScope.frequencyBinCount) specBuf = new Uint8Array(eqScope.frequencyBinCount);
    eqScope.getByteFrequencyData(specBuf);
    drawCurve(specBuf);
    specRaf = requestAnimationFrame(tick);
  };
  specRaf = requestAnimationFrame(tick);
}

// One band to a new level. Touching a band with the EQ off turns it on.
function setBand(i, v, dragging) {
  v = clampDb(v);
  if (v === eq.gains[i] && eq.on) return;
  eq.gains[i] = v;
  if (!eq.on) eqToggle(true);
  else { eqApply(); paintEq(); if (!dragging) saveEq(); }
}

function buildEq() {
  const bands = $('eqBands'), vals = $('eqVals');
  LABELS.forEach((label, i) => {
    const h = document.createElement('div');
    h.className = 'bh'; h.tabIndex = 0;
    h.setAttribute('role', 'slider'); h.setAttribute('aria-orientation', 'vertical');
    h.setAttribute('aria-valuemin', -MAXDB); h.setAttribute('aria-valuemax', MAXDB);
    h.setAttribute('aria-label', label + ' Hz');
    h.onkeydown = e => {
      const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 3, PageDown: -3 }[e.key];
      const v = step != null ? eq.gains[i] + step : e.key === 'Home' ? MAXDB : e.key === 'End' ? -MAXDB
        : e.key === '0' || e.key === 'Delete' || e.key === 'Backspace' ? 0 : null;
      if (v == null) return;
      e.preventDefault(); setBand(i, v);
    };
    bands.appendChild(h);
    const s = document.createElement('span');
    s.innerHTML = `<b></b>${label}`;
    vals.appendChild(s);
  });

  // Drag up or down anywhere in a band's column (it moves by how far you drag, so a stray tap
  // changes nothing); tap a band twice to put it back to 0.
  let d = null, tap = { i: -1, t: 0 };
  bands.onpointerdown = e => {
    if (e.button || d) return;
    const r = bands.getBoundingClientRect();
    const i = Math.max(0, Math.min(FREQS.length - 1, Math.floor((e.clientX - r.left) / r.width * FREQS.length)));
    d = { id: e.pointerId, i, y: e.clientY, g: eq.gains[i], h: r.height, moved: false };
    bands.setPointerCapture(e.pointerId);
    bands.children[i].classList.add('drag');
    bands.children[i].focus({ preventScroll: true });
    e.preventDefault();
  };
  bands.onpointermove = e => {
    if (e.pointerId !== d?.id) return;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.abs(dy) < 4) return;
    d.moved = true;
    setBand(d.i, d.g - dy / d.h / 0.0275, true);
  };
  const end = e => {
    if (e.pointerId !== d?.id) return;
    bands.children[d.i].classList.remove('drag');
    if (d.moved) saveEq();
    else if (e.type === 'pointerup') {
      if (tap.i === d.i && e.timeStamp - tap.t < 400) { setBand(d.i, 0); tap.i = -1; }
      else tap = { i: d.i, t: e.timeStamp };
    }
    d = null;
  };
  bands.onpointerup = bands.onpointercancel = end;

  $('eqPre').oninput = () => { eq.pre = clampDb($('eqPre').value, PRE_LO, PRE_HI); if (!eq.on) eqToggle(true); else { eqApply(); paintEq(); } };
  $('eqPre').onchange = saveEq;
  $('eqAuto').onclick = () => { eq.auto = !eq.auto; saveEq(); eqApply(); paintEq(); };

  // Hold to hear the song without the EQ, let go to hear it with.
  const hold = $('eqHold');
  const holding = on => {
    if (eqHeld === on) return;
    eqHeld = on; hold.setAttribute('aria-pressed', on);
    eqApply(); paintEq();
  };
  hold.onpointerdown = e => { if (e.button || hold.disabled) return; hold.setPointerCapture(e.pointerId); holding(true); };
  hold.onpointerup = hold.onpointercancel = hold.onlostpointercapture = hold.onblur = () => holding(false);
  hold.onkeydown = e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); holding(true); } };
  hold.onkeyup = e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); holding(false); } };
  hold.oncontextmenu = e => e.preventDefault();
  closers.eqSheet = () => { holding(false); showSave(false); };

  $('eqSaveForm').onsubmit = e => { e.preventDefault(); savePreset($('eqName').value); };
  $('eqName').onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); showSave(false); } };
  $('eqSaveX').onclick = () => showSave(false);
  buildPresets();
}

// The preset the bands match now: { name, mine } or nothing.
function presetMatch() {
  const same = g => g.every((v, i) => v === eq.gains[i]);
  const name = Object.keys(PRESETS).find(k => same(PRESETS[k]));
  if (name) return { name };
  const p = eqUser.find(p => same(p.gains));
  return p && { name: p.name, mine: true };
}

function buildPresets() {
  const host = $('eqPresets');
  host.textContent = '';
  const chip = (text, cls, fn) => {
    const b = document.createElement('button');
    b.className = 'chip' + (cls ? ' ' + cls : ''); b.textContent = text; b.onclick = fn;
    host.appendChild(b); return b;
  };
  const use = gains => { eq.gains = [...gains]; saveEq(); eq.on ? (eqApply(), paintEq()) : eqToggle(true); };
  for (const name of Object.keys(PRESETS)) chip(name, '', () => use(PRESETS[name])).dataset.p = name;
  for (const p of eqUser) chip(p.name, 'mine', () => use(p.gains)).dataset.p = p.name;
  chip('Save…', '', () => showSave(true)).id = 'eqSaveOpen';
  const del = chip('Delete', 'danger', () => {
    const m = presetMatch();
    if (!m?.mine) return;
    eqUser = eqUser.filter(p => p.name !== m.name);
    store.set('eqUser', eqUser);
    buildPresets(); paintEq();
    toast(`Deleted the preset “${m.name}”. The bands stay as they are.`);
  });
  del.id = 'eqDel';
}

function showSave(on) {
  const f = $('eqSaveForm');
  if (f.hidden === !on) return;
  f.hidden = !on;
  if (on) { const m = presetMatch(); $('eqName').value = m?.mine ? m.name : ''; $('eqName').focus(); }
}

function savePreset(raw) {
  const name = raw.trim().replace(/\s+/g, ' ').slice(0, 24);
  if (!name) return $('eqName').focus();
  if (Object.keys(PRESETS).some(k => k.toLowerCase() === name.toLowerCase())) return toast(`“${name}” is a built-in preset. Pick another name.`);
  const old = eqUser.findIndex(p => p.name.toLowerCase() === name.toLowerCase());
  const p = { name, gains: [...eq.gains] };
  if (old >= 0) eqUser[old] = p; else eqUser.push(p);
  store.set('eqUser', eqUser);
  showSave(false); buildPresets(); paintEq();
  toast(old >= 0 ? `Updated the preset “${name}”.` : `Saved the preset “${name}”.`);
}

function paintEq() {
  const m = presetMatch();
  for (const b of $('eqPresets').querySelectorAll('[data-p]')) b.classList.toggle('act', eq.on && b.dataset.p === m?.name);
  $('eqDel').hidden = !m?.mine;
  [...$('eqBands').children].forEach((h, i) => {
    const g = eq.gains[i];
    h.style.setProperty('--g', g);
    h.setAttribute('aria-valuenow', g); h.setAttribute('aria-valuetext', dbText(g) + ' dB');
  });
  [...$('eqVals').children].forEach((s, i) => s.firstChild.textContent = dbText(eq.gains[i]));
  $('eqPre').value = eq.pre;
  $('eqPreOut').textContent = dbText(eq.pre) + ' dB';
  $('eqAuto').setAttribute('aria-pressed', eq.auto);
  // How far the loudest part of a song can now go above where it was: above 0 it may distort.
  const peak = Math.round(eqPeak() * 10) / 10, over = Math.round((eq.pre + (eq.auto ? 0 : peak)) * 10) / 10;
  const note = $('eqNote');
  note.textContent = [eq.auto && peak > 0 ? `Turned down ${peak} dB so the boosts don’t clip.` : '',
                      over > 0 ? `Up to +${over} dB louder: loud songs may distort.` : ''].filter(Boolean).join(' ');
  note.classList.toggle('warn', over > 0);
  $('eqHold').disabled = !eq.on;
  $('eqTog').setAttribute('aria-checked', eq.on);
  $('eqSheet').classList.toggle('eq-off', !eq.on);
  $('eqSheet').classList.toggle('eq-held', eqHeld);
  $('eqOpen').classList.toggle('act', eq.on);
  paintMore();
  if (!specRaf) drawCurve();
}

function eqToggle(on) {
  eq.on = on; saveEq();
  eqSync();  // hands back to the plain player unless a crossfade on an iPhone still wants Web Audio
  eqApply(); paintEq();
}
$('eqTog').onclick = () => eqToggle(!eq.on);
$('eqOpen').onclick = () => { openSheet('eqSheet'); requestAnimationFrame(() => { drawCurve(); eqWatch(); }); };
// A drag on a touch screen isn't a tap yet, so the EQ it turned on starts with the tap that ends it.
$('eqSheet').addEventListener('click', () => { if (eq.on && !eqLive && !a.paused && (!deck().tw || deck().tw.paused)) eqSync(); });
window.addEventListener('resize', () => { if (!$('eqSheet').hidden && !specRaf) drawCurve(); });

// ---------- ambience ----------
const ICONS = {
  rain: 'M6 14a3.5 3.5 0 0 1 .5-6.96A5 5 0 0 1 16 6.5a3.75 3.75 0 0 1 2 7.5zM8 17.5l-1 2.5M12 17.5l-1 2.5M16 17.5l-1 2.5',
  car: 'M3 17v-3.5l2.6-4h10.3l2.6 4H21V17zM9 17.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0zM18.5 17.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0zM8 3l-.8 2.5M12 3l-.8 2.5M16 3l-.8 2.5',
  storm: 'M6 14a3.5 3.5 0 0 1 .5-6.96A5 5 0 0 1 16 6.5a3.75 3.75 0 0 1 2 7.5zM12.5 15.5l-2 3.5h3l-2 3.5',
  waves: 'M2 7c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2 2-2 4-2M2 12c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2 2-2 4-2M2 17c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2 2-2 4-2',
  wind: 'M3 8h10a2.5 2.5 0 1 0-2.5-2.5M3 12h15a3 3 0 1 1-3 3M3 16h6',
  birds: 'M2.5 11c1.5-1.5 3-1.5 4.5 0 1.5-1.5 3-1.5 4.5 0M12.5 6.5c1.2-1.2 2.4-1.2 3.6 0 1.2-1.2 2.4-1.2 3.6 0M10 17c1-1 2-1 3 0 1-1 2-1 3 0',
  stream: 'M12 3.5c3 4 5.5 7 5.5 10.5a5.5 5.5 0 0 1-11 0c0-3.5 2.5-6.5 5.5-10.5z',
  fire: 'M12 3c.5 3.5 5 5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-4 2.5-5 .3 1.6 1 2.6 2 3 0-3 .2-5.5.5-8z',
  night: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  brown: 'M2 12h2.5l1.5-4 2 9 2-12 2 13 2-9 1.5 5 1.5-2H22',
  file: 'M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2',
};
const BUILTIN = [['rain', 'Rain'], ['car', 'Car rain'], ['storm', 'Storm'], ['waves', 'Waves'], ['wind', 'Wind'], ['birds', 'Birds'],
                 ['stream', 'Stream'], ['fire', 'Fire'], ['night', 'Night'], ['brown', 'Brown noise']]
  .map(([id, name]) => ({ key: 'b:' + id, kind: 'synth', id, name, icon: ICONS[id] }));
let bundled = [], mine = [];
const allSounds = () => [...BUILTIN, ...bundled, ...mine];

// Ambience plays from its own looping <audio> element rather than Web Audio, so it keeps
// going with the screen locked. Built-in sounds are rendered to a WAV first. iPhones
// ignore an element's volume, so there the level is built into the WAV itself (short
// uploaded clips are decoded so the same works for them); elsewhere the slider simply
// sets the element's volume.
const SR = 44100;
let ambOn = false, ambSel = null, ambJob = 0, ambBusy = null;
let level = store.get('ambLevel', 50);
const gainOf = v => Math.pow(v / 100, 1.6);
const volumeWorks = !isIOS && (() => { const t = new Audio(); t.volume = 0.5; return t.volume === 0.5; })();
const ambEl = new Audio(); ambEl.loop = true;
let ambKey = null, ambSrc = null, ambUrl = null, ambPrimed = false, ambNoted = false, fadeTimer = 0;

// 16-bit stereo WAV from interleaved samples, scaled by gain (at most 1).
function wav(pcm, gain) {
  const n = pcm.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  const out = new Int16Array(buf, 44, n);
  if (gain >= 1) out.set(pcm); else for (let i = 0; i < n; i++) out[i] = pcm[i] * gain;
  return new Blob([buf], { type: 'audio/wav' });
}

function interleave(l, r) {
  const out = new Int16Array(l.length * 2);
  for (let i = 0, j = 0; i < l.length; i++) {
    out[j++] = Math.max(-1, Math.min(1, l[i])) * 32767;
    out[j++] = Math.max(-1, Math.min(1, r[i])) * 32767;
  }
  return out;
}

const SILENCE = URL.createObjectURL(wav(new Int16Array(SR / 5), 1));

// Smooth volume change where the platform allows one; elsewhere it just finishes.
function ramp(to, done) {
  clearInterval(fadeTimer);
  if (!volumeWorks) return done?.();
  const from = ambEl.volume, t0 = performance.now();
  fadeTimer = setInterval(() => {
    const x = Math.min(1, (performance.now() - t0) / 600);
    ambEl.volume = from + (to - from) * x;
    if (x === 1) { clearInterval(fadeTimer); done?.(); }
  }, 30);
}

// Puts a source on the ambience element; keepTime carries on from the same spot.
function ambPlay(src, keepTime) {
  const t = keepTime ? ambEl.currentTime : 0, old = ambUrl;
  ambSrc = src;
  ambUrl = URL.createObjectURL(src.pcm ? wav(src.pcm, volumeWorks ? 1 : gainOf(level)) : src.blob);
  ambEl.src = ambUrl;
  if (t) ambEl.addEventListener('loadedmetadata', () => { ambEl.currentTime = t; }, { once: true });
  if (volumeWorks && !keepTime) ambEl.volume = 0;
  if (old) URL.revokeObjectURL(old);
  return ambEl.play().then(() => { if (!keepTime) ramp(ambGain()); });
}

// Built-in sounds are rendered in a worker (or here, if workers can't start, e.g. file://).
let worker, jobs = 0, synthScript;
const pending = new Map(), pcm = new Map();
function onMainThread(id) {
  synthScript ||= new Promise((ok, bad) => {
    const s = document.createElement('script');
    s.src = 'synth.js'; s.onload = ok; s.onerror = bad;
    document.head.appendChild(s);
  });
  return synthScript.then(() => new Promise(r => setTimeout(r, 30))).then(() => window.AmbienceSynth.render(id, SR));
}
function renderPCM(id) {
  if (!pcm.has(id)) {
    if (worker === undefined) {
      try {
        worker = new Worker('synth.js');
        worker.onmessage = e => {
          const p = pending.get(e.data.job); pending.delete(e.data.job);
          e.data.error ? p.bad(new Error(e.data.error)) : p.ok(e.data.ch);
        };
        worker.onerror = e => {
          e.preventDefault(); worker = null;
          for (const p of pending.values()) onMainThread(p.id).then(p.ok, p.bad);
          pending.clear();
        };
      } catch { worker = null; }
    }
    pcm.set(id, worker
      ? new Promise((ok, bad) => { const job = ++jobs; pending.set(job, { ok, bad, id }); worker.postMessage({ job, id, sr: SR }); })
      : onMainThread(id));
    pcm.get(id).catch(() => pcm.delete(id));
  }
  return pcm.get(id);
}

// Resolves after metadata loads with the duration in seconds (0 if unknown).
function duration(blob) {
  return new Promise(ok => {
    const el = new Audio(), url = URL.createObjectURL(blob);
    const done = d => { clearTimeout(timer); URL.revokeObjectURL(url); el.removeAttribute('src'); ok(d); };
    const timer = setTimeout(() => done(0), 4000);
    el.preload = 'metadata';
    el.onloadedmetadata = () => done(isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => done(0);
    el.src = url;
  });
}

// {pcm}: full-level samples to build a WAV from, or {blob}: a file to play as it is.
const sources = new Map(); // recent ones, most recent last
async function sourceFor(it) {
  if (sources.has(it.key)) { const s = sources.get(it.key); sources.delete(it.key); sources.set(it.key, s); return s; }
  let src;
  if (it.kind === 'synth') {
    const [l, r] = await renderPCM(it.id);
    pcm.delete(it.id);
    src = { pcm: interleave(l, r) };
  } else {
    const blob = it.blob || (it.kind === 'mine' ? await db.file('s' + it.id) : await fetch(it.url).then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); }));
    if (!blob) throw new Error('missing');
    if (volumeWorks) return { blob };
    // iPhone: decode clips up to 3 minutes so the level can be built in; longer ones play as they are.
    const dur = it.dur || await duration(blob);
    if (!dur || dur > 185) return { blob, fixed: true };  // a little slack: some files read as 3:00.04
    const buf = await new OfflineAudioContext(2, 1, SR).decodeAudioData(await blob.arrayBuffer());
    src = { pcm: interleave(buf.getChannelData(0), buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0)) };
  }
  sources.set(it.key, src);
  while (sources.size > 3) sources.delete(sources.keys().next().value);
  return src;
}

async function startVoice() {
  const job = ++ambJob, it = ambSel;
  ambBusy = it.key; paintAmb();
  try {
    const src = await sourceFor(it);
    if (job !== ambJob) return;
    ambKey = it.key;
    await ambPlay(src, false);
    if (src.fixed && !ambNoted) { ambNoted = true; toast('On iPhone, sound files longer than 3 minutes play at their own volume.'); }
  } catch {
    if (job === ambJob) { ambOn = false; ambEl.pause(); toast(`Couldn't play ${it.name}.`); session(); }
  } finally {
    if (ambBusy === it.key) ambBusy = null;
    paintAmb();
  }
}

function ambStart(it) {
  held = null;
  // iOS lets an element start playing only from a tap; once it has, it may start again later.
  if (!ambPrimed) { ambPrimed = true; ambEl.src = SILENCE; ambEl.play().catch(() => {}); }
  ambSel = it; ambOn = true;
  store.set('amb', it.key);
  paintAmb(); session();
  if (ambKey === it.key && ambUrl) {   // same sound as before: just carry on
    if (volumeWorks) ambEl.volume = 0;
    ambEl.play().then(() => ramp(ambGain()), () => startVoice());
    return;
  }
  startVoice();
}

function ambStop() {
  ambOn = false; ambJob++;
  ramp(0, () => { if (!ambOn) ambEl.pause(); });
  paintAmb(); session();
}

function paintAmb() {
  $('ambName').textContent = ambSel ? ambSel.name : 'None';
  $('ambIco').setAttribute('d', ambSel?.icon || ICONS.file);
  $('amb').classList.toggle('on', ambOn);
  $('ambOpen').classList.toggle('busy', !!ambBusy);
  $('ambTog').setAttribute('aria-checked', ambOn);
  for (const el of document.querySelectorAll('[data-key]')) {
    el.classList.toggle('on', ambOn && ambSel?.key === el.dataset.key);
    el.classList.toggle('busy', ambBusy === el.dataset.key);
  }
}

function tile(it) {
  const b = document.createElement('button');
  b.className = 'tile'; b.dataset.key = it.key;
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${it.icon}"/></svg><span></span>`;
  b.lastChild.textContent = it.name;
  b.onclick = () => ambOn && ambSel?.key === it.key ? ambStop() : ambStart(it);
  return b;
}

function renderSounds() {
  const grid = $('builtins');
  grid.textContent = '';
  for (const it of [...BUILTIN, ...bundled]) grid.appendChild(tile(it));
  const ul = $('mine');
  ul.textContent = '';
  $('mineEmpty').hidden = mine.length > 0;
  for (const it of mine) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.className = 'pickit'; b.dataset.key = it.key;
    b.innerHTML = '<span></span><small></small>';
    b.firstChild.textContent = it.name;
    b.lastChild.textContent = (it.dur ? fmt(it.dur) + ' · ' : '') + size(it.size);
    b.onclick = () => ambOn && ambSel?.key === it.key ? ambStop() : ambStart(it);
    const x = document.createElement('button');
    x.className = 'del'; x.textContent = '×'; x.setAttribute('aria-label', 'Remove ' + it.name);
    x.onclick = async () => {
      if (!confirm(`Remove “${it.name}” from this device?`)) return;
      if (ambSel?.key === it.key) { if (ambOn) ambStop(); ambSel = null; store.set('amb', null); }
      mine = mine.filter(m => m !== it); sources.delete(it.key);
      if (ambKey === it.key) ambKey = null;
      renderSounds(); paintAmb();
      if (it.id > 0) db.del('sounds', [it.id], 's').catch(() => {});
    };
    li.append(b, x);
    ul.appendChild(li);
  }
  paintAmb();
}

$('ambFile').onchange = async e => {
  const files = [...e.target.files].filter(isAudio);
  e.target.value = '';
  let lost = 0;
  for (const f of files) {
    if (!playable(f)) { toast(`${f.name} uses a format this browser can't play.`); continue; }
    toast(`Adding ${clean(f.name)}…`, true);
    const meta = { name: clean(f.name), size: f.size, dur: await duration(f) };
    let id = null;
    if (dbOK) try { id = await db.add('sounds', meta, f, 's'); } catch {}
    if (id == null) { lost++; id = tempId--; }
    mine.push({ ...meta, id, key: 'u:' + id, kind: 'mine', blob: id < 0 ? f : null, icon: ICONS.file });
  }
  renderSounds();
  toast(lost ? "Couldn't save to this device; it will play until you close the app." : files.length ? 'Saved. Tap it to play.' : 'No audio files in that selection.');
  navigator.storage?.persist?.().catch(() => {});
};

const lvl = $('ambLevel');
lvl.value = level;
lvl.oninput = () => {
  level = +lvl.value; store.set('ambLevel', level);
  if (volumeWorks) { clearInterval(fadeTimer); ambEl.volume = ambGain(); }
};
// iPhone: the level is part of the WAV, so it's rebuilt once the slider is let go.
lvl.onchange = () => { if (!volumeWorks && ambOn && ambSrc?.pcm) ambPlay(ambSrc, true).catch(() => {}); };
$('ambTog').onclick = () => ambOn ? ambStop() : ambSel ? ambStart(ambSel) : openSheet('ambSheet');
$('ambOpen').onclick = () => openSheet('ambSheet');

// ---------- volume ----------
// One level for everything: the music (also through the EQ) and the ambience, on top of its own slider.
// iPhones ignore a page's volume (only their buttons set it), so there the slider stays hidden.
let vol = store.get('volume', 100);
const master = () => volumeWorks ? gainOf(vol) : 1;
function ambGain() { return gainOf(level) * master(); }
function setVol(v) {
  vol = Math.max(0, Math.min(100, Math.round(v)));
  store.set('volume', vol);
  for (const d of decks) d.level(d.lvl, 0);
  if (volumeWorks && ambOn) { clearInterval(fadeTimer); ambEl.volume = ambGain(); }
  eqApply();
  paintVol();
}
function paintVol() {
  const word = vol ? 'Mute' : 'Unmute';
  $('volume').value = vol;
  $('vol').dataset.l = !vol ? 0 : vol < 50 ? 1 : 2;  // the speaker's waves
  $('volMute').setAttribute('aria-label', word); $('volMute').title = word;
}
$('volume').oninput = () => setVol(+$('volume').value);
// The speaker mutes, and brings back the level from before.
$('volMute').onclick = () => {
  if (vol) { store.set('volBack', vol); setVol(0); } else setVol(store.get('volBack', 70) || 70);
};
$('vol').hidden = !volumeWorks;
for (const d of decks) d.level(d.lvl, 0);
paintVol();

// ---------- size (Settings › Size) ----------
// Zoom ('z') scales the whole app; the songs and playlists ('z-list'), the player bar ('z-bar') and the
// panels ('z-panel') can each be scaled again on top. In percent, per device. index.html sets them on load.
const ZOOM_STEPS = [75, 80, 90, 100, 110, 120, 135, 150];
const zoomPct = store.get('zoom', {});
const zoomOf = k => (zoomPct[k] || 100) / 100;
function setZoom(k, pct) {
  keepPlace(() => {
    zoomPct[k] = pct; store.set('zoom', zoomPct);
    document.documentElement.style.setProperty('--' + k, pct / 100);
  });
  paintZoom();
  if (fitWide()) applySplit(); else paintLayout();
  sharpen();
}
function paintZoom() {
  for (const li of $('setSheet').querySelectorAll('[data-z]')) {
    const p = zoomPct[li.dataset.z] || 100;
    li.querySelector('output').textContent = p + '%';
    li.querySelector('[data-d="-1"]').disabled = p <= ZOOM_STEPS[0];
    li.querySelector('[data-d="1"]').disabled = p >= ZOOM_STEPS.at(-1);
  }
  const parts = ['z-list', 'z-bar', 'z-panel'].filter(k => zoomOf(k) !== 1).length;
  $('zMoreV').textContent = parts ? parts + ' changed' : '';
}
for (const li of $('setSheet').querySelectorAll('[data-z]')) for (const b of li.querySelectorAll('[data-d]')) b.onclick = () => {
  const p = zoomPct[li.dataset.z] || 100;
  const next = +b.dataset.d > 0 ? ZOOM_STEPS.find(s => s > p) : ZOOM_STEPS.findLast(s => s < p);
  if (next) setZoom(li.dataset.z, next);
};
$('zMore').onclick = () => {
  const open = $('zMore').getAttribute('aria-expanded') !== 'true';
  $('zMore').setAttribute('aria-expanded', open);
  for (const el of $('setSheet').querySelectorAll('.zpart')) el.hidden = !open;
};
$('zReset').onclick = () => { for (const k of ['z-list', 'z-bar', 'z-panel']) if (zoomOf(k) !== 1) setZoom(k, 100); };
paintZoom();

// ---------- split view ----------
// On a wide screen a second pane can sit beside the songs: the song playing with its lyrics, all the
// playlists (on the left, in place of the tabs), or a second playlist.
const MODES = ['now', 'lists', 'two', 'queue'];
// Wide: 720px across once zoomed (body.wide); a media query would go by the window and miss the zoom.
const wide = { matches: false };
function fitWide() {
  const on = innerWidth / (zoomOf('z') * zoomOf('z-list')) >= 720, changed = on !== wide.matches;
  wide.matches = on;
  document.body.classList.toggle('wide', on);
  document.body.classList.toggle('narrow', innerWidth / (zoomOf('z') * zoomOf('z-panel')) <= 380);
  const bw = innerWidth / (zoomOf('z') * zoomOf('z-bar'));  // the player's width, for the dock's narrower layouts
  document.body.classList.toggle('dock-m', bw < 1150);
  document.body.classList.toggle('dock-s', bw < 960);
  return changed;
}
fitWide();
let split = store.get('split', null);  // what the second pane shows, or null when it's closed
let fullOn = false;                    // the full-screen player is open (see setFull)
let vizBig = false;                    // its visualizer fills the window (see vizBigShow)
if (!MODES.includes(split)) split = null;
let sidePl = null;                     // the playlist in the second pane, in 'two'
const mode = m => split === m && wide.matches;
const sideArt = lazy($('sidePls')), sideInfo = lazy($('sideList'));

function setSplit(m) {
  split = m; store.set('split', m);
  if (m) store.set('splitMode', m);
  applySplit();
}

function applySplit() {
  const on = !!split && wide.matches, body = document.body;
  body.classList.toggle('split', on);
  for (const m of MODES) body.classList.toggle('split-' + m, on && split === m);
  $('splitBtn').setAttribute('aria-pressed', on);
  for (const b of $('sideSeg').children) b.setAttribute('aria-pressed', b.dataset.mode === split);
  $('sideNow').hidden = split !== 'now' && !fullOn;
  $('sideLists').hidden = split !== 'lists';
  $('sideTwo').hidden = split !== 'two';
  $('sideQueue').hidden = split !== 'queue';
  placeAmb();
  render(); paintNow();
}
$('splitBtn').onclick = () => {
  const last = store.get('splitMode', 'now');
  setSplit(split ? null : MODES.includes(last) ? last : 'now');
};
$('sideX').onclick = () => setSplit(null);
for (const b of $('sideSeg').children) b.onclick = () => setSplit(b.dataset.mode);
$('sideNew').onclick = () => pickMusic(null);
addEventListener('resize', () => { if (fitWide()) applySplit(); else paintLayout(); });

// ---------- the player bar and the ambience controls (Settings › Player bar, Settings › Ambience) ----------
// Both are one set of controls, moved and restyled rather than copied, so every slider, switch, sheet and the
// lock screen stay wired as they are.
// The player bar (#foot): 'full' and 'compact' are the same player, compact slimmer. On a wide screen it's a dock
// across the window, at the bottom or under the header (barPlace 'bottom' | 'top'): the song on the left, the
// buttons over the waveform in the middle, the tools and the levels on the right. On a narrow one it's at the
// bottom, with the tools and the levels behind ⋯ (#barMore). 'hidden' leaves only a small button at the bottom
// right (#barFab) that brings the player up over the app. Full screen and DJ mode always have the full one.
// The ambience (#amb): 'full' is its own row in the player (narrow screens; the dock always has it slim);
// 'compact' is slim, beside the volume ('under'), or its own slim column beside the songs ('side', wide screens
// only); 'hidden' leaves it only in the ambience sheet. A new place is one more branch here.
const AMB_BARS = ['full', 'compact', 'hidden'], AMB_PLACES = ['under', 'side'], BAR_PLACES = ['bottom', 'top'];
let ambBar = store.get('ambBar', 'full'), ambPlace = store.get('ambPlace', 'under');
if (!AMB_BARS.includes(ambBar)) ambBar = 'full';
if (!AMB_PLACES.includes(ambPlace)) ambPlace = 'under';
let bar = store.get('bar', 'full'), barPlace = store.get('barPlace', 'bottom'), barOpen = false;
if (!AMB_BARS.includes(bar)) bar = 'full';
// 'under' (the compact card) and 'side' (the column at the right) were the compact bar's places before the dock
if (!BAR_PLACES.includes(barPlace)) { barPlace = 'bottom'; store.set('barPlace', barPlace); }
function placeAmb() {
  const box = $('amb'), music = !$('music').hidden, body = document.body, levels = $('levels');
  const look = fullOn || djOn ? 'full' : bar;
  if (look !== 'hidden') barOpen = false;
  for (const w of AMB_BARS) body.classList.toggle('bar-' + w, w === look);
  body.classList.toggle('bar-open', barOpen);
  body.classList.toggle('bar-slim', look !== 'full');
  body.classList.toggle('bar-top', look !== 'hidden' && barPlace === 'top' && wide.matches);  // full screen too
  const where = ambBar === 'hidden' ? 'sheet' : ambBar === 'compact' && ambPlace === 'side' && wide.matches && !fullOn ? 'side'
    : ambBar === 'full' && look === 'full' && !wide.matches && !fullOn ? 'full' : 'slim';
  for (const w of ['full', 'side', 'sheet', 'slim']) body.classList.toggle('amb-' + w, w === where);
  let parent = levels, before = null;
  if (where === 'sheet') { before = $('builtins'); parent = before.parentNode; }
  else if (where === 'side') parent = $('split');
  if (box.parentNode !== parent || box.nextSibling !== before) parent.insertBefore(box, before);
  // nothing left in the bar (no song, no volume slider on iPhone): no empty strip at the bottom
  const empty = !music && $('vol').hidden && parent !== levels;
  footer.hidden = empty;
  $('barFab').hidden = look !== 'hidden' || barOpen || empty;
  if (!music) $('fabName').textContent = '';
  paintLayout();
}
function setBar(v) { bar = v; store.set('bar', v); placeAmb(); paintAmbSet(); }
function setBarPlace(v) { barPlace = v; store.set('barPlace', v); placeAmb(); paintAmbSet(); }
// The hidden bar, brought up over the app (and put away again by its ×, Esc, or a tap anywhere else).
function openBar(on) {
  barOpen = on && bar === 'hidden' && !fullOn;
  placeAmb();
}
$('barFab').onclick = () => openBar(true);
$('barX').onclick = () => { openBar(false); $('barFab').focus({ preventScroll: true }); };
document.addEventListener('pointerdown', e => {
  if (barOpen && !e.target.closest('footer, #barFab, .sheet')) openBar(false);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && barOpen && !tempo.open && !cueShown && !document.querySelector('.sheet.open')) openBar(false);
});
function paintPlaying(on) {
  playBtn.classList.toggle('playing', on);
  $('vizPlay').classList.toggle('playing', on);
  $('vizPlay').setAttribute('aria-label', on ? 'Pause (Space)' : 'Play (Space)');
  $('barFab').classList.toggle('playing', on);
}
// ⋯ on a narrow screen: the tools (Tempo, Cue, EQ, Mix, Up next, full screen) and the levels. A dot on it while
// something in there is on (a tempo, a loop, the EQ), since those buttons show it only while it's open.
function showMore(on) {
  footer.classList.toggle('more', on);
  $('barMore').setAttribute('aria-expanded', on);
  store.set('barMore', on);
}
$('barMore').onclick = () => showMore(!footer.classList.contains('more'));
showMore(store.get('barMore', false));
function paintMore() {
  $('barMore').classList.toggle('act', ['tempoOpen', 'eqOpen'].some(id => $(id).classList.contains('act')) || $('cueOpen').classList.contains('looping'));
}
$('barQ').onclick = () => $('qBtn').click();
$('barArt').onclick = () => setFull(!fullOn);
function setAmbBar(v) { ambBar = v; store.set('ambBar', v); placeAmb(); paintAmbSet(); }
function setAmbPlace(v) { ambPlace = v; store.set('ambPlace', v); placeAmb(); paintAmbSet(); }
function paintAmbSet() {
  for (const b of $('barSeg').children) b.setAttribute('aria-pressed', b.dataset.v === bar);
  for (const b of $('barPlaceSeg').children) b.setAttribute('aria-pressed', b.dataset.v === barPlace);
  $('barPlaceRow').hidden = bar === 'hidden';
  $('setBarHint').textContent = {
    full: 'The song with its cover, Back, Play, Next and Shuffle over the waveform, and Tempo, Cue, EQ, Mix, volume and ambience beside them. On a phone those are behind ⋯.',
    compact: 'The same player, slimmer. On a phone a card at the bottom, the buttons beside the waveform.',
    hidden: 'Only a small button at the bottom right, which brings the player up. Headphone and lock-screen controls still work.',
  }[bar];
  for (const b of $('ambBarSeg').children) b.setAttribute('aria-pressed', b.dataset.v === ambBar);
  for (const b of $('ambPlaceSeg').children) b.setAttribute('aria-pressed', b.dataset.v === ambPlace);
  $('ambPlaceRow').hidden = ambBar !== 'compact';
  $('setAmbHint').textContent = {
    full: 'The sound, its level and a switch, by the volume. On a phone it gets a row of its own.',
    compact: 'The same controls, slimmer.',
    hidden: 'Nothing in the player bar. Ambience sounds, above, has the level and the switch.',
  }[ambBar];
  $('setAmbName').textContent = ambSel ? ambSel.name + (ambOn ? ' · on' : '') : 'None';
}
for (const b of $('ambBarSeg').children) b.onclick = () => setAmbBar(b.dataset.v);
for (const b of $('barSeg').children) b.onclick = () => setBar(b.dataset.v);
for (const b of $('barPlaceSeg').children) b.onclick = () => setBarPlace(b.dataset.v);
for (const b of $('ambPlaceSeg').children) b.onclick = () => setAmbPlace(b.dataset.v);
$('setAmb').onclick = () => { closeSheet($('setSheet')); openSheet('ambSheet'); };

// ---------- layout: resizing and moving the panes (wide screens; Settings › Player bar › Reset layout) ----------
// Like Blender or VS Code: the border between the songs and the second pane, and the player's edge, are dragged
// to resize them (double-click puts one back; the arrow keys work on them too). The second pane (by its grip or
// its tabs), the songs (by the grip in their bar) and the player (by its grip) are dragged to another place, with
// a preview of the part of the window they'd take; Esc cancels. Nothing is copied or rebuilt: #split is a CSS grid
// whose areas swap (body.side-right / -left / -bottom / -top, --side-sz on #split), and the player is the same
// footer at the top or the bottom (barPlace, the setting in Settings › Player bar).
// Kept per device as store 'layout': for the second pane ('side': Now playing, Two playlists, Up next) and for the
// playlists ('lists') a place and a size, across ('w') and down ('h'), as a share of the panes' room (null: as at
// the start); and the player's waveform height, full and compact ('wh', px; null: as at the start). Full screen
// has its own ('full', see "full screen's parts" below). Phones and narrow windows (no body.wide) get none of it,
// and keep their layout.
const POS = ['right', 'left', 'bottom', 'top'], OPP = { right: 'left', left: 'right', bottom: 'top', top: 'bottom' };
const WH = [16, 110];  // the player's waveform, px
const MIN = { w: { side: 340, lists: 220, main: 340 }, h: { side: 190, lists: 160, main: 200 } };  // px, so nothing gets unusable
const LAY0 = () => ({ side: { pos: 'right', w: null, h: null }, lists: { pos: 'left', w: null, h: null }, wh: { full: null, compact: null },
  full: { cover: 'left', cw: null, ch: null, list: 'right', lw: null, wh: null } });
const lay = (() => {  // what's stored, anything odd in it (an older or broken one) left at the start
  const s = store.get('layout', null), l = LAY0(), frac = v => typeof v === 'number' && v > 0.04 && v < 0.96 ? v : null;
  if (s && typeof s === 'object') {
    for (const g of ['side', 'lists']) {
      const o = s[g];
      if (o && typeof o === 'object') { if (POS.includes(o.pos)) l[g].pos = o.pos; l[g].w = frac(o.w); l[g].h = frac(o.h); }
    }
    for (const k of ['full', 'compact']) { const v = s.wh?.[k]; if (typeof v === 'number' && v >= WH[0] && v <= WH[1]) l.wh[k] = Math.round(v); }
    const f = s.full;
    if (f && typeof f === 'object') {
      if (POS.includes(f.cover)) l.full.cover = f.cover;
      if (f.list === 'left' || f.list === 'right') l.full.list = f.list;
      l.full.cw = frac(f.cw); l.full.ch = frac(f.ch); l.full.lw = frac(f.lw);
      if (typeof f.wh === 'number' && f.wh >= WH[0] && f.wh <= WH[1]) l.full.wh = Math.round(f.wh);
    }
  }
  return l;
})();
const saveLay = () => store.set('layout', lay);
const grp = () => split === 'lists' ? 'lists' : 'side';
const across = p => p === 'left' || p === 'right';
// The second pane above or below the songs needs the height for both; else it waits at the side.
const roomDown = () => innerHeight / (zoomOf('z') * zoomOf('z-list')) >= 620;
const posOf = (g = grp()) => across(lay[g].pos) || roomDown() ? lay[g].pos : g === 'lists' ? 'left' : 'right';
const splitOn = () => wide.matches && !!split && !fullOn;
function sideSize(g, p) {
  const ax = across(p) ? 'w' : 'h', f = lay[g][ax], m = MIN[ax];
  return f == null ? null : `clamp(${m[g]}px, ${(f * 100).toFixed(2)}%, calc(100% - ${m.main}px))`;
}
function paintLayout() {
  const body = document.body, g = grp(), p = splitOn() ? posOf(g) : null, sp = $('split'), d = $('splitDiv');
  for (const q of POS) body.classList.toggle('side-' + q, q === p);
  const sz = p && sideSize(g, p);
  if (sz) sp.style.setProperty('--side-sz', sz); else sp.style.removeProperty('--side-sz');
  d.setAttribute('aria-orientation', p && !across(p) ? 'horizontal' : 'vertical');
  const f = p && lay[g][across(p) ? 'w' : 'h'];
  d.setAttribute('aria-valuenow', Math.round((f || (g === 'lists' && across(p) ? 0.3 : 0.5)) * 100));
  // the player: its waveform's height (and with it the cover's), full or compact, or in full screen
  const look = dockLook(), wh = look ? whOf(look) : !fullOn && bar !== 'hidden' && lay.wh[bar];
  body.classList.toggle('dock-sized', !!wh);
  if (wh) body.style.setProperty('--dock-wh', wh + 'px'); else body.style.removeProperty('--dock-wh');
  $('dockDiv').setAttribute('aria-valuenow', wh || (fullOn ? 44 : bar === 'compact' ? 22 : 32));
  paintFsLayout();
}
$('splitDiv').setAttribute('aria-valuemin', 0); $('splitDiv').setAttribute('aria-valuemax', 100);
$('dockDiv').setAttribute('aria-valuemin', WH[0]); $('dockDiv').setAttribute('aria-valuemax', WH[1]);

// Dragging a border: pointer capture, one update per frame. start(dx, dy → …) gives { move(dx, dy), done(kept) }
// or nothing; move gets how far the pointer is from where it went down.
function resizer(el, start) {
  el.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    const s = start(); if (!s) return;
    e.preventDefault();
    const id = e.pointerId, x0 = e.clientX, y0 = e.clientY; let raf = 0, last = null;
    try { el.setPointerCapture(id); } catch {}
    el.classList.add('on');
    const move = ev => {
      if (ev.pointerId !== id) return;
      last = ev;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; s.move(last.clientX - x0, last.clientY - y0); });
    };
    const end = kept => {
      cancelAnimationFrame(raf);
      if (kept && last) s.move(last.clientX - x0, last.clientY - y0);
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', cancel);
      removeEventListener('keydown', esc, true);
      try { el.releasePointerCapture(id); } catch {}
      el.classList.remove('on'); document.body.classList.remove('resizing', 'rows');
      s.done(kept);
    };
    const up = ev => { if (ev.pointerId === id) end(true); };
    const cancel = ev => { if (ev.pointerId === id) end(false); };
    const esc = ev => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopImmediatePropagation(); end(false); } };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', cancel);
    addEventListener('keydown', esc, true);
  });
}
// the second pane's share of the panes' room, as it is now (after the limits)
function sideShare(ax) {
  const r = $('split').getBoundingClientRect(), s = $('side').getBoundingClientRect();
  return ax === 'w' ? s.width / r.width : s.height / r.height;
}
resizer($('splitDiv'), () => {
  if (!splitOn()) return null;
  const g = grp(), p = posOf(g), ax = across(p) ? 'w' : 'h', was = lay[g][ax];
  const r = $('split').getBoundingClientRect(), s = $('side').getBoundingClientRect();
  const room = ax === 'w' ? r.width : r.height, size0 = ax === 'w' ? s.width : s.height;
  document.body.classList.add('resizing'); document.body.classList.toggle('rows', ax === 'h');
  return {
    move(dx, dy) {
      const want = size0 + { right: -dx, left: dx, bottom: -dy, top: dy }[p];
      lay[g][ax] = Math.min(0.95, Math.max(0.05, want / room));
      $('split').style.setProperty('--side-sz', sideSize(g, p));
    },
    done(kept) {
      lay[g][ax] = kept ? sideShare(ax) : was;
      if (kept) saveLay();
      paintLayout();
    },
  };
});
$('splitDiv').ondblclick = () => { const g = grp(); lay[g][across(posOf(g)) ? 'w' : 'h'] = null; saveLay(); paintLayout(); };
$('splitDiv').onkeydown = e => {
  const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!k || !splitOn()) return;
  e.preventDefault();
  const g = grp(), p = posOf(g), ax = across(p) ? 'w' : 'h';
  const by = { right: -k[0], left: k[0], bottom: -k[1], top: k[1] }[p];
  if (!by) return;
  lay[g][ax] = Math.min(0.95, Math.max(0.05, (lay[g][ax] ?? sideShare(ax)) + by * 0.02));
  paintLayout(); lay[g][ax] = sideShare(ax); saveLay(); paintLayout();
};
// the player's edge: up (at the bottom) or down (at the top) makes the waveform and the cover bigger
// (full screen keeps its own: 'fs', stored in lay.full.wh)
function dockLook() {
  if (!wide.matches || djOn) return null;
  if (fullOn) return vizBig ? null : 'fs';
  return bar === 'full' || bar === 'compact' ? bar : null;
}
const whOf = look => look === 'fs' ? lay.full.wh : lay.wh[look];
const whSet = (look, v) => { if (look === 'fs') lay.full.wh = v; else lay.wh[look] = v; };
const whNow = () => parseFloat(getComputedStyle(footer).getPropertyValue('--wh')) || 32;
resizer($('dockDiv'), () => {
  const look = dockLook(); if (!look) return null;
  const was = whOf(look), wh0 = whNow(), k = zoomOf('z') * zoomOf('z-bar'), top = document.body.classList.contains('bar-top');
  document.body.classList.add('resizing', 'rows');
  return {
    move(dx, dy) {
      whSet(look, Math.round(Math.min(WH[1], Math.max(WH[0], wh0 + (top ? dy : -dy) / k))));
      paintLayout();
    },
    done(kept) { if (kept) saveLay(); else { whSet(look, was); paintLayout(); } },
  };
});
$('dockDiv').ondblclick = () => { const look = dockLook(); if (look) { whSet(look, null); saveLay(); paintLayout(); } };
$('dockDiv').onkeydown = e => {
  const look = dockLook(), d = { ArrowUp: 1, ArrowDown: -1 }[e.key];
  if (!look || !d) return;
  e.preventDefault();
  const top = document.body.classList.contains('bar-top');
  whSet(look, Math.round(Math.min(WH[1], Math.max(WH[0], whNow() + (top ? -d : d) * 4)))); saveLay(); paintLayout();
};

// Full screen's parts (wide screens): the cover with the song's details, the lyrics, the playlist at the side, and
// the player (above: barPlace, and its own height). #sideNow is a grid whose areas swap (body.fs-cover-left / -right /
// -top / -bottom: where the cover is, the lyrics take the other side) with the cover's size as --fs-c; the playlist
// is the same column at either side (body.fs-list-left / -right) with its width as --fs-l on .fsbody. Kept in
// lay.full: the cover's place and its share of the song's room across ('cw') and down ('ch'), the playlist's side and
// its share of the width ('lw'), the player's waveform there ('wh', px). Nothing is moved in the page for any of it.
const FS_WHO = new Set(['cover', 'lyrics', 'list']);
const FS_MIN = { w: { c: 240, l: 280, list: 200, now: 440 }, h: { c: 150, l: 230 } };  // px
const FS_GAP = { w: 40, h: 22 };  // the border's track between the cover and the lyrics
const fsOn = () => fullOn && wide.matches && !vizBig;
// above or below each other only with the height for both; else the cover waits at the left (its place kept)
const fsRows = () => innerHeight / zoomOf('z') >= 640;
const fsCoverAt = () => across(lay.full.cover) || fsRows() ? lay.full.cover : 'left';
const fsAx = p => across(p) ? 'w' : 'h';
const fsFrac = v => Math.min(0.95, Math.max(0.05, v));
function fsCoverSize(ax) {
  const f = lay.full['c' + ax], m = FS_MIN[ax];
  return f == null ? null : `clamp(${m.c}px, ${(f * 100).toFixed(2)}%, calc(100% - ${m.l + FS_GAP[ax]}px))`;
}
function paintFsLayout() {
  const body = document.body, on = fsOn(), p = on ? fsCoverAt() : null, np = $('sideNow'), fb = $('fsBody');
  for (const q of POS) body.classList.toggle('fs-cover-' + q, q === p);
  for (const q of ['left', 'right']) body.classList.toggle('fs-list-' + q, on && lay.full.list === q);
  const sz = p && fsCoverSize(fsAx(p)), lw = on && lay.full.lw;
  if (sz) np.style.setProperty('--fs-c', sz); else np.style.removeProperty('--fs-c');
  if (lw) fb.style.setProperty('--fs-l', `clamp(${FS_MIN.w.list}px, ${(lw * 100).toFixed(2)}%, calc(100% - ${FS_MIN.w.now}px))`);
  else fb.style.removeProperty('--fs-l');
  $('fsDivC').setAttribute('aria-orientation', p && !across(p) ? 'horizontal' : 'vertical');
  $('fsDivC').setAttribute('aria-valuenow', Math.round((p && lay.full['c' + fsAx(p)] || (p && !across(p) ? 0.42 : 0.47)) * 100));
  $('fsListDiv').setAttribute('aria-valuenow', Math.round((lay.full.lw || 0.26) * 100));
}
for (const id of ['fsDivC', 'fsListDiv']) { $(id).setAttribute('aria-valuemin', 0); $(id).setAttribute('aria-valuemax', 100); }
// The song's room (#sideNow inside its padding) and the cover's part of it, as they are now (after the limits).
function fsShare(ax) {
  const np = $('sideNow'), r = np.getBoundingClientRect(), c = np.querySelector('.npcol').getBoundingClientRect();
  if (ax === 'h') return { room: r.height, size: c.height };
  const cs = getComputedStyle(np), k = r.width / (np.offsetWidth || r.width);
  return { room: r.width - (parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)) * k, size: c.width };
}
const fsListShare = () => $('fsList').getBoundingClientRect().width / $('fsBody').getBoundingClientRect().width;
resizer($('fsDivC'), () => {
  if (!fsOn()) return null;
  const p = fsCoverAt(), ax = fsAx(p), key = 'c' + ax, was = lay.full[key], { room, size } = fsShare(ax);
  document.body.classList.add('resizing'); document.body.classList.toggle('rows', ax === 'h');
  return {
    move(dx, dy) {
      lay.full[key] = fsFrac((size + { left: dx, right: -dx, top: dy, bottom: -dy }[p]) / room);
      $('sideNow').style.setProperty('--fs-c', fsCoverSize(ax));
    },
    done(kept) {
      if (kept) { const n = fsShare(ax); lay.full[key] = fsFrac(n.size / n.room); saveLay(); } else lay.full[key] = was;
      paintLayout();
    },
  };
});
resizer($('fsListDiv'), () => {
  if (!fsOn() || !$('fsList').classList.contains('open')) return null;
  const was = lay.full.lw, w0 = $('fsList').getBoundingClientRect().width, room = $('fsBody').getBoundingClientRect().width;
  const left = lay.full.list === 'left';
  document.body.classList.add('resizing');
  return {
    move(dx) { lay.full.lw = fsFrac((w0 + (left ? dx : -dx)) / room); paintFsLayout(); },
    done(kept) { if (kept) { lay.full.lw = fsFrac(fsListShare()); saveLay(); } else lay.full.lw = was; paintLayout(); },
  };
});
$('fsDivC').ondblclick = () => { if (fsOn()) { lay.full['c' + fsAx(fsCoverAt())] = null; saveLay(); paintLayout(); } };
$('fsListDiv').ondblclick = () => { if (fsOn()) { lay.full.lw = null; saveLay(); paintLayout(); } };
$('fsDivC').onkeydown = e => {
  const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!k || !fsOn()) return;
  const p = fsCoverAt(), ax = fsAx(p), by = { left: k[0], right: -k[0], top: k[1], bottom: -k[1] }[p];
  if (!by) return;
  e.preventDefault();
  const n = fsShare(ax);
  lay.full['c' + ax] = fsFrac(n.size / n.room + by * 0.02); paintLayout();
  const m = fsShare(ax); lay.full['c' + ax] = fsFrac(m.size / m.room); saveLay(); paintLayout();
};
$('fsListDiv').onkeydown = e => {
  const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!d || !fsOn()) return;
  e.preventDefault();
  lay.full.lw = fsFrac(fsListShare() + (lay.full.list === 'left' ? d : -d) * 0.02); paintLayout();
  lay.full.lw = fsFrac(fsListShare()); saveLay(); paintLayout();
};
// Moving them (by their grips): the cover and the lyrics swap round within the song's room, the playlist goes to
// either side. The zone is where the cover goes (for the lyrics too, like the songs and the second pane above).
function fsZone(who, x, y) {
  if (who === 'list') { const r = $('fsBody').getBoundingClientRect(); return x < r.left + r.width / 2 ? 'left' : 'right'; }
  const r = $('sideNow').getBoundingClientRect();
  const u = Math.min(1, Math.max(0, (x - r.left) / r.width)), v = Math.min(1, Math.max(0, (y - r.top) / r.height));
  const near = { left: u, right: 1 - u };
  if (fsRows()) Object.assign(near, { top: v, bottom: 1 - v });
  const edge = Object.keys(near).reduce((a, b) => near[b] < near[a] ? b : a);
  return who === 'cover' ? edge : OPP[edge];
}
function fsPaintPrev(who, zone) {
  const el = $('fsPrev');
  el.hidden = !zone;
  if (!zone) return;
  const fb = $('fsBody').getBoundingClientRect(), pc = v => (v * 100).toFixed(2) + '%';
  let box;  // left, top, width, height: shares of .fsbody
  if (who === 'list') {
    const f = $('fsList').classList.contains('open') ? fsListShare() : lay.full.lw || 0.26;
    box = [zone === 'left' ? 0 : 1 - f, 0, f, 1];
  } else {
    const r = $('sideNow').getBoundingClientRect(), L = (r.left - fb.left) / fb.width, T = (r.top - fb.top) / fb.height;
    const Wf = r.width / fb.width, Hf = r.height / fb.height, ax = fsAx(zone), f = lay.full['c' + ax] ?? (ax === 'w' ? 0.47 : 0.42);
    const at = who === 'cover' ? zone : OPP[zone], share = who === 'cover' ? f : 1 - f;
    box = across(at) ? [at === 'left' ? L : L + Wf * (1 - share), T, Wf * share, Hf]
      : [L, at === 'top' ? T : T + Hf * (1 - share), Wf, Hf * share];
  }
  Object.assign(el.style, { left: `calc(${pc(box[0])} + 6px)`, top: `calc(${pc(box[1])} + 6px)`,
    width: `calc(${pc(box[2])} - 12px)`, height: `calc(${pc(box[3])} - 12px)` });
  el.firstChild.textContent = { cover: 'Cover and details here', lyrics: 'Lyrics here', list: 'Playlist here' }[who];
}
function fsMove(who, zone) {
  const k = who === 'list' ? 'list' : 'cover';
  if (lay.full[k] !== zone) { lay.full[k] = zone; saveLay(); paintLayout(); }
}

// Moving a pane or the player: from its grip at once, from the second pane's tabs after a few pixels (so a tap
// still picks a tab). The preview shows the part of the window it would take; letting go there moves it.
const SIDE_NAME = { now: 'Now playing', lists: 'Playlists', two: 'Second playlist', queue: 'Up next' };
function zoneOf(who, x, y) {
  if (FS_WHO.has(who)) return fsZone(who, x, y);
  if (who === 'dock') return y < innerHeight / 2 ? 'top' : 'bottom';
  const r = $('split').getBoundingClientRect();
  const u = Math.min(1, Math.max(0, (x - r.left) / r.width)), v = Math.min(1, Math.max(0, (y - r.top) / r.height));
  const near = { left: u, right: 1 - u };
  if (roomDown()) Object.assign(near, { top: v, bottom: 1 - v });
  const edge = Object.keys(near).reduce((a, b) => near[b] < near[a] ? b : a);
  return who === 'side' ? edge : OPP[edge];  // where the second pane goes
}
function paintAreaPrev(who, zone) {
  if (FS_WHO.has(who)) return fsPaintPrev(who, zone);
  if (who === 'dock') {
    const el = $('dockPrev');
    el.hidden = !zone;
    if (!zone) return;
    const z = zoomOf('z'), h = footer.getBoundingClientRect().height / z;
    el.style.height = h + 'px';
    el.style.top = zone === 'top' ? document.querySelector('header').getBoundingClientRect().bottom / z + 'px' : 'auto';
    el.style.bottom = zone === 'top' ? 'auto' : '0px';
    el.firstChild.textContent = zone === 'top' ? 'Player at the top' : 'Player at the bottom';
    return;
  }
  const el = $('dropPrev');
  el.hidden = !zone;
  if (!zone) return;
  // the second pane's part at that edge, at the size it had there; for the songs, the rest
  const g = grp(), ax = across(zone) ? 'w' : 'h', f = lay[g][ax] ?? (g === 'lists' && ax === 'w' ? 0.3 : 0.5);
  const at = who === 'side' ? zone : OPP[zone], share = who === 'side' ? f : 1 - f, pc = v => (v * 100).toFixed(2) + '%';
  Object.assign(el.style, across(at)
    ? { top: '6px', height: 'calc(100% - 12px)', width: `calc(${pc(share)} - 12px)`, left: at === 'left' ? '6px' : `calc(${pc(1 - share)} + 6px)` }
    : { left: '6px', width: 'calc(100% - 12px)', height: `calc(${pc(share)} - 12px)`, top: at === 'top' ? '6px' : `calc(${pc(1 - share)} + 6px)` });
  el.firstChild.textContent = (who === 'side' ? SIDE_NAME[split] || 'Second pane' : 'Songs') + ' here';
}
function moveArea(who, zone) {
  if (FS_WHO.has(who)) return fsMove(who, zone);
  if (who === 'dock') { if (zone !== barPlace) setBarPlace(zone); return; }
  const g = grp();
  if (lay[g].pos !== zone) { lay[g].pos = zone; saveLay(); paintLayout(); }
}
function mover(el, who, slack) {
  el.addEventListener('pointerdown', e => {
    if (e.button > 0 || !wide.matches || (who === 'dock' ? !fullOn && bar === 'hidden' : FS_WHO.has(who) ? !fsOn() : !splitOn())) return;
    if (!slack) e.preventDefault();
    const id = e.pointerId, x0 = e.clientX, y0 = e.clientY;
    let on = false, zone = null, raf = 0, last = e;
    const move = ev => {
      if (ev.pointerId !== id) return;
      last = ev;
      if (!on) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < (slack ? 8 : 3)) return;
        on = true;
        try { el.setPointerCapture(id); } catch {}
        document.body.classList.add('moving');
        showPop(null);
      }
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; zone = zoneOf(who, last.clientX, last.clientY); paintAreaPrev(who, zone); });
    };
    const finish = kept => {
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel);
      removeEventListener('keydown', esc, true);
      if (!on) return;
      try { el.releasePointerCapture(id); } catch {}
      document.body.classList.remove('moving');
      paintAreaPrev(who, null);
      // a drag isn't a tap: no click on the tab or the grip it started from
      const eat = ev => { ev.stopPropagation(); ev.preventDefault(); };
      addEventListener('click', eat, true); setTimeout(() => removeEventListener('click', eat, true), 0);
      if (kept && zone) moveArea(who, zone);
    };
    const up = ev => { if (ev.pointerId !== id) return; if (on) zone = zoneOf(who, ev.clientX, ev.clientY); finish(true); };
    const cancel = ev => { if (ev.pointerId === id) finish(false); };
    const esc = ev => { if (ev.key === 'Escape' && on) { ev.preventDefault(); ev.stopImmediatePropagation(); finish(false); } };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', cancel);
    addEventListener('keydown', esc, true);
  });
}
mover($('sideGrip'), 'side', 0);
mover($('sideSeg'), 'side', 1);
mover($('mainGrip'), 'main', 0);
mover($('dockGrip'), 'dock', 0);
mover($('fsCoverGrip'), 'cover', 0);
mover($('fsLyrGrip'), 'lyrics', 0);
mover($('fsListGrip'), 'list', 0);
// a grip with the keyboard: the arrow keys move it; a tap says how it works
const gripKeys = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' };
const GRIP_SAYS = {
  dock: 'Drag the player to the top or the bottom (or use the arrow keys).',
  side: 'Drag to move this pane: to either side, the top or the bottom (or use the arrow keys). Esc cancels.',
  main: 'Drag to move the songs: to either side, the top or the bottom (or use the arrow keys). Esc cancels.',
  cover: 'Drag to move the cover and details: beside the lyrics, above or below them (or use the arrow keys). Esc cancels.',
  lyrics: 'Drag to move the lyrics: beside the cover, above or below it (or use the arrow keys). Esc cancels.',
  list: 'Drag the playlist to the left or the right (or use the arrow keys). Esc cancels.',
};
for (const [id, who] of [['sideGrip', 'side'], ['mainGrip', 'main'], ['dockGrip', 'dock'],
  ['fsCoverGrip', 'cover'], ['fsLyrGrip', 'lyrics'], ['fsListGrip', 'list']]) {
  $(id).onkeydown = e => {
    const to = gripKeys[e.key];
    const ok = to && (who === 'dock' ? !across(to) : who === 'list' ? fsOn() && across(to)
      : FS_WHO.has(who) ? fsOn() && (across(to) || fsRows()) : splitOn() && (across(to) || roomDown()));
    if (!ok) return;
    e.preventDefault();
    moveArea(who, who === 'main' || who === 'lyrics' ? OPP[to] : to);
  };
  $(id).onclick = () => toast(GRIP_SAYS[who]);
}
function resetLayout() {
  Object.assign(lay, LAY0()); saveLay();
  if (barPlace !== 'bottom') setBarPlace('bottom'); else paintLayout();
  toast('The panes and the player are back where they started.');
}
$('layReset').onclick = resetLayout;

function renderSide() {
  if (mode('lists')) renderSideLists();
  else if (mode('two')) renderSideTwo();
  else if (mode('queue')) paintQ();
}

// The playlists pane: a row for each, with its covers. Tapping one shows its songs on the right; a song
// dropped on one is added to it.
function renderSideLists() {
  const ul = $('sidePls'), top = ul.scrollTop;
  sideArt.clear();
  ul.textContent = '';
  for (const pl of lists) {
    const li = document.createElement('li');
    li.className = 'plrow' + (pl === view ? ' on' : '') + (pl === playing ? ' playing' : '');
    li.innerHTML = '<button class="open"><span class="art"></span><span class="txt"><b></b><small></small></span></button>';
    const open = li.firstChild, [box, txt] = open.children;
    nameOf(txt.firstChild, pl);
    txt.lastChild.textContent = plStats(pl);
    if (pl === view) open.setAttribute('aria-current', 'true');
    box.style.setProperty('--h', hue(pl.name));
    paintArt(box, plArtSeen.get(pl) || []);
    sideArt.add(box, async () => paintArt(box, await plArt(pl)));
    open.onclick = () => { $('warn').hidden = true; showPl(pl); };
    if (!pl.rules) dropPl.set(li, pl);  // a smart playlist picks its own songs
    ul.appendChild(li);
  }
  ul.scrollTop = top;
}

// The two-playlists pane: another playlist's songs, picked from a menu, to drag songs to and from.
function renderSideTwo() {
  if (!lists.includes(sidePl)) {
    const id = store.get('sidePl', null);
    sidePl = lists.find(p => p.id === id) || lists.find(p => p !== view) || lists[0] || null;
  }
  const sel = $('sidePick'), ul = $('sideList'), top = ul.scrollTop, pl = sidePl;
  sel.textContent = '';
  lists.forEach((p, i) => sel.add(new Option(p.name, i, false, p === pl)));
  sel.disabled = !lists.length;
  $('sideInfo').textContent = pl ? plStats(pl) : '';
  ul.textContent = '';
  if (pl) blobs(pl);  // so a tap plays straight away, which iOS needs
  sideInfo.clear();
  pl?.tracks.forEach((t, i) => {
    const li = document.createElement('li');
    songRow(li, t, i, sideInfo);
    const v = li.querySelector('.v');
    paintVibe(v, t);
    v.onclick = e => { e.stopPropagation(); openVibe(t); };
    li.oncontextmenu = e => { e.preventDefault(); openVibe(t); };
    if (!playable(t)) li.classList.add('bad');
    li.onclick = () => tapTrack(pl, t, 'side');
    draggable(li, t, pl, 'side');
    ul.appendChild(li);
  });
  if (!pl?.tracks.length) {
    const li = document.createElement('li');
    li.className = 'none'; li.textContent = pl ? 'No songs yet. Drag some in from the left.' : 'No playlists yet.';
    ul.appendChild(li);
  }
  ul.scrollTop = top;
  paintSide();
}
$('sidePick').onchange = e => {
  sidePl = lists[+e.target.value] || null;
  store.set('sidePl', sidePl?.id ?? null);
  $('sideList').scrollTop = 0;
  renderSideTwo();
};

function paintSide() {
  if (!mode('two') || !sidePl) return;
  const t = current();
  [...$('sideList').children].forEach((li, i) => li.classList.toggle('on', sidePl === playing && sidePl.tracks[i] === t));
}

// ---------- dragging songs to another playlist ----------
// With two playlists side by side, a song dragged across is added to the other one; with the playlists
// pane open, to the playlist it's dropped on. A mouse drags a whole row. Touch drags the grip at its end,
// so swiping still scrolls; tapping the grip adds the song to the other playlist straight away.
const GRIP = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/>'
  + '<circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>';
const dropPl = new WeakMap();  // a row of the playlists pane → its playlist
let drag = null, dragClick = false;
const otherPl = pane => mode('two') ? (pane === 'main' ? sidePl : view) : null;

function draggable(li, t, from, pane) {
  if (!mode('two') && !mode('lists') && !mode('queue') && !djOn) return;
  const g = document.createElement('button'), to = otherPl(pane);
  g.className = 'grip'; g.innerHTML = GRIP;
  g.title = to ? `Drag to “${to.name}”, or click to add it there` : 'Drag onto a playlist to add it there';
  g.setAttribute('aria-label', to ? `Add to “${to.name}”` : 'Drag onto a playlist');
  if (djOn && !mode('two') && !mode('lists')) g.title = 'Drag onto a deck to load it there';
  if (mode('queue')) { g.title = 'Drag to Up next, or click to add it there'; g.setAttribute('aria-label', 'Add to Up next'); }
  g.onclick = e => {
    e.stopPropagation();
    if (mode('queue')) return qAdd(t);
    if (djOn && !mode('two') && !mode('lists')) return djTap(from, t, pane);
    const pl = otherPl(pane);
    if (!pl) toast('Drag it onto a playlist on the left.');
    else if (pl === from) toast('Both sides show the same playlist.');
    else addTo(pl, t);
  };
  g.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); };  // a long press is the start of a drag
  g.onpointerdown = e => { if (e.button === 0) dragDown(e, t, from, pane); };
  li.appendChild(g);
  li.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button === 0 && !e.target.closest('.grip')) dragDown(e, t, from, pane);
  });
}

function dragDown(e, t, from, pane) {
  if (drag) return;
  drag = { t, from, pane, id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, on: false, ghost: null, at: null, raf: 0 };
  addEventListener('pointermove', dragMove);
  addEventListener('pointerup', dragUp);
  addEventListener('pointercancel', dragStop);
}

function dragMove(e) {
  if (!drag || e.pointerId !== drag.id) return;
  drag.x = e.clientX; drag.y = e.clientY;
  if (!drag.on) {
    if (Math.hypot(drag.x - drag.x0, drag.y - drag.y0) < 6) return;  // still a click
    drag.on = true;
    const gh = drag.ghost = document.createElement('div');
    gh.className = 'ghost';
    gh.innerHTML = '<span></span><small></small>';
    gh.firstChild.textContent = drag.t.title || clean(drag.t.name);
    document.body.append(gh);
    document.body.classList.add('dragging');
    addEventListener('keydown', dragKey);
    drag.raf = requestAnimationFrame(dragFrame);
  }
  dragOver();
}

// Each frame: the ghost follows the pointer, and a list scrolls while the pointer is near its top or bottom.
function dragFrame() {
  if (!drag?.on) return;
  drag.ghost.style.transform = `translate(${drag.x + 14}px,${drag.y + 12}px)`;
  const box = document.elementFromPoint(drag.x, drag.y)?.closest('#list, #sideList, #sidePls');
  if (box) {
    const r = box.getBoundingClientRect(), edge = 56;
    const d = drag.y < r.top + edge ? drag.y - r.top - edge : drag.y > r.bottom - edge ? drag.y - r.bottom + edge : 0;
    if (d) { box.scrollTop += d / 4; dragOver(); }
  }
  drag.raf = requestAnimationFrame(dragFrame);
}

// Lights up where the song would go, and says so on the ghost.
function dragOver() {
  const at = dropAt(drag.x, drag.y);
  if (at?.el !== drag.at?.el) { drag.at?.el.classList.remove(drag.at.cls); at?.el.classList.add(at.cls); }
  drag.at = at;
  const has = !!at?.pl && at.pl.tracks.includes(drag.t);
  drag.ghost.classList.toggle('ok', !!at && !has);
  drag.ghost.lastChild.textContent = !at ? '' : at.deck ? `Load to Deck ${'AB'[decks.indexOf(at.deck)]}` : at.q ? 'Add to Up next'
    : has ? `Already in “${at.pl.name}”` : `Add to “${at.pl.name}”`;
}

// The playlist under the pointer that the song can go into, and the element to light up.
function dropAt(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const dk = djOn && el.closest('#dj .deck');
  if (dk) return { el: dk, cls: 'drop', deck: decks[+dk.dataset.deck] };
  const qb = el.closest('#qBtn') || (mode('queue') && el.closest('#side'));
  if (qb) return { el: qb, cls: qb.id === 'qBtn' ? 'drop' : 'dropzone', q: true };
  if (!djOn && !mode('two') && !mode('lists')) return null;
  if (mode('lists')) {
    const row = el.closest('.plrow'), pl = row && dropPl.get(row);
    return pl && pl !== drag.from ? { el: row, cls: 'drop', pl } : null;
  }
  if (!mode('two')) return null;
  const pane = el.closest('#side') ? 'side' : el.closest('#mainPane') ? 'main' : null;
  const pl = pane === 'side' ? sidePl : view;
  return pane && pane !== drag.pane && pl && pl !== drag.from ? { el: $(pane === 'side' ? 'side' : 'mainPane'), cls: 'dropzone', pl } : null;
}

function dragUp(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const { on, at, t, from } = drag;
  dragStop();
  if (!on) return;
  dragClick = true;  // the click that ends a drag isn't a tap on the song
  setTimeout(() => { dragClick = false; });
  if (at?.deck) djLoad(at.deck, t, from);
  else if (at?.q) qAdd(t);
  else if (at) addTo(at.pl, t);
}

function dragStop() {
  if (!drag) return;
  removeEventListener('pointermove', dragMove);
  removeEventListener('pointerup', dragUp);
  removeEventListener('pointercancel', dragStop);
  removeEventListener('keydown', dragKey);
  cancelAnimationFrame(drag.raf);
  drag.ghost?.remove();
  drag.at?.el.classList.remove(drag.at.cls);
  document.body.classList.remove('dragging');
  drag = null;
}
const dragKey = e => { if (e.key === 'Escape') dragStop(); };
document.addEventListener('click', e => { if (dragClick) { e.stopPropagation(); e.preventDefault(); } }, true);

// Adds one song to the end of a playlist, unless it has it already.
function addTo(pl, t) {
  const name = t.title || clean(t.name);
  if (pl.rules) return toast(`“${pl.name}” is a smart playlist: its rules pick its songs.`);
  if (pl.tracks.includes(t)) return toast(`“${pl.name}” already has “${name}”.`);
  const { items } = gather([t], pl.name, pl);
  if (pl === playing && !order.includes(t)) order.push(t);
  persist(pl, items, `Added “${name}” to “${pl.name}”.`);
  render();
}

// ---------- now playing and lyrics ----------
// The song playing, big, with its words underneath. Lyrics come from the song's own tags, from an .lrc
// file picked with it, from lrclib.net (only when asked), or are typed in. Timed lyrics (LRC) light up
// line by line and scroll along as the song plays; tap a line to jump there.
const lyrText = new Map();   // track → its lyrics, '' for none
const lyrTried = new Set();  // songs already looked up online
const LYR_FROM = { file: "From the song's file", lrc: 'From its .lrc file', web: 'From lrclib.net', mine: 'Added by you' };
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let npFor, npUrl = '';       // the song the pane shows; its full-size cover
let lyr = { t: null };       // what the lyrics area shows: {t, lines | text, busy, wait, msg}
let lyrLine = -1, lyrUserAt = 0, lyrRaf = 0;

// The pane shows in split view (Now playing) and in the full-screen player.
const npOn = () => fullOn || mode('now');
function paintNow() {
  if (!npOn()) return;
  const t = current();
  paintNowMeta();
  if (fullOn) paintFsList();
  if (t === npFor) return lyrFollow();
  npFor = t;
  paintNowArt(t);
  showLyrics(t);
  if (fullOn) paintFsFacts(t);
}

function paintNowMeta() {
  if (!npOn()) return;
  const t = current();
  $('npTitle').textContent = t ? t.title || t.info?.title || clean(t.name) : 'Nothing playing';
  $('npArtist').textContent = t ? t.artist || t.info?.artist || '' : 'Tap a song to play it.';
  $('npInfo').textContent = t && (showInfo || fullOn) ? [albumLine(t.info), audioLine(t.info, true)].filter(Boolean).join(' · ') : '';
  $('npFrom').textContent = t && playing ? `From “${playing.name}”` : '';
  $('npMeta').disabled = !t;
  if (fullOn) paintVizSong();
  paintStars();
}
$('npMeta').onclick = () => openSong(current());

// The stored small cover straight away, then the full-size picture from the song itself.
async function paintNowArt(t) {
  const box = $('npArt');
  if (npUrl) { URL.revokeObjectURL(npUrl); npUrl = ''; }
  box.style.setProperty('--h', hue(t ? t.artist || t.title || t.name : ''));
  paintArt(box, t && artUrl.get(t) ? [artUrl.get(t)] : []);
  if (!t) return;
  const small = await artFor(t);
  if (npFor !== t) return;
  paintArt(box, [small]);
  if (!small || !window.Vibe?.cover) return;
  const blob = t.blob || await db.file('t' + t.id).catch(() => null);
  const pic = blob && await Vibe.cover(blob).catch(() => null);
  if (npFor !== t || !pic) return;
  npUrl = URL.createObjectURL(pic);
  paintArt(box, [npUrl]);
}

async function showLyrics(t) {
  lyr = { t, wait: true };
  paintLyrics();
  if (!t) return;
  const text = await lyricsOf(t);
  lyrView(t, text);
  if (!text && lyr.t === t && store.get('lyrAuto', false) && !lyrTried.has(t)) findOnline(t);
}

// Shows these lyrics, if t is still the song on show.
function lyrView(t, text, msg) {
  if (lyr.t !== t) return;
  lyr = { t, ...parseLyrics(text), msg };
  paintLyrics();
}

function paintLyrics() {
  const { t, lines, text, busy, wait, msg } = lyr, box = $('lyrics'), has = !!(lines || text);
  $('sideNow').classList.toggle('has-lyr', has);
  $('lyrBar').hidden = !t;
  $('lyrEdit').hidden = !has;
  $('lyrSrc').textContent = has ? (LYR_FROM[t.lyr] || '') + (lines ? '' : ' · not timed') : '';
  $('lyrNone').hidden = !t || has || !!wait || !!busy;
  box.textContent = '';
  box.className = 'lyrics' + (lines ? ' timed' : '');
  box.scrollTop = 0;
  lyrLine = -1;
  if (busy) {
    const p = document.createElement('p');
    p.className = 'msg'; p.textContent = busy;
    box.append(p);
  } else if (lines) {
    for (const l of lines) {
      const p = document.createElement('p');
      p.textContent = l.text || '♪';
      p.onclick = () => { if (lyr.t !== current()) return; seekTo(l.t); if (a.paused) start(); };
      box.append(p);
    }
    lyrFollow();
  } else if (text) {
    const d = document.createElement('div');
    d.className = 'plain'; d.textContent = text;
    box.append(d);
  }
  if (!$('lyrNone').hidden) {
    $('lyrMsg').textContent = msg || 'No lyrics for this song yet.';
    $('lyrAuto').setAttribute('aria-checked', store.get('lyrAuto', false));
  }
}

// Lights up the line being sung and keeps it in view, unless the lyrics were just scrolled by hand.
function paintLine(again) {
  const { lines, t } = lyr;
  if (!lines || t !== current() || !npOn()) return;
  const now = a.currentTime + 0.15;  // a hair early reads better
  let lo = 0, hi = lines.length - 1, at = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (lines[m].t <= now) { at = m; lo = m + 1; } else hi = m - 1; }
  if (at === lyrLine && !again) return;
  const box = $('lyrics'), ps = box.children;
  ps[lyrLine]?.classList.remove('on');
  lyrLine = at;
  ps[at]?.classList.add('on');
  const p = ps[Math.max(0, at)];
  if (p && performance.now() - lyrUserAt > 4000)
    box.scrollTo({ top: p.offsetTop - box.clientHeight * 0.38 + p.offsetHeight / 2, behavior: calm.matches ? 'auto' : 'smooth' });
}

// Keeps paintLine going every frame while the song plays and the pane is open.
function lyrFollow() {
  cancelAnimationFrame(lyrRaf);
  const tick = () => { paintLine(); lyrRaf = !a.paused && lyr.lines && npOn() ? requestAnimationFrame(tick) : 0; };
  tick();
}
// Scrolling the lyrics by hand stops them following the song for a few seconds.
for (const ev of ['wheel', 'touchmove', 'pointerdown', 'keydown'])
  $('lyrics').addEventListener(ev, () => { lyrUserAt = performance.now(); }, { passive: true });

// {lines: [{t, text}]} for timed lyrics (LRC, also with word times or an [offset:]), else {text}.
function parseLyrics(text) {
  const lines = [], plain = [];
  let offset = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    let s = raw.trim(), m;
    if ((m = s.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i))) { offset = +m[1] / 1000; continue; }
    if (/^\[[a-z]+:[^\]]*\]$/i.test(s)) continue;  // [ar:…], [ti:…] and other tags
    const times = [];
    while ((m = s.match(/^\[(\d+):(\d+(?:[.:]\d+)?)\]\s*/))) { times.push(+m[1] * 60 + parseFloat(m[2].replace(':', '.'))); s = s.slice(m[0].length); }
    s = s.replace(/<\d+:\d+(?:[.:]\d+)?>\s*/g, '').trim();
    if (times.length) for (const t of times) lines.push({ t: Math.max(0, t - offset), text: s });
    else plain.push(s);
  }
  if (lines.length >= 2) return { lines: lines.sort((x, y) => x.t - y.t) };
  const plainText = plain.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return plainText ? { text: plainText } : {};
}

// A song's lyrics: kept on the device, or read from its tags the first time ('' for none).
async function lyricsOf(t) {
  if (lyrText.has(t)) return lyrText.get(t);
  let text = t.lyr && !t.temp ? await db.file('l' + t.id).catch(() => null) : null;
  if (typeof text !== 'string' && t.lyr !== false) {  // not looked for yet, or the stored copy is gone
    const blob = t.blob || await db.file('t' + t.id).catch(() => null);
    const got = blob && window.Vibe?.lyrics ? await Vibe.lyrics(blob).catch(() => null) : null;
    if (!got) return '';                               // can't tell right now
    text = got.text;
    if (lyrText.has(t)) return lyrText.get(t);         // an .lrc file got there first
    t.lyr = text ? 'file' : false;
    if (!t.temp && library().includes(t)) {
      if (text) await db.save('l' + t.id, text).catch(() => {});
      db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
    }
  }
  if (lyrText.has(t)) return lyrText.get(t);
  text = typeof text === 'string' ? text : '';
  lyrText.set(t, text);
  return text;
}

// Keeps a song's lyrics (from 'file', 'lrc', 'web' or 'mine'). '' removes them, and then the file's own
// aren't read again.
function setLyrics(t, text, from) {
  text = String(text || '').trim();
  lyrText.set(t, text);
  t.lyr = text ? from : false;
  if (!t.temp && library().includes(t)) {
    (text ? db.save('l' + t.id, text) : db.drop('l' + t.id)).catch(() => {});
    db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
  }
  lyrView(t, text);
}

async function findOnline(t) {
  lyrTried.add(t);
  if (lyr.t === t) { lyr = { t, busy: 'Looking on lrclib.net…' }; paintLyrics(); }
  let text = '', msg = 'lrclib.net has no lyrics for this song.';
  try { text = await lrclib(t); }
  catch { msg = navigator.onLine === false ? "You're offline, so lyrics can't be looked up." : "Couldn't reach lrclib.net. Try again later."; }
  if (text) setLyrics(t, text, 'web');
  else lyrView(t, '', msg);
}

// Asks lrclib.net for a song's lyrics by its title and artist: from its tags, or from a file name like
// "Artist - Title.mp3". Prefers timed lyrics of a recording about as long as this one.
async function lrclib(t) {
  let { title, artist } = t;
  if (!title) {
    const blob = t.blob || await db.file('t' + t.id).catch(() => null);
    if (blob && window.Vibe?.lyrics) ({ title, artist } = await Vibe.lyrics(blob));
  }
  if (!title) {
    const m = clean(t.name).match(/^(.+?)\s+[-–—]\s+(.+)$/);
    [artist, title] = m ? [m[1], m[2]] : [artist, clean(t.name)];
  }
  title = tidy(title); artist = tidy(artist || '');
  const dur = t.dur || (t === current() && isFinite(a.duration) ? a.duration : 0);
  const ask = async q => {
    const r = await fetch('https://lrclib.net/api/search?' + new URLSearchParams(q));
    if (!r.ok) throw new Error('lrclib ' + r.status);
    return r.json();
  };
  let hits = artist ? await ask({ track_name: title, artist_name: artist }) : [];
  if (!hits.length) hits = await ask({ q: [artist, title].filter(Boolean).join(' ') });
  const off = h => dur && h.duration ? Math.abs(h.duration - dur) : 0;
  hits = hits.filter(h => h.syncedLyrics || h.plainLyrics).sort((x, y) => off(x) - off(y));
  const best = hits.find(h => h.syncedLyrics && off(h) <= 3) || hits[0];
  if (!best) return '';
  return best.syncedLyrics && off(best) <= 3 ? best.syncedLyrics : best.plainLyrics || best.syncedLyrics || '';
}
// A title without the "(Official Video)" or "[HD]" that downloaded songs often have.
const tidy = s => s.replace(/\s*[(\[][^)\]]*\b(official|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|remaster(ed)?|mv)\b[^)\]]*[)\]]/gi, '')
  .replace(/\s+/g, ' ').trim();

// Typing or pasting lyrics in.
let lyrSong = null;
function openLyrEdit(t) {
  if (!t) return;
  lyrSong = t;
  $('lyrTitle').textContent = t.title || clean(t.name);
  $('lyrText').value = lyrText.get(t) || '';
  $('lyrDel').hidden = !lyrText.get(t);
  openSheet('lyrSheet');
}
$('lyrEdit').onclick = $('lyrAdd').onclick = () => openLyrEdit(lyr.t);
$('lyrSave').onclick = () => {
  const t = lyrSong, text = $('lyrText').value.trim();
  if (t && text !== (lyrText.get(t) || '')) setLyrics(t, text, 'mine');
  closeSheet($('lyrSheet'));
};
$('lyrDel').onclick = () => {
  if (!lyrSong || !confirm('Remove the lyrics of this song?')) return;
  setLyrics(lyrSong, '', 'mine');
  closeSheet($('lyrSheet'));
};
$('lyrFind').onclick = () => { if (lyr.t) findOnline(lyr.t); };
// "Look up every song online", here and in Settings.
function setLyrAuto(on) {
  store.set('lyrAuto', on);
  $('lyrAuto').setAttribute('aria-checked', on);
  $('setLyr').setAttribute('aria-checked', on);
  if (on && lyr.t && !lyrText.get(lyr.t) && !lyrTried.has(lyr.t)) findOnline(lyr.t);
}
$('lyrAuto').onclick = $('setLyr').onclick = () => setLyrAuto(!store.get('lyrAuto', false));

// ---------- song details ----------
// What a song's file says about itself, read by vibe.js: every tag (artist, album, year, track…) and the
// audio (format, bitrate, sample rate). With "Show song details" on in Settings, a line of it shows under
// each song and in the player. Tapping the song playing, or Details in a song's vibe sheet, shows all of it.
const INFO = 2;                         // bump when vibe.js reads details differently, so they're read again (2: aa, trk, disc, comp)
let showInfo = store.get('info', false);
const infoJob = new Map();              // track → its details, read (or being read) this session
const infoOK = t => t.info?.v === INFO;

// The song's details, read from its file once a session; a summary is kept with the track (t.info) so the
// lines under songs show straight away next time. null if the file can't be read right now.
function detailsOf(t) {
  if (!infoJob.has(t)) infoJob.set(t, (async () => {
    const blob = t.blob || await db.file('t' + t.id).catch(() => null);
    if (!blob || !window.Vibe?.details) return null;
    const d = await Vibe.details(blob, { dur: t.dur || 0 });
    const was = JSON.stringify(t.info);
    t.info = { v: INFO, fmt: d.fmt, kbps: d.kbps, vbr: d.vbr, hz: d.hz, bits: d.bits, title: d.title, artist: d.artist, album: d.album, year: d.year };
    // for albums (see "albums and artists"): album artist, track and disc number, compilation
    const tag = l => d.tags.find(([k]) => k === l)?.[1] || '';
    Object.assign(t.info, { aa: tag('Album artist') || undefined, trk: parseInt(tag('Track')) || undefined,
      disc: parseInt(tag('Disc')) || undefined, comp: tag('Compilation') === 'Yes' || undefined });
    if (!t.dur && d.dur) t.dur = Math.round(d.dur);
    if (JSON.stringify(t.info) !== was && !t.temp && library().includes(t)) db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
    return d;
  })().catch(() => null).then(d => { if (!d) infoJob.delete(t); return d; }));
  return infoJob.get(t);
}

const khz = hz => +(hz / 1000).toFixed(1) + ' kHz';
const kb = b => b < 1e6 ? Math.max(1, Math.round(b / 1e3)) + ' KB' : size(b);
// "MP3 · 320 kbps", and with `full` the sample rate and bit depth too.
const audioLine = (i, full) => !i ? '' : [i.fmt, i.kbps && i.kbps + ' kbps' + (i.vbr ? ' VBR' : ''),
  full && i.hz && khz(i.hz), full && i.bits && i.bits + '-bit'].filter(Boolean).join(' · ');
const albumLine = i => i?.album ? i.album + (i.year ? ` (${i.year})` : '') : '';
// The line under a song in a list.
const infoLine = t => [t.artist || t.info?.artist, t.info?.album, audioLine(t.info)].filter(Boolean).join(' · ');

// The song playing, in the player bar: its cover, and its file name, or with song details its title and artist
// from the tags, with the album, format, bitrate and sample rate under them (the dock shows that line). Tapping
// the name opens the details sheet, the cover the full screen.
function paintNowLine() {
  const t = current();
  if (!t) return;
  nowEl.innerHTML = '<b></b><span></span><small></small>';
  const [name, by, sub] = nowEl.children, i = showInfo ? t.info : null, artist = showInfo && (t.artist || i?.artist);
  name.textContent = showInfo ? t.title || i?.title || clean(t.name) : clean(t.name);
  by.textContent = artist || '';
  sub.textContent = showInfo ? [albumLine(i), audioLine(i, true)].filter(Boolean).join(' · ') : '';
  nowEl.setAttribute('aria-label', name.textContent + (artist ? ' — ' + artist : '') + '. Song details');
  nowEl.title = nowEl.getAttribute('aria-label').slice(0, -14);
  if (seekW.t !== t) waveSet(seekW, t);
  $('fabName').textContent = name.textContent;
  const art = $('barArt');
  if (art.dataset.id !== String(t.id)) {
    art.dataset.id = t.id;
    art.style.setProperty('--h', hue(t.artist || t.title || t.name));
    paintArt(art, artUrl.get(t) ? [artUrl.get(t)] : []);
    artFor(t).then(url => { if (current() === t && url) paintArt(art, [url]); });
  }
  if (showInfo && !infoOK(t)) detailsOf(t).then(d => { if (d && current() === t) { paintNowLine(); paintNowMeta(); } });
}
nowEl.onclick = () => openSong(current());

// The details sheet: the cover, then the tags, the audio, what else is in the file, and where it's kept.
let songFor = null;
async function openSong(t) {
  if (!t) return;
  songFor = t;
  $('songDj').hidden = !djOn;
  const box = $('songArt');
  box.style.setProperty('--h', hue(t.artist || t.title || t.name));
  paintArt(box, artUrl.get(t) ? [artUrl.get(t)] : []);
  artFor(t).then(url => { if (songFor === t) paintArt(box, [url]); });
  paintSong(t); paintStars();
  $('songSheet').querySelector('.panel').scrollTop = 0;
  openSheet('songSheet');
  const d = await detailsOf(t);
  if (songFor === t) paintSong(t, d);
}

// d: the details, null if the file couldn't be read, undefined while it's being read.
function paintSong(t, d) {
  $('songTitle').textContent = t.title || d?.title || clean(t.name);
  $('songBy').textContent = [d?.artist || t.artist, albumLine(d)].filter(Boolean).join(' · ');
  $('songAudio').textContent = audioLine(d, true);
  $('songMsg').hidden = d !== undefined && d !== null && !!d.tags.length;
  $('songMsg').textContent = d === undefined ? 'Reading the file…' : d === null ? "Couldn't read this song's file."
    : "This file has no tags, so it goes by its file name.";
  cueList(t);
  factsInto($('songFacts'), t, d);
}

// The sections of a song's details (d as above) into host: the song sheet and the full-screen player.
// `sorted` adds the genre and vibe the player sorted it by.
function factsInto(host, t, d, sorted) {
  host.textContent = '';
  const section = (title, rows) => {
    rows = rows.filter(([, v]) => v || v === 0);
    if (!rows.length) return;
    const h = document.createElement('h3'), dl = document.createElement('dl');
    h.textContent = title; dl.className = 'facts';
    for (const [k, v] of rows) {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k; dd.textContent = v;
      dl.append(dt, dd);
    }
    host.append(h, dl);
  };
  if (sorted) section('Sorted', [['Genre', t.genre], ['Vibe', t.vibe && t.vibe + (t.myVibe ? ' (set by you)' : '')]]);
  if (d) {
    section('Tags', d.tags);
    section('Audio', [
      ['Format', (d.codec || d.fmt) + (d.container ? ' in ' + d.container : '')],
      ['Bitrate', d.kbps && d.kbps + ' kbps' + (d.vbr ? ', variable' : '')],
      ['Sample rate', d.hz && khz(d.hz)],
      ['Bit depth', d.bits > 0 && d.bits + '-bit'],
      ['Channels', d.mode || (d.ch === 1 ? 'Mono' : d.ch === 2 ? 'Stereo' : d.ch && d.ch + ' channels')],
      ['Length', d.dur && fmt(d.dur)],
      ['Encoder', d.encoder],
    ]);
    const pic = d.pic && [String(d.pic.mime || '').replace(/^image\//i, '').toUpperCase().replace('JPG', 'JPEG'), kb(d.pic.size)];
    section('In the file', [
      ['Tag format', d.tagType.join(', ') || 'None'],
      ['Cover', pic ? pic.filter(Boolean).join(' · ') : 'None'],
      ['Lyrics', d.lyrics === 'timed' ? 'Timed' : d.lyrics === 'plain' ? 'Not timed' : 'None'],
    ]);
    section('More tags', d.more);
  }
  section('Listening', listenFacts(t));
  section('On this device', [
    ['File', t.name], ['Folder', t.path], ['Size', size(t.size || 0)],
    ['Playlists', lists.filter(p => p.tracks.includes(t)).map(p => p.name).join(', ')],
  ]);
}
$('vibeMore').onclick = () => { const t = vibeSong; closeSheet($('vibeSheet')); openSong(t); };

function setShowInfo(on) {
  showInfo = on; store.set('info', on);
  $('setInfo').setAttribute('aria-checked', on);
  renderList(); if (mode('two')) renderSideTwo();
  paintNowLine(); paintNowMeta();
}

// ---------- cue points ----------
// Per song, kept with it as t.cue (saved like its other fields), in seconds into the song. Any part may be
// missing, and a song with none has no cue at all:
//   { start,               trim: the song begins here however it's started (a tap, Next / Back, Up next, a
//     end,                 crossfade, auto-mix, a remembered place before it), and counts as over here: the
//                          next song, or the fade into it, comes at `end`. Both win over auto-mix's edges (t.mix).
//     points: [{t, name}], cue points, in order: marks on the seek bar; a tap jumps there.
//     loop: {a, b, on} }   while on, reaching b jumps back to a, and nothing fades or moves on. It goes off
//                          when another song starts, so a playlist never sticks on one song.
// Set while the song plays in the player bar's Cue row (the Cue button by EQ), listed and removed in the
// song's details sheet. Not in DJ mode: its decks have cue points of their own.
const cueBar = $('cueBar'), cueMarks = $('cueMarks');
let cueSong = null;   // the song load() last started
let cueA = null;      // loop A tapped, waiting for B: {t, at}
let cueArmed = true;  // the trim end may end the song; not after "Set end here" at or before where it plays
let cueTimer = 0;     // a loop's end is watched closely: timeupdate only comes about 4 times a second
let cueShown = false; // its panel is showing (the player's Cue button, see showPop)
const fmtc = s => fmt(s) + '.' + Math.floor(s * 10 % 10);

// Where a song starts as the next one: its trim start, else (auto-mix) where its sound starts.
function cueFrom(t) { return t.cue?.start ?? (mix.auto ? t.mix?.lead || 0 : 0); }
// From load(): where t starts when asked for `at` (0, a remembered place, or auto-mix's lead: the trim beats it).
function cueLoad(t, at) {
  if (cueSong && cueSong !== t && cueSong.cue?.loop?.on) { cueSong.cue.loop.on = false; saveTrack(cueSong); }
  cueSong = t; cueA = null; cueArmed = true;
  cuePaint(); cueTick();
  const s = t.cue?.start;
  return s != null && (at < s || at === t.mix?.lead) ? s : at;
}
function cueDur(t) { return t && t === current() && a.duration > 0 && isFinite(a.duration) ? a.duration : t?.dur || 0; }
// Where the song you hear is: its twin while Web Audio carries the music (the plain element follows that).
function cueNow() { const tw = eqLive && deck().tw; return tw && !tw.paused ? tw.currentTime : a.currentTime; }
const cueHere = () => Math.round(cueNow() * 100) / 100;
// mixWatch waits while a loop plays, or while the trim end was just set behind where the song is.
function cueHold() { const c = current()?.cue; return !!c && (!!c.loop?.on || (c.end != null && !cueArmed)); }

// As the song plays: the loop jumps back, the trim end moves on (when a crossfade hasn't already).
function cueWatch() {
  const c = current()?.cue;
  if (djOn || !c || a.paused || seeking) return;
  const now = cueNow();
  if (c.loop?.on) { if (now >= c.loop.b) seekTo(c.loop.a); return; }
  if (c.end == null) return;
  if (now < c.end - 0.25) cueArmed = true;
  else if (cueArmed && now >= c.end) { cueArmed = false; step(1); }
}
function cueTick() {
  const on = !djOn && !!current()?.cue?.loop?.on && !a.paused;
  if (on && !cueTimer) cueTimer = setInterval(cueWatch, 20);
  if (!on && cueTimer) { clearInterval(cueTimer); cueTimer = 0; }
}
// Listeners of their own, beside the on… handlers the player sets (see onDeck).
for (const d of decks) {
  d.el.addEventListener('timeupdate', () => { if (d.el === a) cueWatch(); });
  d.el.addEventListener('durationchange', () => { if (d.el === a) cuePaint(); });
  d.el.addEventListener('play', cueTick);
  d.el.addEventListener('pause', cueTick);
}

// Changes t's cue (fn edits a copy; null removes a part), keeps it with the song and shows it.
function cueSet(t, fn) {
  const c = { ...t.cue };
  fn(c);
  for (const k of Object.keys(c)) if (c[k] == null || (k === 'points' && !c[k].length)) delete c[k];
  t.cue = Object.keys(c).length ? c : undefined;
  saveTrack(t); cuePaint(); cueTick();
}
// Jumps to s in the song playing, and plays. Past the trim end it plays on there, rather than moving on.
function cueJump(s) {
  if (djOn || !current()) return;
  if (current().cue?.end != null && s >= current().cue.end) cueArmed = false;
  seekTo(s); if (a.paused) start();
}

// The marks over the seek bar (the cut-off parts dimmed, the loop, A while waiting for B, the cue points)
// and the Cue row's labels.
function cuePaint() {
  const t = djOn ? null : current(), c = t?.cue, l = c?.loop, dur = cueDur(t), waitB = !!t && cueA?.t === t;
  cueMarks.textContent = '';
  if (t && dur > 0) {
    const at = s => Math.max(0, Math.min(1, s / dur)) * 100;
    const mark = (cls, from, to) => {
      const m = document.createElement('i');
      m.className = cls; m.style.left = at(from) + '%';
      if (to != null) m.style.width = at(to) - at(from) + '%';
      cueMarks.append(m);
    };
    if (c?.start) mark('cm-cut s', 0, c.start);
    if (c?.end != null) mark('cm-cut e', c.end, dur);
    if (l) mark('cm-loop' + (l.on ? ' on' : ''), l.a, l.b);
    if (waitB) mark('cm-a', cueA.at);
    for (const p of c?.points || []) {
      const b = document.createElement('button');
      b.className = 'cm-pt'; b.style.left = at(p.t) + '%';
      b.title = `${p.name} · ${fmt(p.t)}`; b.setAttribute('aria-label', 'Jump to ' + b.title);
      b.onclick = () => cueJump(p.t);
      cueMarks.append(b);
    }
  }
  $('cueStart').textContent = c?.start != null ? 'Start ' + fmtc(c.start) : 'Set start here';
  $('cueStart').classList.toggle('act', c?.start != null);
  $('cueEnd').textContent = c?.end != null ? 'End ' + fmtc(c.end) : 'Set end here';
  $('cueEnd').classList.toggle('act', c?.end != null);
  $('cueLoop').textContent = waitB ? 'Loop B' : l ? (l.on ? 'Loop off' : 'Loop on') : 'Loop A';
  $('cueLoop').classList.toggle('on', !!l?.on || waitB);
  $('cueLoopX').hidden = !l && !waitB;
  $('cueReset').disabled = !c && !waitB;
  $('cueOpen').classList.toggle('looping', !!l?.on);
  $('cueOpen').textContent = l?.on ? 'Loop' : 'Cue';
  paintMore();
  if (songFor && !$('songSheet').hidden) cueList(songFor);
}

function cueShow(on) { cueShown = on; cueBar.hidden = !on; $('cueOpen').setAttribute('aria-expanded', on); }
cueShow(false);
// The player's Tempo and Cue panels: one at a time, opened and closed by their buttons, closed by Esc or a tap
// outside the player (the waveform and the buttons stay usable while one is open: "Set start here" needs them).
function showPop(id) {
  if (tempo.open !== (id === 'tempoRow')) setTempo({ open: id === 'tempoRow' });
  if (cueShown !== (id === 'cueBar')) cueShow(id === 'cueBar');
}
const popOpen = () => tempo.open ? 'tempoRow' : cueShown ? 'cueBar' : null;
$('tempoOpen').onclick = () => showPop(tempo.open ? null : 'tempoRow');
$('cueOpen').onclick = () => showPop(cueShown ? null : 'cueBar');
document.addEventListener('pointerdown', e => {
  if (popOpen() && !e.target.closest('footer, .sheet')) showPop(null);
});
document.addEventListener('keydown', e => {
  const id = popOpen();
  if (e.key !== 'Escape' || !id || document.querySelector('.sheet.open')) return;
  e.preventDefault();
  showPop(null);
  $(id === 'tempoRow' ? 'tempoOpen' : 'cueOpen').focus({ preventScroll: true });
});
$('cueStart').onclick = () => {
  const t = current(), s = cueHere();
  if (!t || djOn) return;
  if (t.cue?.end != null && s > t.cue.end - 1) return toast('The start has to come before the end.');
  cueSet(t, c => { c.start = s >= 0.1 ? s : null; });
};
$('cueEnd').onclick = () => {
  const t = current(), s = cueHere(), dur = cueDur(t);
  if (!t || djOn) return;
  if (s < (t.cue?.start || 0) + 1) return toast('The end has to come after the start.');
  cueArmed = false;  // it plays on this time; seek back before the end to hear the cut
  cueSet(t, c => { c.end = dur && s > dur - 0.3 ? null : s; });
};
$('cueAdd').onclick = () => {
  const t = current(), s = cueHere(), ps = t?.cue?.points || [];
  if (!t || djOn) return;
  if (ps.some(p => Math.abs(p.t - s) < 0.5)) return toast('There’s a cue point here already.');
  const n = ps.reduce((m, p) => Math.max(m, +(/^Cue (\d+)$/.exec(p.name)?.[1] || 0)), 0) + 1;
  cueSet(t, c => { c.points = [...ps, { t: s, name: 'Cue ' + n }].sort((x, y) => x.t - y.t); });
};
// A, then B (the loop starts at once), then off and on again.
$('cueLoop').onclick = () => {
  const t = current(), s = cueHere(), l = t?.cue?.loop;
  if (!t || djOn) return;
  if (cueA?.t === t) {
    const lo = Math.min(cueA.at, s), hi = Math.min(Math.max(cueA.at, s), cueDur(t) - 0.2);
    cueA = null;
    if (!(hi - lo >= 0.2)) { cuePaint(); return toast('That loop is too short: tap B a little later.'); }
    cueSet(t, c => { c.loop = { a: lo, b: hi, on: true }; });
  } else if (l) cueSet(t, c => { c.loop = { ...l, on: !l.on }; });
  else { cueA = { t, at: s }; cuePaint(); }
};
$('cueLoopX').onclick = () => { const t = current(); cueA = null; if (t) cueSet(t, c => { c.loop = null; }); };
$('cueReset').onclick = () => {
  const t = current();
  if (!t || (t.cue && !confirm('Remove this song’s start, end, cue points and loop?'))) return;
  cueA = null; cueSet(t, c => { for (const k in c) delete c[k]; });
};

// The song's cue in its details sheet: tap a time to jump there (in the song playing), × removes it,
// a cue point's name renames it.
function cueList(t) {
  const box = $('songCue'), c = t?.cue, here = !!t && t === current() && !djOn;
  box.textContent = '';
  if (!c) return;
  const ul = document.createElement('ul'), h = document.createElement('h3');
  h.textContent = 'Cue points and trim'; ul.className = 'cuelist';
  const row = (when, jump, name, drop, rename) => {
    const li = document.createElement('li'), go = document.createElement('button'),
          n = document.createElement(rename ? 'button' : 'span'), x = document.createElement('button');
    go.className = 'chip cl-at'; go.textContent = when; go.disabled = !here; go.onclick = () => cueJump(jump);
    go.title = here ? 'Jump there' : 'Play the song to jump there';
    n.className = 'cl-name'; n.textContent = name;
    if (rename) { n.title = 'Rename'; n.onclick = rename; }
    x.className = 'chip icon'; x.textContent = '×'; x.setAttribute('aria-label', 'Remove ' + name); x.onclick = drop;
    li.append(go, n, x); ul.append(li);
  };
  if (c.start != null) row(fmtc(c.start), c.start, 'Start', () => cueSet(t, k => { k.start = null; }));
  if (c.end != null) row(fmtc(c.end), c.end, 'End', () => cueSet(t, k => { k.end = null; }));
  if (c.loop) row(fmtc(c.loop.a) + '–' + fmtc(c.loop.b), c.loop.a, c.loop.on ? 'Loop (on)' : 'Loop', () => cueSet(t, k => { k.loop = null; }));
  for (const p of c.points || []) row(fmtc(p.t), p.t, p.name, () => cueSet(t, k => { k.points = k.points.filter(q => q !== p); }), () => {
    const name = prompt('Name this cue point', p.name)?.trim();
    if (name) cueSet(t, k => { k.points = k.points.map(q => q === p ? { ...q, name } : q); });
  });
  box.append(h, ul);
}

// ---------- full screen ----------
// The song playing over the whole window: the Now playing pane (#sideNow: cover, title, lyrics) moves into
// #full with the song's details under the cover, the player bar stays below it, and a slim list of the
// playlist sits at the side (a drawer on narrow screens). F opens and closes it, Esc closes it. Where the
// browser or the desktop window can, it fills the whole screen too (the ⛶ button in its header). V shows the
// visualizer on its own (see "full-screen visualizer"). On a wide screen its parts are arranged by dragging (see
// "full screen's parts" in the layout section): nothing here changes for that.
let fsListFor = null, fsListN = -1, fsReal = false;
const realApi = () => typeof window.pywebview?.api?.fullscreen === 'function';
const canReal = () => realApi() || !!document.fullscreenEnabled;

function setFull(on) {
  if (on === fullOn) return;
  if (!on && vizBig) vizBigShow(false, true);  // the visualizer on its own goes too
  fullOn = on;
  const np = $('sideNow');
  document.body.classList.toggle('full', on);
  $('full').hidden = !on;
  $('fsOpen').setAttribute('aria-pressed', on);
  $('npFacts').hidden = !on;
  if (on) {
    $('full').querySelector('.fsbody').prepend(np);
    np.hidden = false;
    fsListFor = null; npFor = undefined;                             // paint it all afresh
    fsShowList(wide.matches && store.get('fsList', true), false);  // a phone starts with the drawer shut
    $('fsReal').hidden = !canReal();
  } else {
    $('side').insertBefore(np, $('sideLists'));
    np.hidden = split !== 'now';
    $('npFacts').textContent = '';
    npFor = undefined;
  }
  placeAmb();
  paintNow();
  vizShow(on);  // the visualizer ("full-screen visualizer")
  if (on ? store.get('fsReal', true) : fsReal) realScreen(on);
  if (!on) lyrFollow();
}

// Fills the whole screen (or stops): the desktop window through its bridge, else the browser's own.
async function realScreen(on) {
  try {
    if (realApi()) { fsReal = !!await window.pywebview.api.fullscreen(on); }
    else if (on && document.fullscreenEnabled && !document.fullscreenElement) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' }); fsReal = true;
    } else if (!on && document.fullscreenElement) { fsReal = false; await document.exitFullscreen(); }
  } catch {}
  $('fsReal').setAttribute('aria-pressed', fsReal);
  $('vizReal').setAttribute('aria-pressed', fsReal);
}
// Esc in the browser leaves its full screen before the page hears the key: leave the player's too, or from the
// visualizer on its own, go back to full screen (and not out of it, if the page heard that Esc too).
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && fsReal) {
    fsReal = false;
    if (vizBig) { vizMadeReal = false; vizBigShow(false); }
    else if (performance.now() - vizLeftAt > 700) setFull(false);
  }
  $('fsReal').setAttribute('aria-pressed', fsReal);
  $('vizReal').setAttribute('aria-pressed', fsReal);
});

// The details under the cover: straight away what's known, then all the file says.
async function paintFsFacts(t) {
  const host = $('npFacts');
  host.textContent = '';
  if (!t) return;
  factsInto(host, t, undefined, true);
  const d = await detailsOf(t);
  if (!fullOn || npFor !== t) return;
  factsInto(host, t, d, true);
  paintNowMeta();
}

// The playlist at the side: rebuilt when the playlist changes, else only the song playing is lit.
function paintFsList() {
  const ul = $('fsSongs'), pl = playing, t = current();
  $('fsFrom').textContent = pl ? `From “${pl.name}”` : '';
  if (pl !== fsListFor || (pl && pl.tracks.length !== fsListN)) {
    fsListFor = pl; fsListN = pl ? pl.tracks.length : -1;
    $('fsPl').textContent = pl ? pl.name : 'Nothing playing';
    $('fsCount').textContent = pl ? plural(pl.tracks.length, 'song') : '';
    ul.textContent = '';
    pl?.tracks.forEach((s, i) => {
      const li = document.createElement('li'), b = document.createElement('button');
      b.innerHTML = '<i></i><span><b></b><small></small></span>';
      b.firstChild.textContent = i + 1;
      b.querySelector('b').textContent = s.title || s.info?.title || clean(s.name);
      b.querySelector('small').textContent = s.artist || s.info?.artist || '';
      b.onclick = () => { tapTrack(pl, s); if (!wide.matches) fsShowList(false); };
      li.append(b); ul.append(li);
    });
  }
  ul.querySelector('li.on')?.classList.remove('on');
  ul.querySelector('[aria-current]')?.removeAttribute('aria-current');
  const li = pl && ul.children[pl.tracks.indexOf(t)];
  if (!li) return;
  li.classList.add('on'); li.firstChild.setAttribute('aria-current', 'true');
  if ($('fsList').classList.contains('open')) ul.scrollTop = li.offsetTop - ul.clientHeight / 2 + li.offsetHeight / 2;
}

// Open or shut the list; wide screens remember it (store 'fsList'), the phone drawer starts shut each time.
function fsShowList(open, save = true) {
  $('fsList').classList.toggle('open', open);
  $('fsListBtn').setAttribute('aria-pressed', open);
  if (save && wide.matches) store.set('fsList', open);
  if (open) paintFsList();
}
$('fsOpen').onclick = () => setFull(!fullOn);
$('fsX').onclick = () => setFull(false);
$('fsListBtn').onclick = () => fsShowList(!$('fsList').classList.contains('open'));
$('fsScrim').onclick = () => fsShowList(false);
$('fsReal').onclick = () => { const on = !fsReal; store.set('fsReal', on); realScreen(on); };
addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.repeat) return;
  const el = document.activeElement;
  if (el?.isContentEditable || el?.tagName === 'TEXTAREA' || el?.tagName === 'SELECT'
      || (el?.tagName === 'INPUT' && !['range', 'button', 'checkbox'].includes(el.type))) return;
  if (document.querySelector('.sheet.open')) return;
  if (e.key === 'v' || e.key === 'V') { e.preventDefault(); vizBigShow(!vizBig); }  // the visualizer on its own
  else if (vizBig && e.key !== 'f' && e.key !== 'F') vizKey(e);
  else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); setFull(!fullOn); }
  else if (e.key === 'Escape' && fullOn) {
    e.preventDefault();
    if (!wide.matches && $('fsList').classList.contains('open')) fsShowList(false); else setFull(false);
  }
});

// ---------- full-screen visualizer ----------
// Pictures moving to the music behind the full-screen player (canvas #fsViz), in the theme's colours: bars
// along the bottom, a ring of rays round the cover, or a soft wave line. The bars button in full screen's
// header goes through them and Off (store 'viz'; with reduced motion it starts Off, and runs slower and
// calmer if picked). The canvas sits behind the song, its words and the side list and above nothing else,
// so it never covers what you read or tap; the player bar is outside it.
// Where the sound comes from, without changing how the music plays:
//   • EQ live (Web Audio carries the music, see "equalizer"): its own analyser eqScope, after the filters,
//     both decks. Only read; nothing is added to that graph.
//   • Else, where a browser can copy a playing <audio> without taking it over (captureStream: Chrome, Edge,
//     Android, the desktop app's WebView2): a copy of the deck you hear into a small AudioContext of our own
//     that only analyses it (nothing goes to the speakers), made while full screen shows and closed after.
//     The <audio> keeps playing out loud by itself, unlike with createMediaElementSource or Firefox's
//     mozCaptureStream, which reroute it.
//   • iPhones, Safari and Firefox: there's no copy without routing the music through Web Audio, which an
//     iPhone stops when it locks. So there the picture is made up, not heard: the song's stored waveform
//     ('w<id>', what the seek bar shows) for how loud it is just here, its BPM (bpmOf) for a kick on each
//     beat, its energy (energyOf) for how busy it is. The canvas's data-src says which: eq, copy or made.
// Drawn only while full screen shows, the tab can be seen and something plays (it settles, then stops,
// until the next play); at most 30 frames a second on touch screens and 20 with reduced motion.
const VIZ = { bars: 'Bars', mirror: 'Mirror', ring: 'Ring', halo: 'Halo', wave: 'Wave', off: 'Off' };
const VIZ_KEYS = Object.keys(VIZ), VIZ_BIG = VIZ_KEYS.filter(k => k !== 'off');
let vizMode = store.get('viz', calm.matches ? 'off' : 'bars');
if (!VIZ_KEYS.includes(vizMode)) vizMode = 'bars';
let vizBigMode = store.get('vizBig', 'halo');  // the style of the whole-window view (V), never Off
if (!VIZ_BIG.includes(vizBigMode)) vizBigMode = 'halo';
const vizStyle = () => vizBig ? vizBigMode : vizMode;
const vizCv = $('fsViz'), vizTouch = matchMedia('(pointer: coarse)');
let vizCanCopy = !isIOS && typeof HTMLMediaElement.prototype.captureStream === 'function';
const vizSeed = Array.from({ length: 128 }, () => [Math.random() * 6.3, 0.6 + Math.random() * 1.8]);  // made up: each bar's phase, speed
const vizLv = new Float32Array(128), vizGo = new Float32Array(128);  // levels drawn, levels heading for
const vizPk = new Float32Array(128), vizSlow = new Float32Array(128);  // the peaks, falling slowly; the levels, lagging
const vizW = new Float32Array(256), vizWGo = new Float32Array(256);  // the wave line, -1…1
let vizRaf = 0, vizLast = 0, vizCol = null, vizTap = null, vizF = null, vizT = null, vizBins = null, vizBinsKey = '', vizMeta = {};
let vizBass = 0, vizRot = 0;  // how loud the bass is (smoothed), and how far the halo has turned

// The analyser to read, or null to make it up (see above).
function vizSource() {
  if (eqLive && eqScope && eqCtx?.state === 'running') { vizUntap(); return eqScope; }
  if (!vizCanCopy || a.paused) return null;
  try {
    if (!vizTap) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' }), an = ctx.createAnalyser();
      an.fftSize = 2048; an.smoothingTimeConstant = 0.75; an.minDecibels = -85; an.maxDecibels = -15;
      vizTap = { ctx, an, el: null, stream: null, track: null, node: null };
    }
    const v = vizTap;
    if (v.ctx.state === 'suspended') v.ctx.resume().catch(() => {});
    if (v.el !== a) { v.stream?.getTracks().forEach(x => x.stop()); v.el = a; v.stream = a.captureStream(); v.track = null; }
    const tr = v.stream.getAudioTracks().find(x => x.readyState === 'live');  // each new song brings a new track
    if (!tr) return null;
    if (tr !== v.track) { v.node?.disconnect(); v.track = tr; v.node = v.ctx.createMediaStreamSource(new MediaStream([tr])); v.node.connect(v.an); }
    return v.ctx.state === 'running' ? v.an : null;
  } catch { vizCanCopy = false; vizUntap(); return null; }
}
// Stopping the copy's tracks leaves the <audio> as it was.
function vizUntap() {
  const v = vizTap;
  vizTap = null;
  try { v?.node?.disconnect(); v?.stream?.getTracks().forEach(x => x.stop()); v?.ctx.close(); } catch {}
}

// n levels 0–1, bass first: the loudest bin in each of n bands an equal part of an octave wide, 40 Hz to
// 16 kHz, the treble lifted a little (it's quieter in nearly all music). And the wave: a stretch of about
// 20 ms starting where it rises through zero, so it holds still instead of sliding.
function vizHeard(an, n, m) {
  if (vizF?.length !== an.frequencyBinCount) vizF = new Uint8Array(an.frequencyBinCount);
  if (vizT?.length !== an.fftSize) vizT = new Uint8Array(an.fftSize);
  an.getByteFrequencyData(vizF);
  const key = an.context.sampleRate + '|' + an.fftSize + '|' + n;
  if (key !== vizBinsKey) {
    const hz = an.context.sampleRate / an.fftSize;
    vizBins = Array.from({ length: n + 1 }, (_, i) => Math.max(1, Math.min(vizF.length - 1, Math.round(40 * Math.pow(400, i / n) / hz))));
    vizBinsKey = key;
  }
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let j = vizBins[i], e = Math.max(j, vizBins[i + 1] - 1); j <= e; j++) if (vizF[j] > v) v = vizF[j];
    vizGo[i] = Math.min(1, v / 255 * (0.85 + 0.45 * i / n));
  }
  if (vizStyle() !== 'wave') return;
  an.getByteTimeDomainData(vizT);
  const span = Math.min(vizT.length >> 1, Math.round(an.context.sampleRate * 0.02));
  let s = 0;
  while (s < vizT.length - span - 1 && !(vizT[s] < 128 && vizT[s + 1] >= 128)) s++;
  if (s >= vizT.length - span - 1) s = 0;
  for (let i = 0; i < m; i++) vizWGo[i] = Math.max(-1, Math.min(1, (vizT[s + Math.round(i / (m - 1) * span)] - 128) / 80));
}

// Made up from what's known about the song (see above), for when nothing can be heard.
function vizMadeUp(n, m, now) {
  const t = current();
  if (a.paused || !t) { vizGo.fill(0); vizWGo.fill(0); return; }
  if (vizMeta.t !== t) vizMeta = { t, e: energyOf(t)?.e ?? 0.5, bpm: bpmOf(t) };
  const { e, bpm } = vizMeta, pos = a.currentTime, dur = a.duration, pk = seekW.t === t && seekW.pk;
  let amp = 0.55;  // no waveform (Settings › Waveform off, or not worked out yet): a middling level
  if (pk && dur > 0) { const i = Math.min(pk.length - 2, Math.floor(pos / dur * pk.length)); amp = Math.max(pk[i], pk[i + 1]) / 255; }
  // a kick on each beat that dies away before the next; with no BPM a slow swell
  const kick = (bpm ? Math.exp(-((pos * bpm / 60) % 1) * 6) : 0.5 + 0.5 * Math.sin(now / 900)) * (calm.matches ? 0.4 : 1);
  const s = now / 1000 * (0.6 + 2 * e);
  for (let i = 0; i < n; i++) {
    const x = i / n, sd = vizSeed[i % 128], wob = 0.5 + 0.5 * Math.sin(s * sd[1] + sd[0]);
    vizGo[i] = Math.min(1, amp * ((0.9 - 0.45 * x) * (0.5 + 0.5 * wob * (0.4 + e)) + kick * (1 - x) * (1 - x) * (0.25 + 0.35 * e)));
  }
  if (vizStyle() !== 'wave') return;
  const h = amp * (0.55 + 0.45 * kick);
  for (let i = 0; i < m; i++) {
    const x = i / (m - 1) * Math.PI * 2;
    vizWGo[i] = h * (0.6 * Math.sin(1.5 * x + s * 1.3) + 0.3 * e * Math.sin(3.5 * x - s * 2.1) + 0.15 * e * Math.sin(7 * x + s * 3.7));
  }
}

function vizColours() {
  const cs = getComputedStyle(document.documentElement);
  const rgb = (n, d) => { const h = cs.getPropertyValue('--' + n).trim(); return /^#[0-9a-f]{6}$/i.test(h) ? [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)).join() : d; };
  return { live: rgb('live', '111,211,184'), dim: rgb('dim', '141,153,170'), text: rgb('text', '230,233,238') };
}

function vizDraw(n, m) {
  const cv = vizCv, r = cv.getBoundingClientRect();
  if (!r.width || !r.height) return;
  let dpr = Math.min(window.devicePixelRatio || 1, vizTouch.matches ? 1.5 : 2);  // fewer pixels to fill on phones
  if (vizBig) dpr = Math.min(dpr, Math.sqrt(4.2e6 / (r.width * r.height)));  // a whole screen: about 4 megapixels at most
  const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const g = cv.getContext('2d'), k = dpr * r.width / (cv.offsetWidth || r.width);  // canvas px per CSS px, the zoom included
  const c = vizCol ||= vizColours();
  if (vizBig) return vizDrawBig(g, W, H, k, c, n, m);
  const st = vizMode, np = $('sideNow'), s = np.getBoundingClientRect();
  const L = Math.max(0, (s.left - r.left) * dpr), R = Math.min(W, (s.right - r.left) * dpr);
  const T = Math.max(0, (s.top - r.top) * dpr), B = Math.min(H, (s.bottom - r.top) * dpr);
  g.clearRect(0, 0, W, H);
  if (R - L < 20 || B - T < 20) return;
  // With lyrics, bars and wave keep to a short strip at the bottom, where the lyrics fade out anyway.
  const lyr = np.classList.contains('has-lyr'), al = lyr ? 0.24 : 0.36, zone = Math.min((B - T) * (lyr ? 0.1 : 0.26), (lyr ? 64 : 230) * k);
  g.save();
  g.beginPath(); g.rect(L, T, R - L, B - T); g.clip();  // only behind the song, never under the side list
  const art = $('npArt').getBoundingClientRect();
  if ((st === 'ring' || st === 'halo') && art.width > 30 && art.bottom > s.top && art.top < s.bottom) {
    // rays round the cover, bass low on the sides (the top can be cut off right under the header), treble at
    // the top, mirrored left and right, open at the bottom (ARC of the way round
    // each side) so they stay above the cover's lower edge and off the title under it; short round a small
    // cover, whose title is right beside it. The halo is the same with a soft glow.
    const cx = (art.left + art.width / 2 - r.left) * dpr, cy = (art.top + art.height / 2 - r.top) * dpr, rad = art.width / 2 * dpr;
    const ARC = 0.7, r0 = rad * 1.08, len = Math.max(6 * k, Math.min(rad * (art.width < 160 ? 0.22 : 0.42), 90 * k));
    const lw = Math.max(1.5 * k, Math.PI * ARC * r0 / n * 0.45), path = new Path2D();
    for (let i = 0; i < n; i++) {
      const th = Math.PI * ARC * (1 - (i + 0.5) / n), dx = Math.sin(th), dy = -Math.cos(th), l = r0 + 2 * k + len * vizLv[i];
      path.moveTo(cx + dx * r0, cy + dy * r0); path.lineTo(cx + dx * l, cy + dy * l);
      path.moveTo(cx - dx * r0, cy + dy * r0); path.lineTo(cx - dx * l, cy + dy * l);
    }
    g.lineCap = 'round';
    if (st === 'halo') { g.lineWidth = lw * 3.2; g.strokeStyle = `rgba(${c.live},${al * 0.35})`; g.stroke(path); }
    g.lineWidth = lw;
    g.strokeStyle = `rgba(${c.live},${al + 0.12})`;
    g.stroke(path);
    g.lineWidth = k; g.strokeStyle = `rgba(${c.dim},0.22)`;
    g.beginPath(); g.arc(cx, cy, r0, -Math.PI * (0.5 + ARC), -Math.PI * (0.5 - ARC)); g.stroke();
  } else if (st === 'wave') {
    // a soft line low down, and a fainter mirror of it
    const mid = B - zone * 0.55, h = zone * 0.42;
    const line = (sign, width, col) => {
      g.beginPath();
      for (let i = 0; i < m; i++) {
        const x = L + (R - L) * i / (m - 1), y = mid - sign * h * vizW[i] * Math.sin(Math.PI * i / (m - 1));  // the ends rest on the middle
        if (!i) g.moveTo(x, y);
        else { const px = L + (R - L) * (i - 0.5) / (m - 1); g.quadraticCurveTo(px, y, x, y); }
      }
      g.lineWidth = width; g.strokeStyle = col; g.stroke();
    };
    g.lineJoin = 'round';
    line(-1, 1.5 * k, `rgba(${c.dim},0.25)`);
    line(1, 2.5 * k, `rgba(${c.live},${al + 0.2})`);
  } else {
    // bars along the bottom, fading upwards; mirrored: the bass in the middle, the treble out at both ends
    const maxH = zone, step = (R - L) / n, bw = Math.max(1, step * 0.72), half = n / 2;
    const grad = g.createLinearGradient(0, B - maxH, 0, B);
    grad.addColorStop(0, `rgba(${c.live},0.05)`); grad.addColorStop(1, `rgba(${c.live},${al})`);
    g.fillStyle = grad;
    for (let i = 0; i < n; i++) {
      const v = st === 'mirror' ? vizLv[Math.min(n - 1, Math.floor(Math.abs(i + 0.5 - half) / half * n))] : vizLv[i];
      const h = Math.round(Math.max(k, v * maxH));
      g.fillRect(Math.round(L + i * step + (step - bw) / 2), B - h, Math.round(bw), h);
    }
  }
  g.restore();
}

// The whole window (vizBigShow): the picture in the middle, bigger and brighter, over a glow that swells with the
// bass. The song's cover sits in the ring and the halo. Nothing here is under the song's name in the corner, and
// the buttons fade away, so the picture can go right to the edges.
function vizDrawBig(g, W, H, k, c, n, m) {
  const st = vizBigMode, cx = W / 2, cy = H / 2, bass = vizBass, live = `rgba(${c.live},`;
  const S = Math.min(W, H) * (W < H ? 1.25 : 1);  // the ring and the halo: bigger on a tall phone
  g.clearRect(0, 0, W, H);
  const bg = g.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(W, H) * 0.55);
  bg.addColorStop(0, live + (0.06 + 0.16 * bass).toFixed(3) + ')'); bg.addColorStop(1, live + '0)');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.lineCap = 'round'; g.lineJoin = 'round';
  if (st === 'bars') {
    // a spectrum standing on a line, with a faint reflection under it and a cap that falls slowly from each peak
    const x0 = W * 0.06, step = W * 0.88 / n, bw = Math.max(1, step * 0.66), base = H * (W > H ? 0.66 : 0.6), maxH = H * (W > H ? 0.46 : 0.36);
    const up = g.createLinearGradient(0, base - maxH, 0, base);
    up.addColorStop(0, live + '0.35)'); up.addColorStop(1, live + '0.95)');
    g.fillStyle = up;
    for (let i = 0; i < n; i++) { const h = Math.max(2 * k, vizLv[i] * maxH); g.fillRect(x0 + i * step, base - h, bw, h); }
    const dn = g.createLinearGradient(0, base, 0, base + maxH * 0.4);
    dn.addColorStop(0, live + '0.2)'); dn.addColorStop(1, live + '0)');
    g.fillStyle = dn;
    for (let i = 0; i < n; i++) g.fillRect(x0 + i * step, base + 3 * k, bw, vizLv[i] * maxH * 0.4);
    g.fillStyle = `rgba(${c.text},0.55)`;
    for (let i = 0; i < n; i++) if (vizPk[i] > 0.02) g.fillRect(x0 + i * step, base - vizPk[i] * maxH - 6 * k, bw, 2 * k);
  } else if (st === 'mirror') {
    // a spectrum mirrored both ways: the bass in the middle, the treble out at both sides, reaching up and down
    const half = W * 0.45, step = half / n, bw = Math.max(1.5 * k, step * 0.58), maxH = H * (W > H ? 0.34 : 0.22);
    const p = new Path2D();
    for (let i = 0; i < n; i++) {
      const h = Math.max(k, vizLv[i] * maxH), dx = (i + 0.5) * step;
      p.moveTo(cx - dx, cy - h); p.lineTo(cx - dx, cy + h);
      p.moveTo(cx + dx, cy - h); p.lineTo(cx + dx, cy + h);
    }
    const gr = g.createLinearGradient(0, cy - maxH, 0, cy + maxH);
    gr.addColorStop(0, live + '0.12)'); gr.addColorStop(0.5, live + '0.95)'); gr.addColorStop(1, live + '0.12)');
    g.lineWidth = bw * 2.8; g.strokeStyle = live + '0.07)'; g.stroke(p);
    g.lineWidth = bw; g.strokeStyle = gr; g.stroke(p);
    g.lineWidth = k; g.strokeStyle = `rgba(${c.dim},0.25)`;
    g.beginPath(); g.moveTo(cx - half, cy); g.lineTo(cx + half, cy); g.stroke();
  } else if (st === 'ring') {
    // rays all round the cover, mirrored left and right, the bass at the top (into the empty space, away from the
    // buttons) and the treble at the bottom
    const R0 = S * 0.19, len = S * 0.21, lw = Math.max(1.5 * k, Math.PI * R0 / n * 0.55), p = new Path2D();
    for (let i = 0; i < n; i++) {
      const th = Math.PI * (i + 0.5) / n, dx = Math.sin(th), dy = -Math.cos(th), r0 = R0 + 6 * k, l = r0 + len * vizLv[i];
      p.moveTo(cx + dx * r0, cy + dy * r0); p.lineTo(cx + dx * l, cy + dy * l);
      p.moveTo(cx - dx * r0, cy + dy * r0); p.lineTo(cx - dx * l, cy + dy * l);
    }
    g.lineWidth = lw * 3; g.strokeStyle = live + '0.08)'; g.stroke(p);
    g.lineWidth = lw; g.strokeStyle = live + '0.85)'; g.stroke(p);
    vizCover(g, cx, cy, R0 * (1 + 0.035 * bass), k, c);
  } else if (st === 'halo') {
    // a closed, glowing outline round the cover, pushed out by the levels (mirrored both ways: the bass at two
    // opposite sides, the treble between), turning slowly, with a wider, dimmer one behind it that follows more lazily
    const R0 = S * 0.18, len = S * 0.2, N = n * 2;
    const shape = (lv, r0, ln) => {
      const p = new Path2D(), pts = [];
      let mean = 0;
      for (let i = 0; i < n; i++) mean += lv[i] / n;
      for (let j = 0; j < N; j++) {
        let u = (j + 0.5) / N * 4 % 2; if (u > 1) u = 2 - u;
        // each point partly the whole level, so a heavy bass swells it all rather than pulling out two horns
        const i = Math.min(n - 1, Math.floor(u * n)), th = vizRot + Math.PI * 2 * (j + 0.5) / N, rr = r0 + ln * (0.4 * mean + 0.6 * lv[i]);
        pts.push([cx + Math.sin(th) * rr, cy + Math.cos(th) * rr]);
      }
      const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], s0 = mid(pts[N - 1], pts[0]);
      p.moveTo(s0[0], s0[1]);
      for (let j = 0; j < N; j++) { const q = mid(pts[j], pts[(j + 1) % N]); p.quadraticCurveTo(pts[j][0], pts[j][1], q[0], q[1]); }
      p.closePath();
      return p;
    };
    const back = shape(vizSlow, R0 * 1.06, len * 1.35), front = shape(vizLv, R0 * 1.04, len);
    g.fillStyle = live + '0.07)'; g.fill(back);
    g.lineWidth = 1.5 * k; g.strokeStyle = `rgba(${c.dim},0.35)`; g.stroke(back);
    const fill = g.createRadialGradient(cx, cy, R0, cx, cy, R0 + len);
    fill.addColorStop(0, live + '0.38)'); fill.addColorStop(1, live + '0.04)');
    g.fillStyle = fill; g.fill(front);
    for (const [w, al] of [[18, 0.05], [9, 0.12], [2.5, 0.95]]) { g.lineWidth = w * k; g.strokeStyle = live + al + ')'; g.stroke(front); }
    vizCover(g, cx, cy, R0 * (0.97 + 0.04 * bass), k, c);
  } else {
    // the wave: an oscilloscope line across the middle, glowing, and a faint mirror of it
    const x0 = W * 0.05, span = W * 0.9, amp = H * (W > H ? 0.26 : 0.18);
    const line = sign => {
      const p = new Path2D();
      for (let i = 0; i < m; i++) {
        const x = x0 + span * i / (m - 1), y = cy - sign * amp * vizW[i] * Math.sin(Math.PI * i / (m - 1));
        if (!i) p.moveTo(x, y); else { const px = x0 + span * (i - 0.5) / (m - 1); p.quadraticCurveTo(px, y, x, y); }
      }
      return p;
    };
    g.lineWidth = 1.5 * k; g.strokeStyle = `rgba(${c.dim},0.3)`; g.stroke(line(-1));
    const p = line(1);
    for (const [w, al] of [[16, 0.05], [8, 0.12], [3, 0.95]]) { g.lineWidth = w * k; g.strokeStyle = live + al + ')'; g.stroke(p); }
  }
}
// The song's cover in a circle (or a tinted disc without one), from the picture already in the Now playing pane.
function vizCover(g, x, y, rad, k, c) {
  const img = $('npArt').querySelector('img');
  g.save();
  g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2);
  if (img?.complete && img.naturalWidth) {
    g.clip();
    const s = Math.max(2 * rad / img.naturalWidth, 2 * rad / img.naturalHeight), w = img.naturalWidth * s, h = img.naturalHeight * s;
    g.drawImage(img, x - w / 2, y - h / 2, w, h);
  } else { g.fillStyle = `rgba(${c.live},0.14)`; g.fill(); }
  g.restore();
  g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2);
  g.lineWidth = 1.5 * k; g.strokeStyle = `rgba(${c.text},0.18)`; g.stroke();
}

const vizWants = () => fullOn && (vizBig || vizMode !== 'off') && !document.hidden;
// bands drawn: more across a big screen, fewer on a phone
const VIZ_N = { bars: [96, 56], mirror: [64, 36], ring: [64, 40], halo: [72, 44], wave: [64, 40] };
function vizTick(now) {
  vizRaf = 0;
  if (!vizWants()) return vizStop();
  const fps = calm.matches ? 20 : vizTouch.matches ? 30 : 60;
  if (vizLast && now - vizLast < 1000 / fps - 4) { vizRaf = requestAnimationFrame(vizTick); return; }
  const dt = vizLast ? Math.min(0.1, (now - vizLast) / 1000) : 1 / fps;
  vizLast = now;
  const st = vizStyle(), touch = vizTouch.matches;
  const n = vizBig ? VIZ_N[st][touch ? 1 : 0] : wide.matches && !touch ? 64 : 40;
  const m = vizBig ? (touch ? 120 : 240) : touch ? 72 : 120, an = vizSource();
  vizCv.dataset.src = an ? (an === eqScope ? 'eq' : 'copy') : 'made';
  if (an) vizHeard(an, n, m); else vizMadeUp(n, m, now);
  // up quickly, down more slowly (slower still with reduced motion)
  const up = Math.min(1, dt * (calm.matches ? 6 : 18)), down = Math.min(1, dt * (calm.matches ? 2.5 : 6));
  let sum = 0, bs = 0;
  const nb = Math.max(2, n >> 3), lag = Math.min(1, dt * 2.5);
  for (let i = 0; i < n; i++) {
    const d = vizGo[i] - vizLv[i];
    vizLv[i] += d * (d > 0 ? up : down); sum += vizLv[i];
    vizPk[i] = Math.max(vizLv[i], vizPk[i] - dt * 0.4);
    vizSlow[i] += (vizLv[i] - vizSlow[i]) * lag;
    if (i < nb) bs += vizLv[i];
  }
  vizBass += (bs / nb - vizBass) * Math.min(1, dt * 10);
  if (!calm.matches) vizRot += dt * (0.04 + 0.12 * vizBass);
  if (st === 'wave') for (let i = 0; i < m; i++) { vizW[i] += (vizWGo[i] - vizW[i]) * (an ? 0.5 : up); sum += Math.abs(vizW[i]); }
  vizDraw(n, m);
  if (a.paused && sum < 0.02 * n) {  // paused and settled: wait for the next play
    vizLv.fill(0); vizW.fill(0); vizPk.fill(0); vizSlow.fill(0); vizBass = 0; vizLast = 0;
    if (vizTap?.ctx.state === 'running') vizTap.ctx.suspend().catch(() => {});
    return;
  }
  vizRaf = requestAnimationFrame(vizTick);
}
function vizKick() { if (!vizRaf && vizWants()) { vizLast = 0; vizRaf = requestAnimationFrame(vizTick); } }
function vizStop() {
  cancelAnimationFrame(vizRaf); vizRaf = 0; vizLast = 0;
  vizUntap(); vizLv.fill(0); vizW.fill(0); vizPk.fill(0); vizSlow.fill(0); vizBass = 0;
  vizCv.getContext('2d').clearRect(0, 0, vizCv.width, vizCv.height);
}
// Called by setFull.
function vizShow(on) { vizPaint(); if (on) vizKick(); else vizStop(); }
function vizPaint() {
  const next = VIZ_KEYS[(VIZ_KEYS.indexOf(vizMode) + 1) % VIZ_KEYS.length], b = $('fsVizBtn');
  b.setAttribute('aria-pressed', vizMode !== 'off');
  b.setAttribute('aria-label', `Visualizer behind the song: ${VIZ[vizMode]} (next: ${VIZ[next]})`);
  b.title = `Visualizer behind the song: ${VIZ[vizMode]} (next: ${VIZ[next]})`;
  vizCv.hidden = vizMode === 'off' && !vizBig;
}
$('fsVizBtn').onclick = () => {
  vizMode = VIZ_KEYS[(VIZ_KEYS.indexOf(vizMode) + 1) % VIZ_KEYS.length];
  store.set('viz', vizMode);
  vizW.fill(0); vizWGo.fill(0);
  vizPaint();
  toast(`Visualizer: ${VIZ[vizMode]}`);
  if (vizMode === 'off') vizStop(); else vizKick();
};
for (const d of decks) d.el.addEventListener('play', vizKick);
document.addEventListener('visibilitychange', () => document.hidden ? vizStop() : vizKick());
addEventListener('resize', vizKick);  // paused: draw it once more at the new size
new MutationObserver(() => { vizCol = null; vizKick(); })  // a theme change
  .observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] });
vizPaint();

// The visualizer on its own (the button in full screen's header, or V): the picture fills the window (and the
// screen, where full screen may: Settings for that is its ⛶ button), the song small in a corner. The buttons (×,
// fill the screen, the styles, Back / Play / Next) show on a move, a tap or a key and fade after 3 s, the pointer
// with them; a tap on the picture hides them at once on a touch screen. Esc or V goes back to full screen, Space
// plays or pauses, ← and → go back and on, ↑ and ↓ change the style (store 'vizBig'). Nothing is moved: body.vizbig
// hides full screen's other parts and the player bar, which keep playing and stay wired.
let vizIdleT = 0, vizMadeReal = false, vizLeftAt = 0;
function vizBigShow(on, leaving) {
  if (on === vizBig) return;
  const opened = on && !fullOn;  // from the main window (V): full screen fills the screen or not, as it always does
  if (opened) setFull(true);
  vizBig = on;
  document.body.classList.toggle('vizbig', on);
  $('vizUi').hidden = !on;
  $('fsVizBig').setAttribute('aria-pressed', on);
  if (on) {
    showPop(null);
    if (!wide.matches) fsShowList(false, false);
    if (document.activeElement?.closest?.('#full, footer')) document.activeElement.blur();  // Space isn't a hidden button
    paintVizSong(); paintVizSeg();
    $('vizReal').hidden = !canReal();
    $('vizReal').setAttribute('aria-pressed', fsReal);
    if (!opened && !fsReal && store.get('fsReal', true) && canReal()) { vizMadeReal = true; realScreen(true); }
    vizWake();
  } else {
    clearTimeout(vizIdleT);
    document.body.classList.remove('viz-idle');
    vizLeftAt = performance.now();
    if (vizMadeReal && !leaving && fsReal) realScreen(false);  // leaving full screen altogether does it itself
    vizMadeReal = false;
  }
  placeAmb();  // the player's own height in full screen, the grips (paintLayout)
  vizPaint();
  vizLast = 0;
  if (vizWants()) { cancelAnimationFrame(vizRaf); vizRaf = 0; vizKick(); } else vizStop();
}
function paintVizSong() {
  const t = current();
  $('vizTitle').textContent = t ? t.title || t.info?.title || clean(t.name) : 'Nothing playing';
  $('vizArtist').textContent = t ? t.artist || t.info?.artist || '' : '';
}
function paintVizSeg() {
  const seg = $('vizSeg');
  if (!seg.children.length) for (const k of VIZ_BIG) {
    const b = document.createElement('button');
    b.dataset.v = k; b.textContent = VIZ[k];
    b.onclick = () => vizPick(k);
    seg.append(b);
  }
  for (const b of seg.children) b.setAttribute('aria-pressed', b.dataset.v === vizBigMode);
}
function vizPick(k) {
  vizBigMode = k; store.set('vizBig', k);
  vizW.fill(0); vizWGo.fill(0); vizPk.fill(0);
  paintVizSeg(); vizKick();
}
// The buttons: shown now, hidden after 3 s still (not while the pointer is on them or the keyboard is in them).
function vizWake() {
  if (!vizBig) return;
  document.body.classList.remove('viz-idle');
  clearTimeout(vizIdleT);
  vizIdleT = setTimeout(vizSleep, 3000);
}
function vizSleep() {
  if (!vizBig) return;
  let busy = false;
  try { busy = !!document.querySelector('.vizui :is(.viztop,.vizbot):hover, .vizui :focus-visible'); } catch {}
  if (busy) { vizIdleT = setTimeout(vizSleep, 3000); return; }
  document.body.classList.add('viz-idle');
}
{
  const ui = $('vizUi');
  let how = 'mouse';
  ui.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') vizWake(); });
  ui.addEventListener('pointerdown', e => {
    how = e.pointerType;
    if (e.pointerType === 'mouse' || e.target.closest('button')) return vizWake();
    // a tap on the picture: brings the buttons up, or (while they're up) puts them away
    if (document.body.classList.contains('viz-idle')) vizWake();
    else { clearTimeout(vizIdleT); document.body.classList.add('viz-idle'); }
  });
  ui.addEventListener('dblclick', e => {
    if (how !== 'mouse' || e.target.closest('button') || !canReal()) return;
    $('vizReal').click();
  });
}
$('fsVizBig').onclick = () => vizBigShow(true);
$('vizX').onclick = () => vizBigShow(false);
$('vizReal').onclick = async () => {
  const on = !fsReal;
  store.set('fsReal', on); vizMadeReal = false;
  await realScreen(on);
  $('vizReal').setAttribute('aria-pressed', fsReal);
};
$('vizPrev').onclick = () => $('prev').click();
$('vizPlay').onclick = () => playBtn.click();
$('vizNext').onclick = () => $('next').click();
// keys while it shows (from full screen's key handler, above)
function vizKey(e) {
  vizWake();
  const k = e.key, el = document.activeElement;
  if (k === 'Escape') { e.preventDefault(); vizBigShow(false); }
  else if (k === ' ' && el?.tagName !== 'BUTTON') { e.preventDefault(); playBtn.click(); }
  else if (k === 'ArrowRight' || k === 'ArrowLeft') { e.preventDefault(); $(k === 'ArrowRight' ? 'next' : 'prev').click(); }
  else if (k === 'ArrowUp' || k === 'ArrowDown') {
    e.preventDefault();
    const i = VIZ_BIG.indexOf(vizBigMode), n = VIZ_BIG.length;
    vizPick(VIZ_BIG[(i + (k === 'ArrowDown' ? 1 : n - 1)) % n]);
    toast(`Visualizer: ${VIZ[vizBigMode]}`);
  }
}

// ---------- sheets, picking, install ----------
// A sheet opened again while it's still sliding shut stays open (the drop window can do that as files
// are dragged out of the app and back in).
const hiding = new Map();  // sheet → the timer that hides it once it's slid shut
function openSheet(id) {
  const s = $(id);
  clearTimeout(hiding.get(s));
  s.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => s.classList.add('open')));
}
const closers = {};  // sheet id → what to do as it closes
function closeSheet(s) { s.classList.remove('open'); hiding.set(s, setTimeout(() => s.hidden = true, 260)); closers[s.id]?.(); }
for (const s of document.querySelectorAll('.sheet'))
  s.addEventListener('click', e => { if (e.target.closest('[data-close]')) closeSheet(s); });
closers.infoSheet = () => { saveInfo(); infoPl = null; };
closers.songSheet = () => { songFor = null; };

// ---------- settings ----------
// The theme, song details and online lyrics. The themes slide in inside the settings sheet rather than
// opening a sheet of their own, and the app behind is dimmed less there, so each theme shows on it as it's
// tapped.
function openSettings() { paintSettings(); setPage(false); openSheet('setSheet'); }

function paintSettings() {
  const t = Themes.list.find(x => x.id === Themes.current()), songs = library();
  $('setThemeName').textContent = t.name;
  swatch($('setSw'), t);
  $('setInfo').setAttribute('aria-checked', showInfo);
  $('setBk').setAttribute('aria-checked', showBk);
  $('setWave').setAttribute('aria-checked', waveOn);
  $('setLyr').setAttribute('aria-checked', store.get('lyrAuto', false));
  paintAmbSet();
  $('setAbout').textContent = songs.length
    ? `${plural(songs.length, 'song')} in ${plural(lists.length, 'playlist')}, ${size(songs.reduce((s, x) => s + (x.size || 0), 0))} on this device.` : '';
}

// The main settings page, or the themes (`themes`), sliding in from the side they're on unless `still`.
function setPage(themes, still) {
  const s = $('setSheet'), show = $(themes ? 'setThemes' : 'setMain');
  $('setMain').hidden = themes; $('setThemes').hidden = !themes;
  s.classList.toggle('peek', themes);
  show.classList.remove('in', 'back');
  if (!still) { void show.offsetWidth; show.classList.add(themes ? 'in' : 'back'); }
  s.querySelector('.panel').scrollTop = 0;
  if (!still) (themes ? $('themes').querySelector('[aria-checked=true]') : $('setTheme'))?.focus({ preventScroll: true });
}
$('setOpen').onclick = openSettings;
$('setTheme').onclick = () => setPage(true);
$('themeBack').onclick = () => setPage(false);
$('setInfo').onclick = () => setShowInfo(!showInfo);
$('setBk').onclick = () => { showBk = !showBk; store.set('bk', showBk); paintSettings(); renderList(); if (mode('two')) renderSideTwo(); };
$('setWave').onclick = () => { waveOn = !waveOn; store.set('wave', waveOn); paintSettings(); for (const b of waveBoxes) waveSet(b, b.t); };

// ---------- theme ----------
// The colours themselves live in themes.js, which puts the saved one on before the page draws.
// A theme's little preview: its background, a line of text, a quieter line, and the accent.
const swatch = (el, t) => { for (const [k, v] of [['bg', t.ink], ['text', t.text], ['dim', t.dim], ['live', t.live]]) el.style.setProperty('--sw-' + k, v); };
function buildThemes() {
  const host = $('themes');
  for (const group of Themes.groups) {
    const col = document.createElement('div');
    col.className = 'tgroup';
    col.innerHTML = `<h3>${group}</h3>`;
    for (const t of Themes.list.filter(x => x.group === group)) {
      const b = document.createElement('button');
      b.className = 'theme'; b.dataset.id = t.id; b.setAttribute('role', 'radio');
      b.innerHTML = '<i class="sw" aria-hidden="true"></i><span></span>';
      b.lastChild.textContent = t.name;
      swatch(b.firstChild, t);
      b.onclick = () => { Themes.set(t.id); paintThemes(); paintSettings(); };
      col.appendChild(b);
    }
    host.appendChild(col);
  }
  paintThemes();
}
function paintThemes() {
  for (const b of $('themes').querySelectorAll('.theme')) b.setAttribute('aria-checked', b.dataset.id === Themes.current());
}

// A folder pick with songs in several folders: one playlist for all of them, or one for each folder.
// Resolves with 'one', 'each', or null if the sheet is closed.
let foldDone = null;
function askFolders(groups) {
  const n = groups.reduce((k, g) => k + g.songs.length, 0), root = rootName(groups);
  $('foldTitle').textContent = `${plural(n, 'song')} in ${plural(groups.length, 'folder')}`;
  $('foldOneInfo').textContent = (root ? `“${root}”, with` : 'With') + ` all ${plural(n, 'song')}`;
  $('foldEachInfo').textContent = groups.slice(0, 3).map(g => g.name || root || 'Songs').join(', ')
    + (groups.length > 3 ? ` and ${groups.length - 3} more` : '');
  openSheet('foldSheet');
  return new Promise(done => { foldDone?.(null); foldDone = done; });
}
function foldPick(how) { const done = foldDone; foldDone = null; closeSheet($('foldSheet')); done?.(how); }
$('foldOne').onclick = () => foldPick('one');
$('foldEach').onclick = () => foldPick('each');
closers.foldSheet = () => { const done = foldDone; foldDone = null; done?.(null); };

let pickTarget = null;
function pickMusic(target) {
  pickTarget = target;
  const have = library().length > 0;
  if (target || !(folderOK || dropShown || have)) return $('fFiles').click();
  $('newList').hidden = $('newSort').hidden = $('newSmart').hidden = !have;
  openSheet('newSheet');
}
$('fFiles').onchange = $('fDir').onchange = $('fList').onchange = e => {
  const files = [...e.target.files]; // copy first: Safari empties the live list when value is reset
  e.target.value = '';
  const s = $('newSheet'); if (!s.hidden) closeSheet(s);
  if (files.length) addFiles(files, pickTarget).catch(() => toast("Couldn't read those files."));
  pickTarget = null;
};
// In the Windows app (desktop/folder_player.py) a folder is picked with Windows' own dialog: WebView2's
// folder picker would first ask "Upload N files to this site?", meaning to this page, which reads as if the
// songs went online. The app's server then hands the folder's songs over, read in here as picked files.
// Songs already on the device (same name and size) are taken from storage instead of read again.
const nativeDir = () => typeof window.pywebview?.api?.pick_folder === 'function';
async function pickFolder() {
  const got = await window.pywebview.api.pick_folder().catch(() => null);
  if (!got?.files) return null;
  const have = new Map(library().map(t => [t.name + '|' + t.size, t]));
  const out = [], all = got.files;
  let next = 0, failed = 0;
  const one = async ([rel, size, lastModified]) => {
    const name = rel.slice(rel.lastIndexOf('/') + 1), t = have.get(name + '|' + size);
    let blob = t && (t.blob || await db.file('t' + t.id).catch(() => null));
    if (!blob) {
      const res = await fetch(got.base + rel.split('/').map(encodeURIComponent).join('/')).catch(() => null);
      blob = res?.ok ? await res.blob().catch(() => null) : null;
    }
    if (!blob) return failed++;
    const f = new File([blob], name, { type: blob.type === 'application/octet-stream' ? '' : blob.type.split(';')[0], lastModified });
    Object.defineProperty(f, 'webkitRelativePath', { value: rel, configurable: true });
    out.push(f);
    if (out.length % 20 === 0) toast(`Reading “${got.name}”… ${out.length} of ${all.length}`, true);
  };
  if (all.length > 20) toast(`Reading “${got.name}”…`, true);
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < all.length) await one(all[next++]); }));
  out.sort((a, b) => a.webkitRelativePath.localeCompare(b.webkitRelativePath));  // the folder's order, not the reads'
  $('toast').hidden = true;
  if (failed) toast(`Couldn't read ${plural(failed, 'file')} in that folder.`);
  return { name: got.name, files: out };
}
function chooseFolder() {
  if (!nativeDir()) return $('fDir').click();
  const target = pickTarget;
  pickTarget = null;
  pickFolder().then(got => {
    if (!got) return;
    const s = $('newSheet'); if (!s.hidden) closeSheet(s);
    if (got.files.length) addFiles(got.files, target).catch(() => toast("Couldn't read those files."));
    else toast('No audio files in that folder.');
  });
}
$('newFiles').onclick = () => $('fFiles').click();
$('newDir').onclick = chooseFolder;
$('newList').onclick = () => $('fList').click();
$('plNew').onclick = () => { closeSheet($('plSheet')); pickMusic(null); };
$('newSort').onclick = () => { closeSheet($('newSheet')); openSort(); };
$('emptyFiles').onclick = () => { pickTarget = null; $('fFiles').click(); };
$('emptyDir').onclick = () => { pickTarget = null; chooseFolder(); };
$('emptyDir').hidden = $('newDir').hidden = !folderOK;

// ---------- the drop window ----------
// Songs, folders and playlist files dragged in from anywhere (Explorer, Finder, the desktop), as many times
// as you like, wait in a list and are added together. That's how songs from several folders go in at once,
// which the folder picker can't do: it takes one folder. Files dragged onto the app open the window, and
// it closes again if they're dragged back out without dropping. Its Choose buttons add to the same list.
// Phones can't drag files in, so it's offered where there's a mouse or trackpad, and on iPads.
const dropShown = matchMedia('(any-pointer: fine)').matches || (isIOS && Math.min(screen.width, screen.height) >= 600);
let dropped = [];     // [{name, folder, files}]: a folder each, and the loose files of each drop together
let dropKeys = new Set();  // every file in the list, so one dropped twice goes in once
let dropBusy = 0, dropSeen = 0, dropGen = 0, dropAuto = false;  // reads under way, files read, list generation
const fileKey = f => (f.webkitRelativePath || f.name) + '|' + f.size + '|' + f.lastModified;
const usable = f => !f.name.startsWith('.') && (isAudio(f) || isPlaylistFile(f) || isLrc(f));

function openDrop() { paintDrop(); openSheet('dropSheet'); }
function clearDrop() { dropped = []; dropKeys = new Set(); dropBusy = dropSeen = 0; dropGen++; paintDrop(); }
closers.dropSheet = () => { clearDrop(); dropAuto = false; };

// Everything in a dropped file or folder, folders read all the way down, leaving out hidden ones (.git,
// macOS's ._song.mp3). Each file gets the path a folder pick would give it (Rock/Album/song.mp3), so its
// folders can become playlists.
function entryFiles(entry) {
  if (entry.name.startsWith('.')) return Promise.resolve([]);
  if (entry.isFile) return new Promise(ok => entry.file(f => {
    Object.defineProperty(f, 'webkitRelativePath', { value: entry.fullPath.replace(/^\/+/, ''), configurable: true });
    if (++dropSeen % 25 === 0) paintDrop();
    ok([f]);
  }, () => ok([])));
  if (!entry.isDirectory) return Promise.resolve([]);
  const reader = entry.createReader(), kids = [];
  return new Promise(ok => {
    // readEntries hands them over in batches (100 at a time in Chrome) until it returns none
    const next = () => reader.readEntries(batch => batch.length ? (kids.push(...batch), next()) : ok(kids), () => ok(kids));
    next();
  }).then(async all => (await Promise.all(all.map(entryFiles))).flat());
}

// A drop's folders and files. The entries have to be taken before the drop event ends, so this reads
// them before its first await. Browsers that can't read folders hand over just the loose files.
function takeDrop(dt) {
  const entries = [...(dt.items || [])].filter(i => i.kind === 'file').map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return collect([{ name: '', folder: false, files: Promise.resolve([...dt.files]) }]);
  collect(entries.filter(e => e.isDirectory).map(e => ({ name: e.name, folder: true, files: entryFiles(e) }))
    .concat({ name: '', folder: false, files: Promise.all(entries.filter(e => !e.isDirectory).map(entryFiles)).then(f => f.flat()) }));
}

// Adds what was dropped or chosen ([{name, folder, files: a promise of them}]) to the list, leaving out
// files that are neither songs, playlist files nor lyrics, and ones already in it.
async function collect(groups) {
  if ($('dropSheet').hidden || !$('dropSheet').classList.contains('open')) openDrop();
  const gen = dropGen;
  dropBusy++; paintDrop();
  const got = await Promise.all(groups.map(async g => ({ ...g, files: await g.files.catch(() => []) })));
  if (gen !== dropGen) return;  // the window was closed meanwhile
  dropBusy--;
  let any = 0, added = 0;
  for (const g of got) {
    const ok = g.files.filter(usable), fresh = ok.filter(f => !dropKeys.has(fileKey(f)));
    any += ok.length; added += fresh.length;
    if (!fresh.length) continue;
    for (const f of fresh) dropKeys.add(fileKey(f));
    dropped.push({ name: g.name, folder: g.folder, files: fresh });
  }
  paintDrop();
  if (!added) toast(any ? 'Those are already in the list.' : 'No songs, playlist files or lyrics in that.');
}

const FOLDER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>';
const NOTE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>';
function paintDrop() {
  const count = (files, test) => files.filter(test).length;
  const what = files => [[isAudio, 'song'], [isPlaylistFile, 'playlist file'], [isLrc, 'lyrics file']]
    .map(([test, word]) => count(files, test) && plural(count(files, test), word)).filter(Boolean).join(' · ');
  const ul = $('dropList');
  ul.textContent = '';
  for (const it of dropped) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="pickit">' + (it.folder ? FOLDER : NOTE) + '<span></span><small></small></span><button class="del">×</button>';
    const names = it.files.map(f => f.name);
    const label = it.folder ? it.name : names.slice(0, 2).join(', ') + (names.length > 2 ? ` and ${names.length - 2} more` : '');
    li.querySelector('span span').textContent = label;
    li.querySelector('small').textContent = what(it.files);
    const x = li.querySelector('.del');
    x.setAttribute('aria-label', 'Take ' + label + ' out of the list');
    x.onclick = () => {
      dropped = dropped.filter(d => d !== it);
      for (const f of it.files) dropKeys.delete(fileKey(f));
      paintDrop();
    };
    ul.appendChild(li);
  }
  const all = dropped.flatMap(d => d.files), songs = count(all, isAudio);
  $('dropMsg').textContent = dropBusy ? `Reading… ${plural(dropSeen, 'file')}` : dropped.length ? 'Drop more here' : 'Drop them here';
  $('dropZone').classList.toggle('busy', dropBusy > 0);
  const add = $('dropAdd');
  add.disabled = dropBusy > 0 || !all.length;
  add.textContent = songs ? 'Add ' + plural(songs, 'song') : 'Add';
}

$('dropAdd').onclick = () => {
  const files = dropped.flatMap(d => d.files);
  closeSheet($('dropSheet'));  // which empties the list
  if (files.length) addFiles(files, null).catch(() => toast("Couldn't read those files."));
};
$('emptyDrop').onclick = $('newDrop').onclick = () => { const s = $('newSheet'); if (!s.hidden) closeSheet(s); openDrop(); };
$('emptyDrop').hidden = $('newDrop').hidden = !dropShown;
$('dropFiles').onclick = () => $('dFiles').click();
$('dropDir').onclick = () => {
  if (!nativeDir()) return $('dDir').click();
  pickFolder().then(got => {
    if (got?.files.length) collect([{ name: got.name, folder: true, files: Promise.resolve(got.files) }]);
    else if (got) toast('No songs, playlist files or lyrics in that folder.');
  });
};
$('dropDir').hidden = !folderOK;
$('dFiles').onchange = $('dDir').onchange = e => {
  const files = [...e.target.files], folder = e.target === $('dDir');
  e.target.value = '';
  if (files.length) collect([{ name: folder ? files[0].webkitRelativePath.split('/')[0] : '', folder, files: Promise.resolve(files) }]);
};

// Files dragged over the app (not songs dragged between playlists, which aren't files). Without this, a
// file dropped on the page would open in the browser in place of the app.
let dragDepth = 0;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
function filesOver(on) {
  $('dropZone').classList.toggle('over', on);
  if (on && $('dropSheet').hidden) { dropAuto = true; openDrop(); }
  // dragged back out without dropping: close the window if dragging opened it and it's still empty
  if (!on && dropAuto && !dropped.length && !dropBusy) closeSheet($('dropSheet'));
}
addEventListener('dragenter', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (dragDepth++ === 0) filesOver(true);
});
addEventListener('dragover', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
addEventListener('dragleave', e => {
  if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; filesOver(false); }
});
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0; dropAuto = false;
  $('dropZone').classList.remove('over');
  takeDrop(e.dataTransfer);
});
$('plAdd').onclick = () => pickMusic(view);
$('plEdit').onclick = () => { editing = !editing; render(); };
$('plRename').onclick = () => mode('lists') ? openInfo(view) : renamePl(view);  // no tabs to type in then
$('mainTitle').onclick = () => openInfo(view);
$('plExport').onclick = () => exportPl(view);
$('plDelete').onclick = () => deletePl(view);

let installEvt = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('install').hidden = false; });
$('install').onclick = () => { $('install').hidden = true; installEvt?.prompt(); installEvt = null; };
const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
if (isIOS && !standalone && !store.get('tipDone')) $('tip').hidden = false;
$('tipX').onclick = () => { $('tip').hidden = true; store.set('tipDone', true); };

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  const pill = $('offline');
  pill.hidden = false; pill.textContent = 'Saving for offline…';
  navigator.serviceWorker.register('sw.js').catch(() => { pill.hidden = true; });
  navigator.serviceWorker.ready.then(() => { pill.textContent = 'Works offline'; pill.classList.add('ok'); });
}

// ---------- DJ mode ----------
// Two decks played by hand: Deck A is decks[0], Deck B decks[1], the same two players a crossfade uses.
// Each holds a song (d.t, from playlist d.pl), a cue point (d.cuePt), a tempo (d.rate, ±8 %, the key kept
// unless key lock is off) and a level (dj.vol). The crossfader shares the speakers out between them:
//   each twin → src → gain → xf (crossfader × level) → the shared EQ → volume → speakers
// Headphones (pre-listen), where the page may pick an output (setSinkId): each src → cueG (on with the
// deck's headphones button, before its faders) → cueBus, plus the master → cueMain, into a stream that
// cueEl plays on the device picked in Settings › DJ mode. The cue mix knob goes from cue only to master only.
// While DJ mode is on there's no queue and no auto-mix; the loudest deck is the song you hear (`a`), so the
// player bar, the lock screen and the full screen follow it. Leaving keeps that song playing, as before.
const dj = { xf: 0.5, curve: 'power', vol: [1, 1], lock: [true, true], cueMix: 0, sink: '', sinkName: '', tab: 0, ...store.get('dj', {}) };
const saveDj = () => store.set('dj', { xf: dj.xf, curve: dj.curve, vol: dj.vol, lock: dj.lock, cueMix: dj.cueMix, sink: dj.sink, sinkName: dj.sinkName, tab: dj.tab });
const DJ_RATE = 0.08, DECK = i => 'AB'[i];
// A second output needs a media element that can choose its device, and a way to get the mix into one.
const cueWorks = 'setSinkId' in HTMLMediaElement.prototype && !!window.AudioContext?.prototype.createMediaStreamDestination;
const cueEl = new Audio();
let cueBus = null, cueMain = null, cueDest = null;
let djBack = null;  // what leaving goes back to: { playing, order, pos, split, forced }

// Equal-power: the two add up to the same loudness all the way across (cos/sin). Cut: both full, apart
// from the last 5 % at each end, for scratch-style cuts.
function xfGains(x = dj.xf, curve = dj.curve) {
  if (curve === 'cut') return [x > 0.95 ? (1 - x) / 0.05 : 1, x < 0.05 ? x / 0.05 : 1];
  return [Math.cos(x * Math.PI / 2), Math.sin(x * Math.PI / 2)];
}
const djLoud = d => d.t && !d.el.paused ? d.xv : 0;

function djApply(glide = 0.01) {
  const g = xfGains();
  decks.forEach((d, i) => d.fader(djOn ? g[i] * dj.vol[i] : 1, glide));
  djCue(); djTop();
}

// Tempo and key lock on both of a deck's elements (a new song resets playbackRate to the default one).
// Outside DJ mode every deck takes the player's tempo (see "the player's tempo").
function djRate(d) {
  const r = djOn ? d.rate : tempo.rate, keep = djOn ? dj.lock[decks.indexOf(d)] : tempo.lock;
  for (const el of [d.el, d.tw]) {
    if (!el) continue;
    el.preservesPitch = keep; el.webkitPreservesPitch = keep; el.mozPreservesPitch = keep;
    el.defaultPlaybackRate = r; el.playbackRate = r;
  }
}

// The twins play what the decks play, through the engine; the plain elements play muted alongside (as
// with the EQ). A failure hands back to the plain elements: the music goes on, the crossfader by
// element volume where that works, without headphones.
function djSync() {
  if (!djOn) return;
  for (const d of decks) djRate(d);
  if (!decks.some(d => !d.el.paused) || (isIOS && document.hidden)) { eqRelease(); return djCue(); }
  if (!eqCtx || eqStale) {
    if (!tapping()) return eqRelease();
    try { eqBuild(); } catch { return eqRelease(); }
    for (const d of decks) djRate(d);
  }
  clearTimeout(eqIdle);
  if (eqCtx.state !== 'running') eqCtx.resume().catch(() => {});
  const ctx = eqCtx;
  for (const d of decks) {
    if (d.el.paused) { d.tw.pause(); continue; }
    if (d.tw.src !== d.el.src) d.tw.src = d.el.src;
    if (d.tw.paused || Math.abs(d.tw.currentTime - d.el.currentTime) > 0.25) d.tw.currentTime = d.el.currentTime;
    d.tw.play().then(() => {
      if (ctx !== eqCtx || !djOn || d.el.paused) return;
      d.el.muted = true; eqLive = true;
      djCue(); eqWatch();
    }, () => { if (ctx === eqCtx && djOn) eqRelease(); });
  }
  djCue();
}

// The headphones: on while DJ mode plays through the engine and an output is picked.
function djCue() {
  const ok = djOn && cueWorks && !!dj.sink && !!cueDest && eqLive;
  for (const d of decks) d.cueG?.gain.setTargetAtTime(ok && d.cueOn ? 1 : 0, d.cueG.context.currentTime, 0.01);
  if (cueBus) { cueBus.gain.value = 1 - dj.cueMix; cueMain.gain.value = dj.cueMix; }
  if (!ok) { if (!cueEl.paused) cueEl.pause(); return; }
  if (cueEl.srcObject !== cueDest.stream) cueEl.srcObject = cueDest.stream;
  if (cueEl.sinkId !== dj.sink) cueEl.setSinkId(dj.sink).catch(() => {
    toast('The headphones output isn’t available. Pick it again in Settings › DJ mode.');
    djSink('');
  });
  if (cueEl.paused) cueEl.play().catch(() => {});
}

// The loudest deck playing becomes the song you hear (`a`): the player bar, lock screen, full screen.
function djTop() {
  if (!djOn) return;
  const cur = deck(), o = otherDeck(cur);
  if (o.t && (!cur.t || djLoud(o) > djLoud(cur) + 0.05)) {
    a = o.el;
    if (o.pl && playing !== o.pl) { playing = o.pl; renderTabs(); }
    paintNowLine(); paintList(); paintNow(); session(); position();
    durEl.textContent = fmt(a.duration); paintPlaying(!a.paused); playBtn.textContent = a.paused ? 'Play' : 'Pause';
  }
  for (const d of decks) deckUI[decks.indexOf(d)].classList.toggle('air', djLoud(d) > 0.05);
}

function djLoad(d, t, pl) {
  if (!djOn) return;
  if (!t?.blob) return toast('That file is missing from this device. Remove it and add it again.');
  const L = DECK(decks.indexOf(d));
  if (!d.el.paused && djLoud(d) > 0.05) return toast(`Deck ${L} is playing out loud. Pause it or fade it out first.`);
  d.el.pause(); d.tw?.pause();
  if (d.el.src) URL.revokeObjectURL(d.el.src);
  d.tw?.removeAttribute('src');
  d.el.src = URL.createObjectURL(t.blob);
  d.t = t; d.pl = pl || playing || view; d.cuePt = t.mix?.lead || 0;
  if (d.cuePt) d.el.addEventListener('loadedmetadata', () => { if (d.t === t && d.el.paused) d.el.currentTime = d.cuePt; }, { once: true });
  djRate(d);
  // the cue point moves to where the sound starts once that's known (auto-mix's analysis)
  edgesOf(t).then(m => {
    if (!m || d.t !== t || d.cuePt || !d.el.paused || d.el.currentTime > 0.05) return;
    d.cuePt = m.lead; djSeek(d, m.lead); djPaint(d);
  });
  $('music').hidden = false; footer.classList.add('has-music'); placeAmb();
  if (d.el === a) { paintNowLine(); paintList(); paintNow(); session(); }
  djTop(); djPaint(d);
  toast(`Loaded to Deck ${L}: ${t.title || clean(t.name)}`);
}

// Which deck a tapped song goes to: the pane's own deck with two playlists side by side (A on the left),
// the deck shown on a phone, else an empty deck, else the one you can't hear.
function djFree(pane) {
  if (mode('two') && pane) return decks[pane === 'side' ? 0 : 1];
  if (!wide.matches) return decks[dj.tab];
  const empty = decks.find(d => !d.t);
  if (empty) return empty;
  return djLoud(decks[0]) <= djLoud(decks[1]) ? decks[0] : decks[1];
}
function djTap(pl, t, pane) {
  const go = () => djLoad(djFree(pane), t, pl);
  t.blob ? go() : blobs(pl).then(go);
}

function djSeek(d, s) {
  d.el.currentTime = s;
  if (eqLive && d.tw && !d.tw.paused) d.tw.currentTime = s;
}

function djToggle(d) {
  if (!d.t) return toast(`Load a song onto Deck ${DECK(decks.indexOf(d))} first: tap one, or drag it onto the deck.`);
  if (d.el.paused) {
    d.el.muted = eqLive;  // live, the twin plays it (a failure unmutes)
    d.el.play().catch(() => {});
    if (tapping()) { unlock(otherDeck(d).el); }
  } else d.el.pause();
  djSync(); djTop(); djPaint(d);
}

// Cue, as on a CD player: playing, it goes back to the cue point and stops; stopped, it sets the cue point here.
function djCueBtn(d) {
  if (!d.t) return;
  if (!d.el.paused) { d.el.pause(); djSeek(d, d.cuePt); djSync(); }
  else if (Math.abs(d.el.currentTime - d.cuePt) < 0.05) djSeek(d, d.cuePt);
  else { d.cuePt = d.el.currentTime; toast(`Deck ${DECK(decks.indexOf(d))}: cue point set at ${fmt(d.cuePt)}.`); }
  djTop(); djPaint(d);
}

function djClear(d) {
  d.el.pause(); d.tw?.pause();
  if (d.el.src) URL.revokeObjectURL(d.el.src);
  d.el.removeAttribute('src'); d.el.load();
  d.tw?.removeAttribute('src');
  d.el.muted = false;
  d.t = d.pl = null; d.cuePt = 0;
}

function djEnter() {
  if (djOn) return;
  mixEnd();
  const t = current(), d = deck();
  djBack = { playing, order, pos, split, forced: false };
  djOn = true; pendingSeek = 0; qCur = null;
  for (const x of decks) { x.t = x.pl = null; x.cuePt = 0; x.rate = 1; x.cueOn = false; }
  if (t && a.getAttribute('src')) { d.t = t; d.pl = playing?.tracks.includes(t) ? playing : plOf(t); d.cuePt = 0; d.rate = tempo.rate; dj.xf = d === decks[0] ? 0 : 1; }
  document.body.classList.add('dj');
  $('dj').hidden = false; $('djBtn').setAttribute('aria-pressed', true);
  if (wide.matches && split !== 'two' && split !== 'queue') { djBack.forced = true; split = 'two'; applySplit(); }  // not saved: yours comes back
  placeAmb(); render();
  djApply(0); djSync(); djPaint();
  radioSoon();  // the radio is off in DJ mode (its songs stay in Up next)
  if (!wide.matches) djTab(d.t ? decks.indexOf(d) : dj.tab);
}

function djLeave() {
  if (!djOn) return;
  const cur = deck(), keep = [cur, otherDeck(cur)].find(d => d.t && !d.el.paused) || (cur.t ? cur : null);
  for (const d of decks) { d.cueOn = false; if (d !== keep) djClear(d); }
  djOn = false;
  for (const d of decks) { d.rate = 1; djRate(d); }
  djApply(0);
  ({ playing, order, pos } = djBack);
  document.body.classList.remove('dj');
  $('dj').hidden = true; $('djBtn').setAttribute('aria-pressed', false);
  if (djBack.forced && split === 'two') { split = djBack.split; applySplit(); }
  if (keep && keep.pl?.tracks.includes(keep.t)) {
    const t = keep.t, pl = keep.pl;
    a = keep.el; keep.t = keep.pl = null;
    queue(pl, t);
    $('music').hidden = false; footer.classList.add('has-music');
    paintNowLine(); paintList(); paintNow(); session(); position(); remember(true); mixLook();
    paintPlaying(!a.paused); playBtn.textContent = a.paused ? 'Play' : 'Pause';
    durEl.textContent = fmt(a.duration);
    if (!a.paused) eqSync(); else eqRelease();
  } else {
    if (keep) djClear(keep);
    a = decks[0].el;
    stopMusic(); eqRelease();
  }
  placeAmb(); render();
}

// ----- the decks' controls (built here, twice, into #djDecks around the mixer)
const HP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 15v-3a8 8 0 0 1 16 0v3"/><path d="M4 15h3v5H5a1 1 0 0 1-1-1zM20 15h-3v5h2a1 1 0 0 0 1-1z"/></svg>';
const deckUI = decks.map((d, i) => {
  const L = DECK(i), s = document.createElement('section');
  s.className = 'deck'; s.dataset.deck = i; s.setAttribute('aria-label', 'Deck ' + L);
  s.innerHTML = `<div class="dk-top"><b class="dk-l">${L}</b><span class="dk-name"></span><span class="dk-bk"></span></div>`
    + `<div class="dk-time"><span class="dk-cur">0:00</span><span class="dk-left"></span></div>`
    + `<div class="dk-seekw wave"><canvas aria-hidden="true"></canvas><input type="range" class="dk-seek" min="0" max="1000" value="0" aria-label="Deck ${L} position"><i class="dk-mark"></i></div>`
    + `<div class="dk-btns"><button class="dk-play">Play</button>`
    + `<button class="dk-cue" title="Playing: back to the cue point. Stopped: set the cue point here">Cue</button>`
    + `<button class="chip dk-mix" title="Songs that mix well after this one, to load onto the other deck">Mix</button>`
    + `<button class="chip icon dk-hp" aria-pressed="false" aria-label="Deck ${L} in the headphones" title="Pre-listen on the headphones">${HP_SVG}</button></div>`
    + `<div class="dk-sl"><span>Tempo</span><input type="range" class="dk-rate" min="-80" max="80" value="0" aria-label="Deck ${L} tempo" title="Double-click: back to 0"><output class="dk-rateOut"></output>`
    + `<button class="chip dk-lock" aria-pressed="true" title="Key lock: the key stays the same when the tempo changes">Key</button></div>`
    + `<div class="dk-sl"><span>Level</span><input type="range" class="dk-vol" min="0" max="100" aria-label="Deck ${L} level"><output class="dk-volOut"></output></div>`;
  const q = c => s.querySelector(c);
  q('.dk-play').onclick = () => djToggle(d);
  q('.dk-cue').onclick = () => djCueBtn(d);
  q('.dk-mix').onclick = () => d.t ? openMix(d) : toast(`Load a song onto Deck ${L} first.`);
  q('.dk-hp').onclick = () => {
    if (!dj.sink) { toast('Pick your headphones in Settings › DJ mode first.'); return openSettings(); }
    d.cueOn = !d.cueOn; djCue(); djPaint(d);
  };
  const sk = q('.dk-seek');
  sk.oninput = () => { d.seeking = true; q('.dk-cur').textContent = fmt(sk.value / 1000 * d.el.duration); wavePaint(q('.wave')); };
  sk.onchange = () => { d.seeking = false; if (d.el.duration > 0) djSeek(d, sk.value / 1000 * d.el.duration); djPaint(d); };
  const rt = q('.dk-rate');
  const setRate = v => { d.rate = 1 + v / 1000; djRate(d); djPaint(d); position(); };
  rt.oninput = () => setRate(+rt.value);
  rt.ondblclick = () => setRate(0);
  q('.dk-lock').onclick = () => { dj.lock[i] = !dj.lock[i]; saveDj(); djRate(d); djPaint(d); };
  const vl = q('.dk-vol');
  vl.oninput = () => { dj.vol[i] = vl.value / 100; djApply(); djPaint(d); };
  vl.onchange = saveDj;
  for (const ev of ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata', 'seeked'])
    d.el.addEventListener(ev, () => { if (djOn) { djPaint(d); if (ev !== 'timeupdate') djTop(); } });
  return s;
});
$('djDecks').prepend(deckUI[0]); $('djDecks').append(deckUI[1]);

function djPaint(only) {
  for (const d of only ? [only] : decks) {
    const i = decks.indexOf(d), ui = deckUI[i], q = c => ui.querySelector(c), el = d.el, dur = el.duration;
    const ok = dur > 0 && isFinite(dur), at = el.currentTime || 0;
    ui.classList.toggle('has', !!d.t);
    q('.dk-name').textContent = d.t ? d.t.title || d.t.info?.title || clean(d.t.name) : 'Drop a song here, or tap one';
    q('.dk-cur').textContent = fmt(at);
    q('.dk-left').textContent = ok ? '−' + fmt(dur - at) : '';
    if (!d.seeking) q('.dk-seek').value = ok ? at / dur * 1000 : 0;
    const wb = q('.wave');
    if (wb.t !== d.t) waveSet(wb, d.t); else wavePaint(wb);
    const bpm = bpmOf(d.t), key = keyOf(d.t);
    q('.dk-bk').textContent = [bpm && (unsure(d.t, 'b') ? '~' : '') + +(bpm * d.rate).toFixed(1) + ' BPM', key && (unsure(d.t, 'k') ? '~' : '') + key].filter(Boolean).join(' · ');
    q('.dk-mark').style.left = ok ? d.cuePt / dur * 100 + '%' : '0%';
    const play = q('.dk-play');
    play.textContent = el.paused ? 'Play' : 'Pause'; play.classList.toggle('on', !el.paused);
    const pc = (d.rate - 1) * 100;
    q('.dk-rate').value = Math.round(pc * 10);
    q('.dk-rateOut').textContent = (pc > 0 ? '+' : pc < 0 ? '−' : '') + Math.abs(pc).toFixed(1) + ' %';
    q('.dk-lock').setAttribute('aria-pressed', dj.lock[i]);
    q('.dk-hp').hidden = !cueWorks;
    q('.dk-hp').setAttribute('aria-pressed', d.cueOn);
    q('.dk-vol').value = Math.round(dj.vol[i] * 100);
    q('.dk-volOut').textContent = Math.round(dj.vol[i] * 100) + ' %';
    ui.classList.toggle('sel', dj.tab === i);
  }
  if (only) return;
  $('djXf').value = Math.round(dj.xf * 1000);
  $('djCurve').textContent = dj.curve === 'cut' ? 'Cut' : 'Smooth';
  $('djCurve').setAttribute('aria-label', 'Crossfader curve: ' + $('djCurve').textContent);
  $('djCueMixRow').hidden = !cueWorks || !dj.sink;
  $('djCueMix').value = Math.round(dj.cueMix * 100);
  $('djCueMixOut').textContent = dj.cueMix <= 0 ? 'Cue' : dj.cueMix >= 1 ? 'Master' : Math.round(dj.cueMix * 100) + ' %';
  for (const b of $('djTabs').children) b.setAttribute('aria-pressed', +b.dataset.deck === dj.tab);
}

// On phones one deck shows at a time, picked by these tabs.
function djTab(i) { dj.tab = i; saveDj(); djPaint(); }
for (const b of $('djTabs').children) b.onclick = () => djTab(+b.dataset.deck);

$('djXf').oninput = () => { dj.xf = $('djXf').value / 1000; djApply(); };
$('djXf').onchange = saveDj;
$('djXf').ondblclick = () => { dj.xf = 0.5; djApply(); djPaint(); saveDj(); };
$('djCurve').onclick = () => { dj.curve = dj.curve === 'cut' ? 'power' : 'cut'; saveDj(); djApply(); djPaint(); };
$('djCueMix').oninput = () => { dj.cueMix = $('djCueMix').value / 100; djCue(); djPaint(); };
$('djCueMix').onchange = saveDj;
$('djBtn').onclick = () => djOn ? djLeave() : djEnter();
$('djX').onclick = djLeave;
$('songDj').onclick = e => {
  const b = e.target.closest('[data-deck]'), t = songFor;
  if (!b || !t) return;
  const pl = view?.tracks.includes(t) ? view : lists.find(p => p.tracks.includes(t));
  closeSheet($('songSheet'));
  djLoad(decks[+b.dataset.deck], t, pl);
};

// ----- Settings › DJ mode: the headphones output
// Browsers only name the outputs (and give their ids) once the page may use the microphone, so "Find
// headphones" asks for that once (nothing is recorded: the microphone is let go at once). Firefox asks
// with its own output picker instead. In the desktop app WebView2 shows its own permission prompt.
async function djDevices(ask = false) {
  const md = navigator.mediaDevices, sel = $('djSink');
  if (!cueWorks || !md?.enumerateDevices) return;
  if (ask) {
    try {
      if (md.selectAudioOutput) { const o = await md.selectAudioOutput(); djSink(o.deviceId, o.label); }
      else { const s = await md.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); }
    } catch { toast('The outputs stay unnamed without that permission. You can allow it later in the browser’s site settings.'); }
  }
  let outs = [];
  try { outs = (await md.enumerateDevices()).filter(o => o.kind === 'audiooutput' && o.deviceId && !['default', 'communications'].includes(o.deviceId)); } catch {}
  sel.replaceChildren(new Option('Off', ''), ...outs.map((o, i) => new Option(o.label || `Output ${i + 1}`, o.deviceId)));
  if (dj.sink && !outs.some(o => o.deviceId === dj.sink)) sel.append(new Option((dj.sinkName || 'Your headphones') + ' (not connected)', dj.sink));
  sel.value = dj.sink;
  $('djFind').hidden = outs.length > 0 && outs.every(o => o.label);
}
function djSink(id, name) {
  dj.sink = id || '';
  dj.sinkName = name || [...$('djSink').options].find(o => o.value === id)?.text || '';
  saveDj();
  if (!dj.sink) for (const d of decks) d.cueOn = false;
  djCue(); djPaint();
  if ($('djSink').value !== dj.sink) djDevices();
}
$('djSink').onchange = () => djSink($('djSink').value);
$('djFind').onclick = () => djDevices(true);
if (cueWorks) {
  $('setOpen').addEventListener('click', () => djDevices());
  navigator.mediaDevices?.addEventListener?.('devicechange', () => djDevices());
} else {
  $('djSinkRow').hidden = true;
  $('djHpNote').textContent = 'This browser can’t send sound to a second output (iPhones, iPads and some browsers can’t), so pre-listening on headphones isn’t available here.';
}
djPaint();

// ---------- up next ----------
// A queue of songs picked by hand ("Play next" puts one first, "Add to queue" last), apart from the playlist.
// Next, the end of a song, a crossfade and auto-mix (upNext) all take the first of them; once it's empty
// the playlist carries on after the song that played before the queue (pos stays there, see load()).
// Kept across reloads (store 'upq': track ids). Shown in a sheet and, on wide screens, as a split-view pane.
const songName = t => t.title || t.info?.title || clean(t.name);
const songBy = t => t.artist || t.info?.artist || '';
function qSave() { store.set('upq', upq.map(t => t.id)); paintQ(); }
async function qRestore() {
  const ids = store.get('upq', []), byId = new Map(library().map(t => [t.id, t]));
  const got = Array.isArray(ids) ? ids.map(id => byId.get(id)).filter(Boolean) : [];
  await Promise.all(got.map(needBlob));
  upq = got.filter(t => t.blob);
  paintQ();
}
// Drops queued songs that are no longer in any playlist.
function qPrune() {
  const have = new Set(library()), n = upq.length;
  upq = upq.filter(t => have.has(t));
  if (upq.length !== n) qSave();
}
// u starts playing as the next song: if it's the first in the queue, it's taken off.
function qTake(u) {
  if (!u || u !== upq[0]) return;
  upq.shift(); qCur = u; qSave();
}
async function qAdd(u, first = false, quiet = false) {
  if (!await needBlob(u)) return toast('That file is missing from this device. Remove it and add it again.');
  if (djOn || current()) {
    if (first) { const i = upq.indexOf(u); if (i >= 0) upq.splice(i, 1); }
    first ? upq.unshift(u) : upq.push(u);
    qSave(); mixLook();
    if (!quiet) toast(first ? `Plays next: ${songName(u)}` : `Added to Up next: ${songName(u)}`);
    return;
  }
  if (!first) { upq.push(u); qSave(); if (!quiet) toast(`Added to Up next: ${songName(u)}. Nothing’s playing: tap Play in Up next.`); return; }
  qStart(u);
}
// With nothing playing: plays u from its playlist, which carries on after the queue.
function qStart(u) {
  const pl = plOf(u);
  if (!pl) return;
  blobs(pl).then(() => { mixEnd(); queue(pl, u); load(u, mix.auto ? u.mix?.lead || 0 : 0); start(); });
}
// Plays the queued song at i now.
async function qPlay(i) {
  const u = upq[i];
  if (!u || !await needBlob(u)) return;
  upq.splice(i, 1); qSave();
  if (djOn) return djLoad(decks.find(d => d.el.paused) || otherDeck(deck()), u, plOf(u));
  if (!current() || !playing) return qStart(u);
  qCur = u; mixEnd(); load(u, mix.auto ? u.mix?.lead || 0 : 0); start();
}

// Paints the queue wherever it shows: the header button's count, the sheet and the split-view pane.
function paintQ() {
  const b = $('qBtn');
  if (b) { b.dataset.n = upq.length || ''; b.setAttribute('aria-label', `Up next: ${plural(upq.length, 'song')}`); }
  if (!$('qSheet').hidden) renderQ($('qList'), $('qNote'));
  if (mode('queue')) renderQ($('sideQ'), $('sideQNote'));
  radioSoon();  // the radio refills, or "Keep playing" starts one (see "radio")
}
function openQ() { renderQ($('qList'), $('qNote')); openSheet('qSheet'); }
function renderQ(host, note) {
  host.textContent = '';
  const cur = current();
  if (cur) {
    const li = document.createElement('li');
    li.className = 'qnow';
    li.innerHTML = '<span class="qh"></span><span class="qt"><b></b><small></small></span>';
    li.querySelector('b').textContent = songName(cur);
    li.querySelector('small').textContent = 'Playing' + (songBy(cur) ? ' · ' + songBy(cur) : '');
    host.appendChild(li);
  }
  upq.forEach((t, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<button class="qh" aria-label="Drag to reorder" title="Drag to reorder">' + GRIP + '</button>'
      + '<button class="qt"><b></b><small></small></button><span class="qdk"></span><button class="qx" aria-label="Remove from Up next" title="Remove">×</button>';
    const [h, txt, dk, x] = li.children;
    txt.firstChild.textContent = songName(t);
    txt.lastChild.textContent = [songBy(t), bkText(t)].filter(Boolean).join(' · ');
    txt.title = djOn ? 'Load onto a free deck' : 'Play now';
    txt.onclick = () => qPlay(i);
    if (djOn) for (const d of decks) {
      const b = document.createElement('button');
      b.className = 'chip'; b.textContent = DECK(decks.indexOf(d));
      b.title = 'Load to deck ' + b.textContent;
      b.onclick = async () => { if (!await needBlob(t)) return; if (djLoad(d, t, plOf(t)) !== false && d.t === t) { upq.splice(upq.indexOf(t), 1); qSave(); } };
      dk.appendChild(b);
    }
    x.onclick = () => { upq.splice(i, 1); qSave(); mixLook(); };
    li.oncontextmenu = e => { e.preventDefault(); openVibe(t); };
    qGrip(h, li, host);
    host.appendChild(li);
  });
  const after = !djOn && playing && order.length ? order[(pos + 1) % order.length] : null;
  note.textContent = !upq.length ? 'Nothing queued. “Play next” and “Add to queue” are in a song’s menu (long press or right-click), in search, and you can drag songs here.'
    : after ? `Then “${playing.name}” carries on with ${songName(after)}.` : '';
  $('qClear').hidden = $('sideQClear').hidden = !upq.length;
  radioBar(host, note);
}
// Drag the grip up or down to move a queued song.
function qGrip(h, li, host) {
  // Listens on the window: moving the row in the page drops a pointer capture.
  h.onpointerdown = e => {
    if (e.button) return;
    e.preventDefault();
    const from = [...host.children].indexOf(li), id = e.pointerId;
    li.classList.add('qdrag');
    const move = ev => {
      if (ev.pointerId !== id) return;
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('li');
      if (!over || over === li || over.parentNode !== host || over.classList.contains('qnow')) return;
      const r = over.getBoundingClientRect();
      host.insertBefore(li, ev.clientY < r.top + r.height / 2 ? over : over.nextSibling);
    };
    const up = ev => {
      if (ev.pointerId !== id) return;
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      li.classList.remove('qdrag');
      const off = host.querySelector('.qnow') ? 1 : 0, to = [...host.children].indexOf(li);
      if (to !== from) { const [t] = upq.splice(from - off, 1); upq.splice(to - off, 0, t); qSave(); mixLook(); }
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  };
}
const qClear = () => { if (upq.length && confirm(`Clear Up next (${plural(upq.length, 'song')})?`)) { radioOff(true, true, true); upq = []; qSave(); mixLook(); } };
$('qBtn').onclick = () => wide.matches && split === 'queue' ? setSplit(null) : openQ();
$('qClear').onclick = $('sideQClear').onclick = qClear;
$('vibeNext').onclick = () => { if (vibeSong) qAdd(vibeSong, true); };
$('vibeQueue').onclick = () => { if (vibeSong) qAdd(vibeSong); };
$('songNext').onclick = () => { if (songFor) qAdd(songFor, true); };
$('songQueue').onclick = () => { if (songFor) qAdd(songFor); };

// Counts a play once 30 s (or half the song, if shorter) have played; not again until it's loaded again.
let playCount = null, statsTimer = 0;
function countPlay() {
  const t = current();
  if (!t || playCount === a.src || !(a.currentTime >= Math.min(30, (a.duration || 60) / 2))) return;
  playCount = a.src;
  t.plays = (t.plays || 0) + 1; t.last = Date.now();
  histLog(t);
  if (!t.temp && library().includes(t)) db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
  if (lists.some(p => p.rules?.conds.some(c => c.f === 'plays' || c.f === 'last') || ['plays', 'last'].includes(p.rules?.sort))) {
    clearTimeout(statsTimer); statsTimer = setTimeout(smartAll, 1500);
  }
}

// ---------- radio ----------
// "Radio from this song" (a song's menu and details, Now playing, Up next) keeps playing songs that fit after it,
// from every playlist. It keeps RADIO_AHEAD picks at the end of Up next, after anything you queued, so you see
// them coming; remove one and another takes its place (that one isn't picked again this radio). Settings ›
// "Keep playing when the playlist ends" starts one from a playlist's last song instead of starting it over.
// Playing a song from a playlist, Stop, Clear in Up next or DJ mode end it.
// Each pick is scored against the song before it (so the chain flows) and the song it started from (so it
// doesn't drift off), higher is better:
//   flow    0.8 × 0–1  tempo (or half/double) and Camelot key, as for the energy curve (energyStep),
//           + 0.25     where "Mixes well next" would list it (mixFit: same/neighbouring key, tempo within 6 %)
//   vibe    0.9 × 0–1  the same vibe 1, else by how far apart the two vibes' energies are; 60 % the song before, 40 % the start
//   energy  1.0 × 0–1  how close to the energy wanted (radio.dir): the song before's pulled towards the start's,
//                      or a step up or down; −0.3 for going the other way
//   genre   +0.25      the same genre as either
//   artist  +0.15      the start's artist; −0.3 for each time the artist is among the last songs
//   taste   ±0.16 by stars (none: 0), up to +0.12 for many plays, −0.25 per skip this session, −0.4 played this last hour
//   chance  0–0.3      random, so it isn't the same chain every time
// Anything not known (not listened to yet, no tags) counts as a middling 0.4. Never picked: songs in Up next or
// just removed from it, the last RADIO_RECENT songs heard (this radio and the history), songs played in the last
// RADIO_MINS minutes, the artist of the song before. With few songs those rules ease off one by one.
const RADIO_AHEAD = 3, RADIO_RECENT = 25, RADIO_MINS = 90, RADIO_RANDOM = 0.3;
const RADIO_DIRS = { keep: 'Keep the energy', up: 'Build up', down: 'Wind down' };
const radio = { end: false, dir: 'keep', ...store.get('radio', {}) };  // settings (store 'radio')
if (!RADIO_DIRS[radio.dir]) radio.dir = 'keep';
// The radio playing: {seed, why: 'song'|'end', picks (in Up next), ban (removed: not again), heard (newest last)}.
let rad = null, rEndFor = null;  // rEndFor: the last song "Keep playing" started (or was stopped) for
const rSkips = new Map();  // song → times Next was tapped before it counted as played, this session

function radioSet(change) {
  Object.assign(radio, change);
  store.set('radio', { end: radio.end, dir: radio.dir });
  if (!radio.end && rad?.why === 'end') radioOff();
  $('radioEnd').setAttribute('aria-checked', radio.end);
  radioSoon();
}
function radioSave() {
  store.set('radioNow', rad && { seed: rad.seed.id, why: rad.why, picks: [...rad.picks].map(t => t.id), ban: [...rad.ban].slice(-50).map(t => t.id) });
}
// After a reload: the radio carries on with the picks Up next kept (start up, after qRestore).
function radioRestore() {
  const r = store.get('radioNow'), byId = new Map(library().map(t => [t.id, t])), seed = r && byId.get(r.seed);
  if (!seed) return;
  const got = ids => (Array.isArray(ids) ? ids : []).map(id => byId.get(id)).filter(Boolean);
  rad = { seed, why: r.why === 'end' ? 'end' : 'song', picks: new Set(got(r.picks).filter(t => upq.includes(t))), ban: new Set(got(r.ban)), heard: [] };
  if (rad.why === 'end') rEndFor = current();
  paintQ();
}

async function radioStart(t, why = 'song') {
  if (djOn) return toast('Radio isn’t on in DJ mode.');
  if (!t || !await needBlob(t)) return toast('That file is missing from this device. Remove it and add it again.');
  if (rad) radioOff(true, true);
  const i = upq.indexOf(t);
  if (i >= 0) upq.splice(i, 1);
  rad = { seed: t, why, picks: new Set(), ban: new Set(), heard: [] };
  histLoad().then(() => radioSoon());  // the history read, recent plays count too
  if (current() !== t) {
    if (!current() || !playing) qStart(t);
    else { qCur = t; mixEnd(); load(t, cueFrom(t)); start(); }
  }
  await radioFill();
  if (why === 'song') toast(`Radio from “${songName(t)}”: songs that fit come next.`);
}
// Ends the radio; `drop` takes its picks out of Up next too (otherwise they stay as songs you queued).
function radioOff(drop = true, quiet = false) {
  if (!rad) return;
  const r = rad;
  rad = null;
  if (r.why === 'end') rEndFor = current();
  if (drop) upq = upq.filter(t => !r.picks.has(t));
  radioSave(); qSave(); mixLook();
  if (!quiet) toast('Radio off.');
}

// From paintQ: whenever the queue or the song playing changes.
function radioSoon() { clearTimeout(radioSoon.t); radioSoon.t = setTimeout(radioCheck, 0); }  // hoisted: paintQ may run first
function radioCheck() {
  const c = current();
  $('npRadio').hidden = !c || djOn || rad?.seed === c;
  if (djOn) { if (rad) radioOff(false, true); return; }
  if (!rad) {
    // "Keep playing": the last song of the playlist started with nothing queued after it.
    if (radio.end && c && playing && order.length && pos === order.length - 1 && !upq.length && rEndFor !== c) {
      rEndFor = c; radioStart(c, 'end');
    }
    return;
  }
  if (!c) return;
  // A song played from a playlist (not one of the radio's, nor the song it started from): that's the end of it.
  if (!qCur && c !== rad.seed && !rad.heard.includes(c)) return radioOff(true, true);
  if (rad.heard[rad.heard.length - 1] !== c) { rad.heard.push(c); if (rad.heard.length > 60) rad.heard.shift(); }
  // "Add to queue" puts a song last: songs you pick go before the radio's.
  const last = upq[upq.length - 1], first = upq.findIndex(t => rad.picks.has(t));
  if (last && !rad.picks.has(last) && first >= 0 && first < upq.length - 1) { upq.pop(); upq.splice(first, 0, last); return qSave(); }
  let gone = false;
  for (const t of rad.picks) if (!upq.includes(t)) {
    rad.picks.delete(t); gone = true;
    if (t !== c && !rad.heard.includes(t)) rad.ban.add(t);  // taken out by hand: not that one again
  }
  if (rad.picks.size < RADIO_AHEAD) radioFill();
  else if (gone) radioSave();
}

let rFill = null;
function radioFill() {
  return rFill ||= (async () => {
    for (let tries = 0; rad && !djOn && rad.picks.size < RADIO_AHEAD && tries < RADIO_AHEAD * 3; tries++) {
      const r = rad, u = radioPick(r);
      if (!u) break;
      if (!await needBlob(u)) { r.ban.add(u); continue; }
      if (rad !== r || upq.includes(u)) continue;
      r.picks.add(u); upq.push(u);
    }
    radioSave(); qSave(); mixLook();
  })().finally(() => { rFill = null; });
}

// The songs heard lately, newest first: song → how many songs ago.
function radioRecent(r) {
  const seq = [current(), ...[...r.heard].reverse(), r.seed], byId = new Map(library().map(t => [t.id, t]));
  if (hist) for (let i = hist.length - 1, n = 0; i >= 0 && n < RADIO_RECENT * 2; i--, n++) seq.push(byId.get(hist[i].t));
  const ago = new Map();
  seq.forEach((t, i) => { if (t && !ago.has(t)) ago.set(t, i); });
  return ago;
}
const radioVibeSim = (x, y) => {
  const p = x.myVibe || x.vibe, q = y.myVibe || y.vibe;
  return !p || !q ? 0.4 : p === q ? 1 : Math.max(0, 1 - Math.abs((ENERGY_VIBE[p] ?? 0.5) - (ENERGY_VIBE[q] ?? 0.5)) / 0.4);
};
// The next song for radio r, after the last in Up next (or the song playing), or null.
function radioPick(r) {
  const c = current(), chain = [...(c ? [c] : []), ...upq], prev = chain[chain.length - 1] || r.seed, seed = r.seed;
  const inQ = new Set(chain), ago = radioRecent(r), now = Date.now();
  const pool = library().filter(u => !inQ.has(u) && !r.ban.has(u) && !u.temp && playable(u));
  const B = bpmOf(prev), K = keyOf(prev), P = { b: B, k: K };
  const ep = energyOf(prev)?.e, es = energyOf(seed)?.e, base = ep ?? es;
  const want = base == null ? null : radio.dir === 'up' ? Math.min(1, base + 0.07) : radio.dir === 'down' ? Math.max(0, base - 0.07)
    : ep != null && es != null ? 0.6 * ep + 0.4 * es : base;
  const lately = [...[...r.heard].slice(-6), ...upq].map(t => lc(songBy(t))).filter(Boolean);
  const pa = lc(songBy(prev)), sa = lc(songBy(seed)), pg = lc(prev.genre), sg = lc(seed.genre);
  const score = u => {
    const a = lc(songBy(u)), g = lc(u.genre), e = energyOf(u)?.e, fit = (B || K) && mixFit(B, K, u);
    let s = 0.8 * (1 - energyStep(P, { b: bpmOf(u), k: keyOf(u) }) / 2.3) + (fit ? 0.25 : 0);
    s += 0.9 * (0.6 * radioVibeSim(prev, u) + 0.4 * radioVibeSim(seed, u));
    s += e == null || want == null ? 0.4 : 1 - Math.min(1, Math.abs(e - want) / 0.25);
    if (e != null && base != null && (radio.dir === 'up' && e < base - 0.02 || radio.dir === 'down' && e > base + 0.02)) s -= 0.3;
    if (g && (g === pg || g === sg)) s += 0.25;
    if (a && a === sa) s += 0.15;
    if (a) s -= 0.3 * lately.filter(x => x === a).length;
    s += (u.rating ? (u.rating - 3) * 0.08 : 0) + Math.min(0.12, 0.03 * Math.log1p(u.plays || 0));
    s -= 0.25 * Math.min(3, rSkips.get(u) || 0) + (u.last > now - 36e5 ? 0.4 : 0);
    return s + Math.random() * RADIO_RANDOM;
  };
  // Strict first; with too few songs left, the rules ease off.
  for (const [n, mins, artist] of [[RADIO_RECENT, RADIO_MINS, true], [10, 20, true], [3, 0, true], [3, 0, false], [1, 0, false]]) {
    const ok = pool.filter(u => !(ago.get(u) < n) && !(mins && u.last > now - mins * 6e4) && !(artist && pa && lc(songBy(u)) === pa));
    if (!ok.length) continue;
    let best = null, top = -Infinity;
    for (const u of ok) { const s = score(u); if (s > top) { top = s; best = u; } }
    return best;
  }
  return null;
}

// Next tapped before the song counted as played (see countPlay): a skip, which the radio weighs.
function radioSkip() {
  const c = current();
  if (c && playCount !== a.src) rSkips.set(c, (rSkips.get(c) || 0) + 1);
}

// The radio's line in Up next (sheet and pane): what it's from, the energy, Stop; or a button to start one.
// Its picks get a "Radio ·" mark.
function radioBar(host, note) {
  const bar = host.parentNode.querySelector('.qradio'), c = current();
  [...host.children].filter(li => !li.classList.contains('qnow')).forEach((li, i) => li.classList.toggle('qpick', !!rad?.picks.has(upq[i])));
  if (!bar) return;
  bar.hidden = djOn || !c && !rad;
  bar.textContent = '';
  if (bar.hidden) return;
  if (!rad) {
    const b = document.createElement('button');
    b.className = 'chip'; b.textContent = 'Radio from this song';
    b.title = 'Keeps playing songs that fit after the one playing';
    b.onclick = () => radioStart(current());
    bar.appendChild(b);
    return;
  }
  bar.innerHTML = '<span class="grow">Radio from <b></b></span><span class="seg" role="group" aria-label="Energy"></span><button class="chip">Stop</button>';
  const [what, seg, stop] = bar.children;
  what.querySelector('b').textContent = '“' + songName(rad.seed) + '”';
  for (const [v, name] of Object.entries(RADIO_DIRS)) {
    const b = document.createElement('button');
    b.textContent = name; b.setAttribute('aria-pressed', radio.dir === v);
    b.onclick = () => radioDir(v);
    seg.appendChild(b);
  }
  stop.onclick = () => radioOff();
  note.textContent = 'Songs that fit keep coming, picked from all your playlists. Remove one and another takes its place.';
}
// A new direction: the picks waiting are picked again.
function radioDir(v) {
  if (radio.dir === v) return;
  radioSet({ dir: v });
  if (!rad) return;
  upq = upq.filter(t => !rad.picks.has(t)); rad.picks.clear();
  radioFill();
}
$('radioEnd').setAttribute('aria-checked', radio.end);
$('radioEnd').onclick = () => radioSet({ end: !radio.end });
$('vibeRadio').onclick = () => { if (vibeSong) { closeSheet($('vibeSheet')); radioStart(vibeSong); } };
$('songRadio').onclick = () => { if (songFor) { closeSheet($('songSheet')); radioStart(songFor); } };
$('npRadio').onclick = () => radioStart(current());

// ---------- smart playlists ----------
// A playlist with rules (pl.rules = {match: 'all'|'any', conds: [{f, op, v, v2}], sort, limit}) picks its own songs
// from every other playlist, and picks again as songs come in, get listened to (vibe, tempo, key) or played.
// Its songs are saved too, so it opens, exports (a snapshot) and plays like any other.
const SMART_FIELDS = {
  vibe: { name: 'Vibe', ops: { is: 'is', not: 'isn’t' }, kind: 'vibe' },
  genre: { name: 'Genre', ops: { has: 'contains', is: 'is', not: 'doesn’t contain' }, kind: 'text' },
  artist: { name: 'Artist', ops: { has: 'contains', not: 'doesn’t contain' }, kind: 'text' },
  album: { name: 'Album', ops: { has: 'contains', not: 'doesn’t contain' }, kind: 'text' },
  title: { name: 'Title or file', ops: { has: 'contains', not: 'doesn’t contain' }, kind: 'text' },
  bpm: { name: 'BPM', ops: { in: 'between' }, kind: 'range' },
  key: { name: 'Key', ops: { is: 'is', fits: 'mixes with' }, kind: 'key' },
  added: { name: 'Added', ops: { in: 'in the last', out: 'not in the last' }, kind: 'days' },
  plays: { name: 'Plays', ops: { ge: 'at least', le: 'at most' }, kind: 'num' },
  last: { name: 'Last played', ops: { in: 'in the last', out: 'not in the last' }, kind: 'days' },
  rating: { name: 'Rating', ops: { ge: 'at least', le: 'at most' }, kind: 'num' },
  fmt: { name: 'Format', ops: { is: 'is', not: 'isn’t' }, kind: 'fmt' },
};
const SMART_SORT = { none: 'Playlist order', title: 'Title', artist: 'Artist', added: 'Newest added', plays: 'Most played',
  last: 'Recently played', least: 'Least played', rated: 'Highest rated',bpm: 'BPM', key: 'Key (Camelot)', energy: 'Energy curve', random: 'Random' };
const FORMATS = ['mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'aiff', 'wma'];
const fmtOf = t => (t.name.split('.').pop() || '').toLowerCase().replace(/^(oga)$/, 'ogg').replace(/^aif$/, 'aiff');
const lc = s => (s || '').toLowerCase();
const DAY = 864e5;
function smartTest(t, c) {
  const v = c.v ?? '', n = +v;
  switch (c.f) {
    case 'vibe': return (t.vibe === v) === (c.op === 'is');
    case 'genre': { const g = lc(t.genre); return c.op === 'is' ? g === lc(v) : g.includes(lc(v)) === (c.op === 'has'); }
    case 'artist': return lc(songBy(t)).includes(lc(v)) === (c.op === 'has');
    case 'album': return lc(t.info?.album).includes(lc(v)) === (c.op === 'has');
    case 'title': return (lc(songName(t)).includes(lc(v)) || lc(t.name).includes(lc(v))) === (c.op === 'has');
    case 'bpm': { const b = bpmOf(t); return b > 0 && (!(+c.v > 0) || b >= +c.v) && (!(+c.v2 > 0) || b <= +c.v2); }
    case 'key': { const k = keyOf(t), st = keyStep(v, k); return !!k && (c.op === 'is' ? k === v : st != null && st <= 1); }
    case 'added': return !!t.added && (Date.now() - t.added <= n * DAY) === (c.op === 'in');
    case 'last': return (!!t.last && Date.now() - t.last <= n * DAY) === (c.op === 'in');
    case 'plays': return c.op === 'ge' ? (t.plays || 0) >= n : (t.plays || 0) <= n;
    case 'rating': return c.op === 'ge' ? (t.rating || 0) >= n : (t.rating || 0) <= n;
    case 'fmt': return (fmtOf(t) === v) === (c.op === 'is');
  }
  return true;
}
const seeded = (id, seed) => { let x = (id * 2654435761 + seed * 40503) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; return (x ^ (x >>> 13)) >>> 0; };
function smartPick(r) {
  const pool = [...new Set(lists.filter(p => !p.rules).flatMap(p => p.tracks))];
  const conds = (r.conds || []).filter(c => SMART_FIELDS[c.f]);
  let out = !conds.length ? pool : pool.filter(t => r.match === 'any' ? conds.some(c => smartTest(t, c)) : conds.every(c => smartTest(t, c)));
  const by = {
    title: (x, y) => songName(x).localeCompare(songName(y)),
    artist: (x, y) => songBy(x).localeCompare(songBy(y)) || songName(x).localeCompare(songName(y)),
    added: (x, y) => (y.added || 0) - (x.added || 0),
    plays: (x, y) => (y.plays || 0) - (x.plays || 0) || (y.last || 0) - (x.last || 0),
    least: (x, y) => (x.plays || 0) - (y.plays || 0),
    last: (x, y) => (y.last || 0) - (x.last || 0),
    rated: (x, y) => (y.rating || 0) - (x.rating || 0) || (y.plays || 0) - (x.plays || 0),
    bpm: (x, y) => (bpmOf(x) || 999) - (bpmOf(y) || 999),
    key: (x, y) => (CAMELOT.indexOf(keyOf(x)) + 1 || 99) - (CAMELOT.indexOf(keyOf(y)) + 1 || 99) || (bpmOf(x) || 999) - (bpmOf(y) || 999),
    random: (x, y) => seeded(x.id, r.seed || 1) - seeded(y.id, r.seed || 1),
  }[r.sort];
  if (by) out = [...out].sort(by);
  // the limit first, so the curve's wind-down isn't cut off
  if (r.sort === 'energy') return energyOrder(r.limit > 0 ? out.slice(0, r.limit) : out).tracks;
  return r.limit > 0 ? out.slice(0, r.limit) : out;
}
// Picks a smart playlist's songs again; saves and repaints only if they changed.
function smartRun(pl) {
  if (!pl.rules) return false;
  const next = smartPick(pl.rules);
  if (next.length === pl.tracks.length && next.every((t, i) => t === pl.tracks[i])) return false;
  pl.tracks = next; pl.ready = null;
  savePl(pl);
  if (playing === pl && !djOn) {
    // The song playing stays where it is; songs that left go, new ones join (shuffled in, with shuffle on).
    const c = order[pos], kept = order.filter(t => next.includes(t) || t === c), fresh = next.filter(t => !kept.includes(t));
    order = shuffle || !next.includes(c) ? [...kept, ...(shuffle ? shuffled(fresh) : fresh)] : queueSrc(pl, c);
    pos = order.indexOf(c);
    mixLook();
  }
  return true;
}
let smartTimer = 0;
function smartAll() {
  clearTimeout(smartTimer);
  let changed = false;
  for (const pl of lists) if (pl.rules && smartRun(pl)) changed = true;
  if (!changed) return;
  if (view?.rules) { blobs(view); renderList(); renderBar(); }
  if (mode('two') && sidePl?.rules) renderSideTwo();
  renderSide();
}
const smartSoon = () => { clearTimeout(smartTimer); smartTimer = setTimeout(smartAll, 800); };

// The rules sheet: new (from + New › Smart playlist) or editing one (About this playlist › Edit rules).
let smartFor = null, smartDraft = null;
function openSmart(pl) {
  smartFor = pl || null;
  smartDraft = pl ? structuredClone(pl.rules) : { match: 'all', conds: [{ f: 'vibe', op: 'is', v: (window.Vibe?.VIBES || [''])[0] }], sort: 'none', limit: 0, seed: 1 + (Math.random() * 1e6 | 0) };
  $('smName').value = pl ? pl.name : '';
  $('smHead').textContent = pl ? 'Edit smart playlist' : 'New smart playlist';
  $('smSave').textContent = pl ? 'Save' : 'Make it';
  renderSmart();
  for (const id of ['newSheet', 'infoSheet']) if (!$(id).hidden) closeSheet($(id));
  openSheet('smartSheet');
}
const opt = (sel, v, label, on) => { const o = new Option(label, v, false, on); sel.add(o); return o; };
function renderSmart() {
  const r = smartDraft, host = $('smRules');
  host.textContent = '';
  for (const b of $('smMatch').children) b.setAttribute('aria-pressed', b.dataset.m === r.match);
  r.conds.forEach((c, i) => {
    const row = document.createElement('div'), F = SMART_FIELDS[c.f];
    row.className = 'smrow';
    const f = document.createElement('select'), op = document.createElement('select');
    f.setAttribute('aria-label', 'What'); op.setAttribute('aria-label', 'How');
    for (const [k, d] of Object.entries(SMART_FIELDS)) opt(f, k, d.name, k === c.f);
    for (const [k, d] of Object.entries(F.ops)) opt(op, k, d, k === c.op);
    f.onchange = () => { r.conds[i] = { f: f.value, op: Object.keys(SMART_FIELDS[f.value].ops)[0], v: smartDefault(f.value) }; renderSmart(); };
    op.onchange = () => { c.op = op.value; smartCount(); };
    row.append(f, op);
    const val = (type, v, label, set) => {
      const x = document.createElement('input');
      x.className = 'field'; x.type = type; x.value = v ?? ''; x.setAttribute('aria-label', label);
      if (type === 'number') { x.inputMode = 'decimal'; x.min = 0; }
      x.oninput = () => { set(x.value); smartCount(); };
      row.appendChild(x);
      return x;
    };
    if (F.kind === 'vibe' || F.kind === 'fmt' || F.kind === 'key') {
      const s = document.createElement('select');
      s.setAttribute('aria-label', F.name);
      const vals = F.kind === 'vibe' ? (window.Vibe?.VIBES || []).map(v => [v, v]) : F.kind === 'fmt' ? FORMATS.map(v => [v, v.toUpperCase()]) : CAMELOT.map(k => [k, keyLabel(k)]);
      for (const [v, l] of vals) opt(s, v, l, v === c.v);
      if (c.v == null || !vals.some(([v]) => v === c.v)) c.v = s.value;
      s.onchange = () => { c.v = s.value; smartCount(); };
      row.appendChild(s);
    } else if (F.kind === 'range') {
      val('number', c.v, 'From BPM', v => c.v = v).placeholder = 'from';
      val('number', c.v2, 'To BPM', v => c.v2 = v).placeholder = 'to';
    } else if (F.kind === 'days') { val('number', c.v, 'Days', v => c.v = v); row.insertAdjacentHTML('beforeend', '<span class="smu">days</span>'); }
    else if (F.kind === 'num') val('number', c.v, F.name, v => c.v = v);
    else val('text', c.v, F.name, v => c.v = v).placeholder = 'text';
    const x = document.createElement('button');
    x.className = 'chip'; x.textContent = '×'; x.setAttribute('aria-label', 'Remove this rule');
    x.onclick = () => { r.conds.splice(i, 1); renderSmart(); };
    row.appendChild(x);
    host.appendChild(row);
  });
  const sort = $('smSort');
  sort.textContent = '';
  for (const [k, l] of Object.entries(SMART_SORT)) opt(sort, k, l, k === r.sort);
  $('smLimit').value = r.limit || '';
  smartCount();
}
const smartDefault = f => ({ vibe: (window.Vibe?.VIBES || [''])[0], fmt: 'mp3', key: '8A', added: 30, last: 30, plays: 1, rating: 4 })[f] ?? '';
function smartCount() {
  const n = smartPick(smartDraft).length;
  $('smCount').textContent = `${plural(n, 'song')} match now.` + (smartDraft.conds.some(c => ['bpm', 'key', 'vibe'].includes(c.f)) && sortRun ? ' Songs still being listened to join as they’re done.' : '');
}
$('smMatch').onclick = e => { const b = e.target.closest('[data-m]'); if (b) { smartDraft.match = b.dataset.m; renderSmart(); } };
$('smAdd').onclick = () => { smartDraft.conds.push({ f: 'genre', op: 'has', v: '' }); renderSmart(); };
$('smSort').onchange = () => { smartDraft.sort = $('smSort').value; if (smartDraft.sort === 'random') smartDraft.seed = 1 + (Math.random() * 1e6 | 0); smartCount(); };
$('smLimit').oninput = () => { smartDraft.limit = Math.max(0, Math.floor(+$('smLimit').value || 0)); smartCount(); };
$('smSave').onclick = () => {
  const r = smartDraft, name = $('smName').value.trim() || 'Smart playlist';
  r.conds = r.conds.filter(c => c.f === 'bpm' || c.f === 'plays' || String(c.v ?? '').trim() !== '');
  let pl = smartFor;
  if (pl) { pl.rules = r; pl.name = name; smartRun(pl); savePl(pl); }
  else {
    pl = { id: tempId--, name, note: '', rules: r, tracks: smartPick(r), ready: null };
    lists.push(pl);
    if (dbOK) db.put('playlists', { name, note: '', rules: r, tracks: [] }).then(id => { pl.id = id; savePl(pl); }).catch(() => { pl.temp = true; });
  }
  closeSheet($('smartSheet'));
  showPl(pl);
  toast(`“${pl.name}”: ${plural(pl.tracks.length, 'song')}. It keeps itself up to date.`);
};
$('newSmart').onclick = () => openSmart(null);
$('infoRules').onclick = () => { const pl = infoPl; saveInfo(); openSmart(pl); };
// The little mark in front of a smart playlist's name.
const SMART_SVG = '<svg class="smi" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4zM18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/></svg>';
function nameOf(el, pl) { el.textContent = pl.name; if (pl.rules) { el.insertAdjacentHTML('afterbegin', SMART_SVG); el.title ||= 'Smart playlist'; } }

// ---------- library search ----------
// Every song in every playlist, by title, artist, album, file name and genre. The index (lowercase, accents
// stripped) is built once and again only when songs change (srchDirty), and typing is debounced.
let srchIdx = null, srchTimer = 0;
const fold = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const srchDirty = () => { srchIdx = null; };
function srchBuild() {
  return srchIdx ||= library().map(t => ({ t, s: fold([songName(t), songBy(t), t.info?.album, t.name, t.genre, t.path, t.vibe].filter(Boolean).join(' \u0001 ')) }));
}
function openSearch() {
  if (!$('srchSheet').hidden) return $('srchQ').focus();
  openSheet('srchSheet');
  srchRun();
  setTimeout(() => { $('srchQ').focus(); $('srchQ').select(); }, 60);
}
const SRCH_MAX = 150;
function srchRun() {
  const q = fold($('srchQ').value).trim(), host = $('srchList');
  host.textContent = '';
  const idx = srchBuild();
  libChips(q);
  if (!q && libView) return libRun(host);  // Most played, History… (see "ratings and history")
  if (!q) { $('srchNote').textContent = `${plural(idx.length, 'song')} in your playlists. Type to search titles, artists, albums, file names and genres.`; return; }
  const words = q.split(/\s+/), hits = [];
  for (const e of idx) if (words.every(w => e.s.includes(w))) hits.push(e.t);
  $('srchNote').textContent = !hits.length ? 'Nothing found.' : hits.length > SRCH_MAX ? `${hits.length} found; the first ${SRCH_MAX} shown. Type more to narrow it down.` : plural(hits.length, 'song') + ' found.';
  const frag = document.createDocumentFragment();
  for (const t of hits.slice(0, SRCH_MAX)) frag.appendChild(srchRow(t));
  host.appendChild(frag);
}
function srchRow(t) {
  const li = document.createElement('li'), pl = plOf(t);
  li.innerHTML = '<button class="qt"><b></b><small></small></button><span class="sacts">'
    + '<button class="chip" data-a="next" title="Play next">Next</button><button class="chip" data-a="queue" title="Add to Up next">Queue</button>'
    + '<select class="chip" aria-label="Add to playlist"><option value="">+ List</option></select>'
    + '<button class="chip" data-a="go" title="Go to its playlist">Go</button></span>';
  const [txt, acts] = li.children, sel = acts.querySelector('select');
  txt.firstChild.textContent = songName(t);
  txt.lastChild.textContent = [songBy(t), t.info?.album, pl && '“' + pl.name + '”'].filter(Boolean).join(' · ');
  txt.title = djOn ? 'Load onto a free deck' : 'Play';
  txt.onclick = async () => {
    if (!await needBlob(t)) return toast('That file is missing from this device. Remove it and add it again.');
    if (djOn) return djTap(pl, t, 'main');
    tapTrack(pl, t);
  };
  for (const p of lists) if (!p.rules && !p.tracks.includes(t)) opt(sel, p.id, p.name);
  sel.onchange = () => { const p = lists.find(x => String(x.id) === sel.value); if (p) addTo(p, t); sel.closest('li').replaceWith(srchRow(t)); };
  acts.onclick = e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'next') qAdd(t, true);
    else if (a === 'queue') qAdd(t);
    else if (a === 'go' && pl) {
      closeSheet($('srchSheet'));
      $('warn').hidden = true; showPl(pl);
      const li = list.children[pl.tracks.indexOf(t)];
      if (li) { li.hidden = false; li.scrollIntoView({ block: 'center' }); li.classList.add('flash'); setTimeout(() => li.classList.remove('flash'), 1600); }
    }
  };
  li.oncontextmenu = e => { e.preventDefault(); openVibe(t); };
  return li;
}
$('srchQ').oninput = () => { clearTimeout(srchTimer); srchTimer = setTimeout(srchRun, 120); };
$('srchQ').onkeydown = e => { if (e.key === 'Enter') { clearTimeout(srchTimer); srchRun(); $('srchList').querySelector('.qt')?.click(); } };
$('srchBtn').onclick = openSearch;
addEventListener('keydown', e => {
  const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
  if ((e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) || ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f')) {
    if (typing && e.target !== $('srchQ') && e.key === '/') return;
    e.preventDefault(); openSearch();
  }
});

// ---------- duplicates ----------
// Likely the same song twice: the same title and artist (cleaned up: case, accents, "(Remastered)", "feat."…)
// and lengths within 2 s, or files of exactly the same size. Keeping one puts it in place of the others in
// every playlist (and Up next); the others' stored copies are then removed from the app. Files on your disk are
// never touched, and nothing goes without a confirm.
const normT = s => fold(s).replace(/\s*[([](?:[^)\]]*(?:remaster|live|version|edit|mix|mono|stereo|explicit|clean|radio|feat|ft\.)[^)\]]*)[)\]]/g, '')
  .replace(/\b(feat|ft)\.?\s.*$/, '').replace(/^\d{1,3}\s*[-._)]\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
function dupGroups() {
  const songs = library(), parent = new Map(songs.map(t => [t, t]));
  const root = t => { while (parent.get(t) !== t) t = parent.get(t); return t; };
  const join = (x, y) => parent.set(root(x), root(y));
  const byName = new Map(), bySize = new Map();
  for (const t of songs) {
    const k = normT(songName(t)) + '|' + normT(songBy(t));
    if (k.length > 1) (byName.get(k) || byName.set(k, []).get(k)).push(t);
    const k2 = t.size > 0 && fileHash.get(t);  // same size and the same bytes (sampled), see dupHashes()
    if (k2) (bySize.get(k2) || bySize.set(k2, []).get(k2)).push(t);
  }
  for (const g of byName.values()) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++)
    if (g[i].dur > 0 && g[j].dur > 0 && Math.abs(g[i].dur - g[j].dur) <= 2) join(g[i], g[j]);
  for (const g of bySize.values()) for (let i = 1; i < g.length; i++) join(g[0], g[i]);
  const out = new Map();
  for (const t of songs) { const r = root(t); (out.get(r) || out.set(r, []).get(r)).push(t); }
  return [...out.values()].filter(g => g.length > 1);
}
// Files of the same size get a fingerprint: SHA-256 of 3 × 64 KB (start, middle, end). Two songs of the same length
// at a constant bitrate can be the same size, so the size alone isn't enough.
const fileHash = new WeakMap();
async function dupHashes() {
  const by = new Map();
  for (const t of library()) if (t.size > 0) (by.get(t.size) || by.set(t.size, []).get(t.size)).push(t);
  const todo = [...by.values()].filter(g => g.length > 1).flat().filter(t => !fileHash.has(t));
  for (const t of todo) {
    const b = await needBlob(t);
    if (!b || !crypto.subtle) continue;
    const K = 65536, at = [0, Math.max(0, (b.size >> 1) - K / 2), Math.max(0, b.size - K)];
    try {
      const buf = await new Blob(at.map(x => b.slice(x, x + K))).arrayBuffer();
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
      fileHash.set(t, b.size + ':' + Array.from(h.slice(0, 12), x => x.toString(16).padStart(2, '0')).join(''));
    } catch {}
  }
}
// The copy to keep by default: lossless first, then the highest bitrate, then the biggest.
const LOSSLESS = /^(flac|wav|aiff|alac)$/;
const dupRank = t => (LOSSLESS.test(fmtOf(t)) ? 1e7 : 0) + (t.info?.kbps || 0) * 1e3 + (t.size || 0) / 1e6;
const dupPick = new Set();  // the copies picked to keep
async function openDups() {
  openSheet('dupSheet');
  $('dupNote').textContent = 'Looking…'; $('dupList').textContent = '';
  // Durations and bitrates come from the song details; read those that aren't known yet (only for candidates).
  await dupHashes();
  const groups = dupGroups();
  await Promise.all(groups.flat().filter(t => !infoOK(t)).slice(0, 200).map(t => detailsOf(t).catch(() => null)));
  renderDups();
}
function renderDups() {
  const groups = dupGroups(), host = $('dupList');
  host.textContent = '';
  $('dupNote').textContent = !groups.length ? 'No duplicates found.' + (sortRun ? ' Some songs haven’t been read yet; look again later.' : '')
    : `${plural(groups.length, 'group')} of likely duplicates. Pick the one to keep in each; it takes the others’ place in every playlist.`;
  groups.forEach((g, gi) => {
    g.sort((x, y) => dupRank(y) - dupRank(x));
    const keep = g.find(t => dupPick.has(t)) || g[0];
    const box = document.createElement('li');
    box.className = 'dupg';
    for (const t of g) {
      const row = document.createElement('label');
      row.className = 'duprow';
      row.innerHTML = `<input type="radio" name="dup${gi}"><span class="qt"><b></b><small></small><small></small></span>`;
      const [r, txt] = row.children;
      r.checked = t === keep;
      r.onchange = () => { for (const x of g) dupPick.delete(x); dupPick.add(t); };
      txt.children[0].textContent = songName(t) + (songBy(t) ? ' — ' + songBy(t) : '');
      txt.children[1].textContent = [fmtOf(t).toUpperCase(), t.info?.kbps && t.info.kbps + ' kbps', t.dur && fmt(t.dur), t.size && size(t.size), t.name].filter(Boolean).join(' · ');
      txt.children[2].textContent = 'In ' + lists.filter(p => !p.rules && p.tracks.includes(t)).map(p => '“' + p.name + '”').join(', ');
      box.appendChild(row);
    }
    const go = document.createElement('button');
    go.className = 'chip'; go.textContent = 'Keep the picked one';
    go.onclick = () => dupMerge(g.find(t => dupPick.has(t)) || g[0], g);
    box.appendChild(go);
    host.appendChild(box);
  });
}
async function dupMerge(keep, g) {
  const drop = g.filter(t => t !== keep);
  if (!confirm(`Keep “${songName(keep)}” (${fmtOf(keep).toUpperCase()}${keep.info?.kbps ? ', ' + keep.info.kbps + ' kbps' : ''}) and put it in place of ${plural(drop.length, 'other copy', 'other copies')} in every playlist?\n\nThe other ${drop.length > 1 ? 'copies are' : 'copy is'} then removed from this app. Files on your disk aren’t touched.`)) return;
  const gone = new Set(drop);
  for (const t of drop) {
    keep.plays = (keep.plays || 0) + (t.plays || 0);
    keep.last = Math.max(keep.last || 0, t.last || 0) || undefined;
    if (t.added && (!keep.added || t.added < keep.added)) keep.added = t.added;
    if (!keep.myVibe && t.myVibe) { keep.myVibe = t.myVibe; keep.vibe = vibeOf(keep); }
  }
  for (const pl of lists) {
    if (pl.rules || !pl.tracks.some(t => gone.has(t))) continue;
    const out = [];
    for (const t of pl.tracks) { const u = gone.has(t) ? keep : t; if (!out.includes(u)) out.push(u); }
    pl.tracks = out; pl.ready = null;
    savePl(pl);
  }
  // The song playing (or queued) keeps playing; it's the kept copy from now on.
  order = [...new Set(order.map(t => gone.has(t) ? keep : t))];
  const cur = current();
  if (cur && gone.has(cur)) { if (qCur) qCur = keep; else pos = order.indexOf(keep); keep.blob ||= cur.blob; }
  else pos = order.indexOf(cur);
  upq = upq.map(t => gone.has(t) ? keep : t); qSave();
  if (!keep.temp) db.put('tracks', { id: keep.id, ...record(keep) }).catch(() => {});
  await db.del('tracks', unused(drop).map(t => t.id), 't', 'c', 'l', 'w').catch(() => {});
  srchDirty(); smartAll(); render();
  toast(`Kept “${songName(keep)}”; ${plural(drop.length, 'copy', 'copies')} removed.`);
  renderDups();
}
$('dupOpen').onclick = () => { closeSheet($('setSheet')); openDups(); };

// ---------- ratings and history ----------
// Stars (t.rating, 0–5) are set in the song's details, the vibe sheet (long-press or right-click a song) and Now
// playing; tapping the stars it has clears them. Each counted play (see countPlay) is also logged in the 'history'
// store with the song's name then, so songs removed since still show. The search sheet's chips show Most played,
// Recently added, Recently played, Top rated (picked by smartPick, like a smart playlist) and the history.
const STAR_HOSTS = { songStars: () => songFor, vibeStars: () => vibeSong, npStars: () => current() };
const STAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4-4.7-4.4 6.4-.8z"/></svg>';
function paintStars() {
  for (const [id, get] of Object.entries(STAR_HOSTS)) {
    const host = $(id), t = get(), n = t?.rating || 0;
    if (!host) continue;
    host.hidden = !t;
    if (!t) continue;
    if (!host.children.length) for (let i = 1; i <= 5; i++) {
      const b = document.createElement('button');
      b.innerHTML = STAR_SVG; b.setAttribute('aria-label', plural(i, 'star'));
      b.onclick = () => { const s = STAR_HOSTS[id](); if (s) setRating(s, s.rating === i ? 0 : i); };
      host.appendChild(b);
    }
    [...host.children].forEach((b, i) => { b.classList.toggle('on', i < n); b.setAttribute('aria-pressed', i < n); });
    host.title = n ? `Rated ${plural(n, 'star')}. Tap the last one again to clear it.` : 'Not rated. Tap a star to rate it.';
  }
}
function setRating(t, n) {
  t.rating = n || undefined;
  if (!t.temp && library().includes(t)) db.put('tracks', { id: t.id, ...record(t) }).catch(() => {});
  paintStars();
  if (lists.some(p => p.rules?.conds.some(c => c.f === 'rating') || p.rules?.sort === 'rated')) smartSoon();
  if (libView === 'rated' && !$('srchSheet').hidden) srchRun();
}

// "Today", "Yesterday", "Monday", "24 Nov" (with the year if it isn't this one). In English like the rest of the
// app; the time of day follows the device's own 12/24-hour habit.
function dayName(ms) {
  const d = new Date(ms), now = new Date(), ago = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / DAY);
  return ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : ago > 1 && ago < 7 ? d.toLocaleDateString('en-GB', { weekday: 'long' })
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
const clock = ms => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const when = ms => dayName(ms) + ', ' + clock(ms);
// The Listening part of a song's details (see factsInto).
const listenFacts = t => [['Played', t.plays ? plural(t.plays, 'time') : 'Not yet'], ['Last played', t.last && when(t.last)], ['Added', t.added && dayName(t.added)]];

// The log, oldest first: read once, when it's first shown. Every 50 plays it's trimmed to the last HIST_MAX.
const HIST_MAX = 1000;
let hist = null, histP = null, histSince = 50;
const histLoad = () => histP ||= (dbOK ? db.all('history').catch(() => []) : Promise.resolve([])).then(r => hist = r);
function histLog(t) {
  const e = { t: t.id, at: Date.now(), n: [songName(t), songBy(t)].filter(Boolean).join(' — ') };
  if (hist) { hist.push(e); if (hist.length > HIST_MAX) hist.splice(0, hist.length - HIST_MAX); }
  if (!dbOK || t.temp || !(t.id > 0)) return;
  db.put('history', e).then(async id => {
    e.id = id;
    if (++histSince < 50) return;
    histSince = 0;
    const keys = await db.keys('history');  // ascending, so the oldest first
    if (keys.length > HIST_MAX) await db.del('history', keys.slice(0, keys.length - HIST_MAX));
    if (hist?.length > HIST_MAX) hist.splice(0, hist.length - HIST_MAX);  // it may have been read before the trim
  }).catch(() => {});
  if (libView === 'hist' && !$('srchSheet').hidden && !$('srchQ').value.trim()) srchRun();
}
function histClear() {
  if (!hist?.length || !confirm(`Clear your listening history (${plural(hist.length, 'play')})? Play counts stay.`)) return;
  hist = []; histP = Promise.resolve(hist);
  if (dbOK) db.clear('history').catch(() => {});
  srchRun();
}

// The views, in the search sheet while nothing is typed. libTok drops a history read that's been overtaken.
const LIB_MAX = 200;
const LIB = {
  most: { rules: { conds: [{ f: 'plays', op: 'ge', v: 1 }], sort: 'plays' }, sub: t => plural(t.plays, 'play'),
    none: 'Nothing played yet. A song counts as played after 30 seconds, or half of it if it’s shorter.' },
  added: { rules: { conds: [], sort: 'added' }, sub: t => t.added ? 'Added ' + dayName(t.added) : '', none: 'No songs yet.' },
  played: { rules: { conds: [{ f: 'plays', op: 'ge', v: 1 }], sort: 'last' }, sub: t => t.last ? when(t.last) : '', none: 'Nothing played yet.' },
  rated: { rules: { conds: [{ f: 'rating', op: 'ge', v: 1 }], sort: 'rated' }, sub: t => '★'.repeat(t.rating),
    none: 'No rated songs yet. Rate one in its details, by long-pressing (or right-clicking) it, or in Now playing.' },
};
let libView = null, libTok = 0;
function libChips(q) {
  for (const b of $('libViews').children) b.setAttribute('aria-pressed', !q && b.dataset.v === libView);
  $('histClear').hidden = true;
  libTok++;
}
// A song's search row with `extra` (when, how often) in front of its line.
function libRow(t, extra) {
  const li = srchRow(t), s = li.querySelector('small');
  if (extra) s.textContent = extra + (s.textContent ? ' · ' + s.textContent : '');
  return li;
}
function libRun(host) {
  if (libView === 'hist') return histRun(host, libTok);
  if (libView === 'albums' || libView === 'artists') return albRun(host);  // see "albums and artists"
  const L = LIB[libView], songs = smartPick({ ...L.rules, limit: LIB_MAX }), name = $('libViews').querySelector(`[data-v="${libView}"]`).textContent;
  $('srchNote').textContent = !songs.length ? L.none : `${name}: ${songs.length === LIB_MAX ? 'the first ' + LIB_MAX : plural(songs.length, 'song')}.`
    + (libView === 'added' && songs.some(t => !t.added) ? ' Songs added before this was kept come last.' : '');
  const frag = document.createDocumentFragment();
  for (const t of songs) frag.appendChild(libRow(t, L.sub(t)));
  host.appendChild(frag);
}
async function histRun(host, tok, shown = 300) {
  const all = await histLoad();
  if (tok !== libTok) return;
  const rows = all.slice().sort((x, y) => y.at - x.at), byId = new Map(library().map(t => [t.id, t]));
  $('srchNote').textContent = rows.length ? `The last ${plural(rows.length, 'play')}, newest first. Plays count after 30 seconds.`
    : 'Nothing here yet. Songs show up once 30 seconds of them have played.';
  $('histClear').hidden = !rows.length;
  host.textContent = '';
  const frag = document.createDocumentFragment();
  let day = '';
  for (const e of rows.slice(0, shown)) {
    const d = dayName(e.at), t = byId.get(e.t);
    if (d !== day) { day = d; const h = document.createElement('li'); h.className = 'day'; h.textContent = d; frag.appendChild(h); }
    if (t) { frag.appendChild(libRow(t, clock(e.at))); continue; }
    // Removed from the app since (or merged as a duplicate): its name then, not playable.
    const li = document.createElement('li');
    li.className = 'gone';
    li.innerHTML = '<span class="qt"><b></b><small></small></span>';
    li.querySelector('b').textContent = e.n || 'A song';
    li.querySelector('small').textContent = clock(e.at) + ' · no longer in the app';
    frag.appendChild(li);
  }
  if (rows.length > shown) {
    const li = document.createElement('li'), b = document.createElement('button');
    li.className = 'more'; b.className = 'chip'; b.textContent = `Show more (${rows.length - shown})`;
    b.onclick = () => histRun(host, tok, shown + 300);
    li.appendChild(b); frag.appendChild(li);
  }
  host.appendChild(frag);
}
function openLib(v) {
  libView = v; $('srchQ').value = '';
  if ($('srchSheet').hidden) openSheet('srchSheet');
  srchRun();
}
$('libViews').onclick = e => {
  const b = e.target.closest('[data-v]');
  if (!b) return;
  libView = libView === b.dataset.v && !$('srchQ').value.trim() ? null : b.dataset.v;
  $('srchQ').value = '';
  srchRun();
};
$('histClear').onclick = histClear;
$('histOpen').onclick = () => { closeSheet($('setSheet')); openLib('hist'); };

// ---------- albums and artists ----------
// Two more chips in the search sheet (see "ratings and history"): Albums, a grid of covers, and Artists, a list.
// An album opens its page (disc / track order; Play, Shuffle, + Queue, + Playlist), an artist theirs (their albums,
// then their songs on other albums). Songs are grouped by their tags (t.info, see detailsOf), which are read for the
// whole library in the background (albFill: on opening a view, and a while after start-up), so it fills in as it goes:
//   album   its album tag within its folder (t.path; a last "CD 2" / "Disc 2" folder left off, so a two-disc album
//           in two folders stays one), or with no folder within its album artist (else artist). Songs with no album
//           tag make an album of their folder ("Unknown album" with none); those never play gapless.
//   artist  of an album: its album artist tag; else "Various artists" when it's tagged a compilation, or no artist
//           has at least half its songs; else the artist most of its songs have. Artists lists album artists and
//           song artists both, so someone on a compilation finds their song there.
//   order   disc, then track number, then file name (songs with no number after those with one).
// Playing an album plays its first song from its playlist and puts the rest first in Up next, so the playlist
// carries on afterwards as with any queued songs.
const VA = 'Various artists';
const albDir = p => (p || '').replace(/\/(cd|dis[ck])\s*\d+$/i, '');
const albSortKey = s => fold(s).replace(/^the\s+/, '');
const byName = (x, y) => natural(albSortKey(x), albSortKey(y));
let albCache = null;  // the grouping, rebuilt when a view is drawn, or 3 s on for gapless checks
function albIndex(fresh) {
  if (!fresh && albCache && Date.now() - albCache.at < 3000) return albCache;
  const by = new Map(), of = new Map(), artists = new Map(), lib = library();
  for (const t of lib) {
    const i = t.info || {}, dir = albDir(t.path);
    const key = i.album ? 'a' + fold(i.album) + '\u0001' + (dir || fold(i.aa || (i.comp ? VA : songBy(t)))) : 'f' + dir;
    let A = by.get(key);
    if (!A) by.set(key, A = { key, name: i.album || dir.split('/').pop() || 'Unknown album', tagged: !!i.album, tracks: [] });
    A.tracks.push(t); of.set(t, A);
  }
  const num = (v, none) => v > 0 ? v : none;
  const artist = name => { const k = fold(name); return artists.get(k) || artists.set(k, { key: k, name, albums: [], songs: [] }).get(k); };
  for (const A of by.values()) {
    A.tracks.sort((x, y) => num(x.info?.disc, 1) - num(y.info?.disc, 1) || num(x.info?.trk, 1e4) - num(y.info?.trk, 1e4) || natural(x.name, y.name));
    const n = new Map();
    for (const t of A.tracks) { const s = songBy(t); if (s) n.set(s, (n.get(s) || 0) + 1); }
    const [top, c] = [...n].sort((x, y) => y[1] - x[1])[0] || ['', 0];
    A.artist = A.tracks.find(t => t.info?.aa)?.info.aa || (A.tracks.some(t => t.info?.comp) ? VA
      : top && (c * 2 >= A.tracks.length || n.size === 1) ? top : n.size > 1 ? VA : 'Unknown artist');
    A.year = A.tracks.map(t => t.info?.year).find(Boolean) || '';
    A.discs = new Set(A.tracks.map(t => num(t.info?.disc, 1))).size;
    A.dur = A.tracks.reduce((s, t) => s + (t.dur || 0), 0);
    A.added = Math.max(0, ...A.tracks.map(t => t.added || 0));
    artist(A.artist).albums.push(A);
  }
  for (const t of lib) artist(songBy(t) || 'Unknown artist').songs.push(t);
  return albCache = { at: Date.now(), albums: [...by.values()], of, artists: [...artists.values()] };
}
// Whether u comes right after t in an album with an album tag (gapless albums).
function albNext(t, u) {
  if (!t?.info?.album || !u?.info?.album || t === u) return false;
  const { of } = albIndex(), A = of.get(t);
  return !!A && A.tagged && of.get(u) === A && A.tracks[A.tracks.indexOf(t) + 1] === u;
}

// Reads the tags of every song that hasn't had them read (as detailsOf does for one), one at a time.
let albFillP = null, albLeft = 0;
function albFill() {
  if (albFillP || !window.Vibe?.details) return;
  albFillP = (async () => {
    const todo = library().filter(t => !infoOK(t));
    albLeft = todo.length;
    for (const t of todo) {
      if (!infoOK(t)) await detailsOf(t);
      albLeft--;
      if (albLeft % 25 === 0) { albSoon(albLeft % 150 === 0); await new Promise(r => setTimeout(r, 20)); }
    }
  })().catch(() => {}).finally(() => { albFillP = null; albLeft = 0; albSoon(true); });
}
setTimeout(() => { if (library().length) albFill(); }, 20000);
// While the tags are read: the note says how many are left, and now and then the view is drawn again.
let albTimer = 0;
function albSoon(redraw) {
  const on = !$('srchSheet').hidden && (libView === 'albums' || libView === 'artists') && !$('srchQ').value.trim();
  if (!on) return;
  if (albLeft) $('albLeft')?.replaceChildren(`Reading tags… ${albLeft} left.`);
  if (redraw && !albStack.length) { clearTimeout(albTimer); albTimer = setTimeout(srchRun, 300); }
}

let albStack = [];  // the pages opened from the view: [{k: 'album' | 'artist', key}], last on screen
let albSort = store.get('albSort', 'name');
const ALB_SORT = { name: 'Name', artist: 'Artist', year: 'Newest', added: 'Recently added' };
const albArt = lazy($('srchSheet').querySelector('.panel'));
function albGo(k, key) { albStack.push({ k, key }); srchRun(); $('srchSheet').querySelector('.panel').scrollTop = 0; }
function albBack() { albStack.pop(); srchRun(); }
// The active chip tapped again on a page goes back to the view rather than closing it.
$('libViews').addEventListener('click', e => {
  const b = e.target.closest('[data-v]');
  if (b && b.dataset.v === libView && albStack.length && !$('srchQ').value.trim()) { e.stopPropagation(); albStack = []; srchRun(); }
  else albStack = [];
}, true);

function albRun(host) {
  const idx = albIndex(true), top = albStack[albStack.length - 1];
  albArt.clear(); albFill();
  if (top?.k === 'album') { const A = idx.albums.find(x => x.key === top.key); if (A) return albPage(host, A); }
  if (top?.k === 'artist') { const R = idx.artists.find(x => x.key === top.key); if (R) return artPage(host, R); }
  albStack = [];
  const note = $('srchNote');
  note.innerHTML = '<span></span> <span id="albLeft"></span>';
  if (albLeft) $('albLeft').textContent = `Reading tags… ${albLeft} left.`;
  if (libView === 'artists') {
    const rs = idx.artists.filter(R => R.albums.length || R.songs.length).sort((x, y) => byName(x.name, y.name));
    note.firstChild.textContent = rs.length ? plural(rs.length, 'artist') + '.' : 'No songs yet.';
    const frag = document.createDocumentFragment();
    for (const R of rs) {
      const li = document.createElement('li'), b = document.createElement('button'), box = document.createElement('span');
      const n = new Set([...R.albums.flatMap(A => A.tracks), ...R.songs]).size;
      li.className = 'artrow'; b.className = 'qt'; box.className = 'art';
      b.innerHTML = '<b></b><small></small>';
      b.firstChild.textContent = R.name;
      b.lastChild.textContent = [R.albums.length && plural(R.albums.length, 'album'), plural(n, 'song')].filter(Boolean).join(' · ');
      b.onclick = () => albGo('artist', R.key);
      box.onclick = b.onclick;
      albCover(box, R.albums[0] || { name: R.name, artist: R.name, tracks: R.songs });
      li.append(box, b); frag.appendChild(li);
    }
    return host.appendChild(frag);
  }
  note.firstChild.textContent = idx.albums.length ? plural(idx.albums.length, 'album') + '.' : 'No songs yet.';
  const bar = document.createElement('li'), sel = document.createElement('select');
  bar.className = 'albbar'; sel.className = 'chip'; sel.setAttribute('aria-label', 'Sort albums by');
  for (const [v, label] of Object.entries(ALB_SORT)) opt(sel, v, label, v === albSort);
  sel.onchange = () => { albSort = sel.value; store.set('albSort', albSort); srchRun(); };
  bar.appendChild(sel); host.appendChild(bar);
  albGrid(host, albSorted(idx.albums, albSort));
}
function albSorted(as, by) {
  const name = (x, y) => byName(x.name, y.name), who = (x, y) => byName(x.artist, y.artist);
  return as.slice().sort(by === 'artist' ? (x, y) => who(x, y) || (x.year || 9999) - (y.year || 9999) || name(x, y)
    : by === 'year' ? (x, y) => (y.year || 0) - (x.year || 0) || name(x, y)
    : by === 'added' ? (x, y) => y.added - x.added || name(x, y) : name);
}
function albGrid(host, albums) {
  const li = document.createElement('li'), g = document.createElement('div');
  li.className = 'albwrap'; g.className = 'albgrid';
  for (const A of albums) {
    const b = document.createElement('button');
    b.className = 'albcard'; b.innerHTML = '<span class="art"></span><b></b><small></small>';
    const [box, n, s] = b.children;
    n.textContent = A.name; s.textContent = [A.artist, A.year].filter(Boolean).join(' · ');
    b.title = A.name + ' — ' + A.artist;
    albCover(box, A);
    b.onclick = () => albGo('album', A.key);
    g.appendChild(b);
  }
  li.appendChild(g); host.appendChild(li);
}
// An album's cover: the first of its first songs' covers (read once it scrolls into view), else a tint.
function albCover(box, A, now) {
  box.style.setProperty('--h', hue(A.artist + A.name));
  const has = A.tracks.find(t => artUrl.get(t));
  paintArt(box, has ? [artUrl.get(has)] : []);
  if (has) return;
  const job = async () => { for (const t of A.tracks.slice(0, 4)) { const url = await artFor(t); if (url) return paintArt(box, [url]); } };
  now ? job() : albArt.add(box, job);
}

// A page's top: back, cover, title, a line under it, and what to do with all its songs.
function albHead(host, { title, by, onBy, sub, songs, art }) {
  const li = document.createElement('li'), prev = albStack[albStack.length - 2];
  li.className = 'albhead';
  li.innerHTML = '<button class="chip albback"></button><div class="albtop"><span class="art"></span><div class="albmeta"><h3></h3>'
    + '<button class="albby"></button><small></small><div class="albacts"><button class="chip act" data-a="play">Play</button>'
    + '<button class="chip" data-a="shuf">Shuffle</button><button class="chip" data-a="queue">+ Queue</button>'
    + '<select class="chip" aria-label="Add to a playlist"><option value="">+ Playlist</option></select></div></div></div>';
  const q = s => li.querySelector(s), sel = q('select');
  q('.albback').textContent = '‹ ' + (prev ? 'Back' : libView === 'albums' ? 'Albums' : 'Artists');
  q('.albback').onclick = albBack;
  q('h3').textContent = title;
  q('.albby').textContent = by || ''; q('.albby').hidden = !by; q('.albby').onclick = onBy;
  q('small').textContent = sub;
  albCover(q('.art'), art, true);
  for (const p of lists) if (!p.rules) opt(sel, p.id, p.name);
  opt(sel, 'new', 'New playlist…');
  sel.onchange = () => { albToList(songs, sel.value, title); sel.value = ''; };
  li.querySelector('.albacts').onclick = e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'play') albPlay(songs);
    else if (a === 'shuf') albPlay(songs, 0, true);
    else if (a === 'queue') albQueue(songs);
  };
  host.appendChild(li);
}
const albLen = s => s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.round(s % 3600 / 60) + ' min' : Math.max(1, Math.round(s / 60)) + ' min';
function albPage(host, A) {
  $('srchNote').textContent = '';
  albHead(host, { title: A.name, by: A.artist, onBy: () => albGo('artist', fold(A.artist)), art: A, songs: A.tracks,
    sub: [A.year, plural(A.tracks.length, 'song'), A.dur && albLen(A.dur), !A.tagged && 'from its folder'].filter(Boolean).join(' · ') });
  const frag = document.createDocumentFragment(), cur = current();
  let disc = 0;
  A.tracks.forEach((t, i) => {
    const d = t.info?.disc || 1;
    if (A.discs > 1 && d !== disc) { disc = d; const h = document.createElement('li'); h.className = 'day'; h.textContent = 'Disc ' + d; frag.appendChild(h); }
    frag.appendChild(albRow(t, A.tracks, i, t.info?.trk || '', songBy(t) !== A.artist && songBy(t)));
    if (t === cur) frag.lastChild.classList.add('qnow');
  });
  host.appendChild(frag);
}
// A song on an album or artist page: tap to play the list from it, ⋯ for its menu (Next, Queue, Details…).
function albRow(t, songs, i, n, by) {
  const li = document.createElement('li');
  li.className = 'albtr';
  li.innerHTML = '<span class="albn"></span><button class="qt"><b></b><small></small></button><button class="chip icon albmore" aria-label="More">⋯</button>';
  const [num, b, more] = li.children;
  num.textContent = n;
  b.firstChild.textContent = songName(t);
  b.lastChild.textContent = [by, t.dur && fmt(t.dur)].filter(Boolean).join(' · ');
  b.title = djOn ? 'Add to Up next' : 'Play from here';
  b.onclick = () => albPlay(songs, i);
  more.onclick = () => openVibe(t);
  li.oncontextmenu = e => { e.preventDefault(); openVibe(t); };
  return li;
}
function artPage(host, R) {
  const albums = R.albums.slice().sort((x, y) => (x.year || 9999) - (y.year || 9999) || byName(x.name, y.name));
  const mine = new Set(albums.flatMap(A => A.tracks)), other = R.songs.filter(t => !mine.has(t));
  const songs = [...albums.flatMap(A => A.tracks), ...other];
  $('srchNote').textContent = '';
  albHead(host, { title: R.name, art: albums[0] || { name: R.name, artist: R.name, tracks: other }, songs,
    sub: [albums.length && plural(albums.length, 'album'), plural(songs.length, 'song')].filter(Boolean).join(' · ') });
  if (albums.length) {
    const h = document.createElement('li'); h.className = 'day'; h.textContent = 'Albums'; host.appendChild(h);
    albGrid(host, albums);
  }
  if (other.length) {
    const h = document.createElement('li'); h.className = 'day'; h.textContent = albums.length ? 'Also on' : 'Songs'; host.appendChild(h);
    const of = albIndex().of;
    other.forEach((t, i) => host.appendChild(albRow(t, other, i, '', of.get(t)?.tagged && of.get(t).name)));
  }
}

// Plays songs (from the i-th, or shuffled): the first from its playlist, the rest first in Up next.
async function albPlay(songs, i = 0, shuf = false) {
  await Promise.all(songs.map(needBlob));
  const ts = (shuf ? shuffled(songs.slice()) : songs.slice(i)).filter(t => t.blob);
  if (!ts.length) return toast('Those files are missing from this device. Remove them and add them again.');
  if (djOn) return albQueue(ts);
  const [first, ...rest] = ts;
  upq = [...rest, ...upq.filter(t => !ts.includes(t))]; qSave();
  tapTrack(plOf(first), first);
}
async function albQueue(songs) {
  let n = 0;
  for (const t of songs) if (!upq.includes(t) && await needBlob(t)) { upq.push(t); n++; }
  qSave(); mixLook();
  toast(n ? `Added ${plural(n, 'song')} to Up next.` : 'Those songs are in Up next already.');
}
// Adds songs to the playlist with id v, or a new one ('new') called `name`.
function albToList(songs, v, name) {
  if (!v) return;
  const into = v === 'new' ? null : lists.find(p => String(p.id) === v);
  if (v !== 'new' && !into) return;
  const { pl, items } = gather(songs, name, into);
  if (!items.length) return toast(`“${pl.name}” has all of these already.`);
  if (pl === playing) order.push(...items.filter(t => !order.includes(t)));
  persist(pl, items, into ? `Added ${plural(items.length, 'song')} to “${pl.name}”.` : `Made the playlist “${pl.name}”.`);
  render();
}

// ---------- gapless albums ----------
// Songs of one album played in its order (albNext: the next song in its disc / track order, whatever plays them:
// the album's Play, a playlist in that order, Up next) follow each other with no gap and no crossfade. GAP_PRIME
// seconds before the end the next song is put on the idle deck (and its twin while Web Audio carries the music),
// loaded and placed at its start: its trim start (t.cue), not auto-mix's lead. As the song nears its end (its trim
// end, else the file's end) a fine timer starts the next one GAP_LEAD early, which is about what play() takes to be
// heard, then hands it the player: load() takes the waiting deck (gapTake) instead of loading the song again. The
// old deck plays out its last moment and is cleared (gapTail). If the timer is late (the song ended first), the
// usual move on still takes the waiting deck, so the gap is short. Not in DJ mode, and not on an iPhone with the
// screen off, where its timers sleep and a second player can't be relied on to start: songs change as before there.
// Settings › Playback › Gapless albums (store 'gapless', on by default).
const GAP_PRIME = 10, GAP_FINE = 1.5;
// s. Measured in Chrome: 4 ms gave no gap or overlap over 1 ms in 15 joins of 15; 0 left 2–9 ms now and then.
const GAP_LEAD = { plain: 0.004, live: 0.004 };
const gap = { on: store.get('gapless', true), d: null, t: null, url: '', from: 0, fine: 0, offs: [], shot: 0, took: false, going: false, tail: null, pair: null };
const gapAsked = new WeakSet();  // songs whose tags were asked for, so a failed read isn't asked again at once

// The next song if it follows the one playing gaplessly, else null.
function gapPair() {
  const t = current(), u = upNext();
  if (!gap.on || djOn || !t || !u || (isIOS && document.hidden)) return null;
  const p = gap.pair;
  if (p?.t === t && p.u === u && p.i === t.info && p.j === u.info) return p.yes ? u : null;
  for (const x of [t, u]) if (!infoOK(x) && !gapAsked.has(x)) { gapAsked.add(x); detailsOf(x); }  // decided again once read
  gap.pair = { t, u, i: t.info, j: u.info, yes: albNext(t, u) };
  return gap.pair.yes ? u : null;
}
// Where the song playing ends: its trim end, else the file's.
function gapEnd(t) { const dur = a.duration > 0 && isFinite(a.duration) ? a.duration : Infinity; return Math.min(t.cue?.end ?? Infinity, dur); }
const gapRem = t => (gapEnd(t) - cueNow()) / (a.playbackRate || 1);

// As the song plays (timeupdate): gets the next one ready, and the fine timer going near the end.
function gapWatch() {
  const u = gapPair(), t = current();
  if (!u || fade || cueHold()) return gapDrop();
  const rem = gapRem(t);
  if (!(rem < GAP_PRIME)) return;
  if (gap.t !== u) gapPrime(u);
  if (gap.t === u && rem < GAP_FINE && !a.paused && !seeking) gapFine(true);
}
for (const d of decks) d.el.addEventListener('timeupdate', () => { if (d.el === a) gapWatch(); });
function gapFine(on) {
  if (on && !gap.fine) { gap.offs = []; gap.fine = setInterval(gapTick, 4); }
  if (!on && gap.fine) { clearInterval(gap.fine); gap.fine = 0; }
  if (!on) { clearTimeout(gap.shot); gap.shot = 0; }
}
// currentTime moves in uneven steps (±5 ms against the clock), so the end is foreseen on the clock: each reading
// gives "the song started at" (now − currentTime); the earliest of the last ~250 ms is the freshest reading.
function gapTick() {
  const t = current();
  if (!gap.t || !t || a.paused || fade || djOn || seeking) return gapFine(false);
  const now = performance.now(), r = a.playbackRate || 1, offs = gap.offs;
  offs.push(now - cueNow() * 1000 / r);
  if (offs.length > 60) offs.shift();
  const left = Math.min(...offs) + gapEnd(t) * 1000 / r - now;  // ms to the end
  if (left > (GAP_FINE + 0.5) * 1000) return gapFine(false);  // sought back
  const wait = left - (eqLive ? GAP_LEAD.live : GAP_LEAD.plain) * 1000;
  if (offs.length < 8 && wait > 0) return;  // too few readings yet (unless it's late already)
  if (wait <= 1) gapGo(left / 1000);
  else if (wait < 12 && !gap.shot) gap.shot = setTimeout(() => { if (gap.fine) gapGo((left - wait) / 1000); }, wait);
}

// Puts u on the idle deck, ready at its start, paused.
function gapPrime(u) {
  gapDrop();
  const d = otherDeck(deck());
  if (fade || d.el.getAttribute('src')) return;  // still busy (the tail of a fade or of the last join)
  const url = URL.createObjectURL(u.blob), from = u.cue?.start || 0;
  Object.assign(gap, { d, t: u, url, from });
  d.el.preload = 'auto'; d.el.muted = false; d.level(1, 0);
  const put = el => {
    el.src = url;
    if (el.readyState) el.currentTime = from;
    else el.addEventListener('loadedmetadata', () => { if (gap.url === url && el.src === url) el.currentTime = from; }, { once: true });
  };
  put(d.el);
  if (eqLive && d.tw) put(d.tw);
  djRate(d);
}
// Forgets the song waiting, and clears its deck unless it's playing.
function gapDrop() {
  gapFine(false);
  const { d, url } = gap;
  if (!d) return;
  gap.d = gap.t = null; gap.url = '';
  if (d.tw?.src === url) { d.tw.pause(); d.tw.removeAttribute('src'); }
  if (d.el.src === url && d.el !== a) { d.el.pause(); d.el.removeAttribute('src'); d.el.load(); }
  if (a.src !== url) URL.revokeObjectURL(url);
}
// The join: the next song starts now, then becomes the song playing.
function gapGo(rem) {
  gapFine(false);
  const { d, t: u } = gap, t = current();
  if (!d || d.el.src !== gap.url) return gapDrop();
  if (eqLive && d.tw) {
    if (d.tw.src !== d.el.src) { d.tw.src = d.el.src; d.tw.currentTime = gap.from; }
    d.el.muted = true; d.tw.play().catch(() => {});
  }
  d.el.play().catch(() => {});
  gap.going = true;
  gap.tail = { rem, hard: t.cue?.end != null && t.cue.end < a.duration - 0.05 };
  try { qTake(u); load(u, gap.from); start(); } finally { gap.going = false; gap.tail = null; }
}
// From load(t): if t is the song waiting, its deck becomes the one you hear. True if so (load then leaves it be).
function gapTake(t) {
  gap.took = false;
  if (!gap.d || gap.t !== t || djOn || gap.d.el.src !== gap.url) { gapDrop(); return false; }
  const d = gap.d, out = deck();
  gap.d = gap.t = null; gap.url = ''; gapFine(false);
  if (d !== out) {  // (in a crossfade, mixTo has already switched to it)
    if (gap.going) gapTail(out, gap.tail);
    else { out.el.pause(); out.tw?.pause(); if (out.el.src) URL.revokeObjectURL(out.el.src); out.el.removeAttribute('src'); out.el.load(); out.el.muted = false; }
    a = d.el;
  }
  return gap.took = true;
}
// After load() took the waiting deck: it's at the song's start; another place asked for (a remembered one, auto-mix's
// lead on Next) is sought to, or left to metaReady if the song isn't loaded yet.
function gapPlace(at) {
  if (!gap.took) return;
  gap.took = false;
  if (!a.readyState) return;
  pendingSeek = 0;
  if (Math.abs(a.currentTime - at) > 0.05) { a.currentTime = at; if (eqLive && deck().tw) deck().tw.currentTime = at; }
}
// The song before a join plays out its last moment (only to its trim end, if it has one), then its deck is cleared.
// A trim end is cut on the dot by the deck's gain while Web Audio carries the music (a timer is a few ms off).
function gapTail(out, { rem, hard }) {
  const src = out.el.src;
  if (hard && eqLive && out.gain) out.gain.gain.setValueAtTime(0, out.gain.context.currentTime + Math.max(0, rem));
  const done = () => {
    clearTimeout(timer);
    if (out.el === a || out.el.src !== src) return;  // in use again (a crossfade, DJ mode)
    out.el.pause(); out.tw?.pause();
    URL.revokeObjectURL(src);
    out.el.removeAttribute('src'); out.el.load(); out.el.muted = false;
    if (hard) { out.gain?.gain.cancelScheduledValues(0); out.level(1, 0); }
  };
  const timer = setTimeout(done, Math.max(0, rem) * 1000 + (hard ? 0 : 400));
  out.el.addEventListener('ended', done, { once: true });
  out.tw?.addEventListener('ended', done, { once: true });
}

const paintGap = () => $('gapOn').setAttribute('aria-checked', gap.on);
$('gapOn').onclick = () => { gap.on = !gap.on; store.set('gapless', gap.on); gap.pair = null; if (!gap.on) gapDrop(); paintGap(); };
paintGap();

// ---------- start up ----------
(async () => {
  paintShuffle(); paintMix(); buildEq(); paintEq(); renderSounds(); buildThemes(); applySplit();
  await loadLibrary();
  const r = store.get('resume'), pl = r && lists.find(p => p.id === r.pl), t = pl?.tracks.find(x => x.id === r.t);
  view = pl || lists[0] || null;
  if (view) await blobs(view);
  render();
  await qRestore();
  radioRestore();
  const qt =r?.q && library().find(x => x.id === r.q);
  if (t?.blob) { queue(pl, t); if (qt && await needBlob(qt)) qCur = qt; load(qCur || t, r.at || 0); }
  smartAll();

  const [sounds, shipped] = await Promise.all([
    dbOK ? db.all('sounds').catch(() => []) : [],
    fetch('sounds/sounds.json').then(r => r.ok ? r.json() : []).catch(() => []),
  ]);
  mine = sounds.map(s => ({ ...s, key: 'u:' + s.id, kind: 'mine', icon: ICONS.file }));
  bundled = (Array.isArray(shipped) ? shipped : []).filter(s => s && s.file)
    .map(s => ({ key: 'f:' + s.file, kind: 'file', url: 'sounds/' + encodeURIComponent(s.file), name: s.name || clean(s.file), icon: ICONS[s.icon] || ICONS.file }));
  ambSel = allSounds().find(s => s.key === store.get('amb')) || null;
  renderSounds();
  // Get the last-used sound ready so switching it on is instant.
  if (ambSel?.kind === 'synth') renderPCM(ambSel.id).catch(() => {});
  setTimeout(sortSongs, 2000);
})();
