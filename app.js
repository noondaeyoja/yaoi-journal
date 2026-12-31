/* ==========================================================================
   Yaoi Journal — standalone PWA
   All data lives in IndexedDB on this device. No account, no server database.
   The only network calls this app makes are (a) hotlinking cover images
   directly from anime-planet's own CDN, and (b) an optional proxy call to
   your own Apps Script endpoint to pull a summary/metadata preview when you
   cross-reference a title. Nothing you type is ever sent anywhere.
   ========================================================================== */

const DB_NAME = 'yaoiJournalDB';
const DB_VERSION = 3;
const STORE_ENTRIES = 'entries';
const STORE_META = 'meta';
const STORE_REACTIONS = 'reactions';
const STORE_H_IMAGES = 'hImages';

const SHELVES_READING = ['Currently Reading', 'On Hold', 'Completed', 'Plan to Read', 'Discontinued'];
// #481: the new Database > History list counts a read as "finished" (and
// stamps/keeps entry.completedAt for it) once its Reading Status shelf is
// either of these two -- Completed, or Discontinued (stopped partway
// through), per her explicit choice. Every completedAt-related spot below
// checks this list instead of the single 'Completed' string so both land in
// History; the Completed-shelf-only "most recently finished" homepage
// sort stays untouched -- it still means literally the Completed shelf.
const FINISHED_SHELVES = ['Completed', 'Discontinued'];
function shelfLabel(value) {
  // Display-only rename: 'On Hold' shows as 'Let it Cook' everywhere, but the
  // stored value stays 'On Hold' so existing entries/filters/sync don't need
  // a data migration.
  return value === 'On Hold' ? 'Let it Cook' : value;
}
function shelfLabelForEntry(value, isReadingFmt) {
  // Per-entry variant used where we know a single entry's format (detail
  // page): watching-format entries see 'Currently Watching'/'Plan to Watch'
  // instead of the Reading-flavored text, for the exact same underlying
  // shelf value -- no new data values, just a relabel by format.
  const withHoldRename = shelfLabel(value);
  if (isReadingFmt) return withHoldRename;
  if (value === 'Currently Reading') return 'Currently Watching';
  if (value === 'Plan to Read') return 'Plan to Watch';
  return withHoldRename;
}
const FLAG_COLORS = ['green', 'red', 'black'];
const FLAG_HEX = { green: '#4ade80', red: '#f87171', black: '#6b6b7a' };
// #394: two more single-select picker rows under each lead's Notes column,
// same look as the color flags (renderFlagPicker/.lead-flag-btn) but their
// own independent state -- a lead can have a flag color AND a position AND
// a body type all at once, each picker tracked separately.
// #400: Verse/Pretty(body-type)/Beta dropped per her rearrange request --
// Position and Dynamic are now straight 2-option pickers, and Body Type
// reordered to Buff/Twink. Any already-saved 'verse'/'pretty'/'beta' picks
// on old entries just stop rendering as an active button; nothing scrubs
// that data, same as every other UI-only filter/option removal here.
const LEAD_POSITIONS = ['top', 'bottom'];
const LEAD_BODY_TYPES = ['buff', 'twink'];
// #398: three more multi-select rows, same pattern as position/bodyType --
// each lead can have any combination of dynamic/temperament/archetype/energy
// picks, tracked independently of each other and of flag/position/bodyType.
const LEAD_DYNAMICS = ['alpha', 'omega'];
const LEAD_TEMPERAMENTS = ['crybaby', 'psycho', 'kooky'];
// #400: reordered to Masculine/Idiot/Pretty per her rearrange request.
const LEAD_ARCHETYPES = ['masculine', 'idiot', 'pretty'];
// #400: new row, multi-word labels -- options are {value, label} objects
// instead of plain strings (renderMultiPicker handles both forms).
const LEAD_ENERGY = [
  { value: 'blackcat', label: 'Black Cat Energy' },
  { value: 'goldenretriever', label: 'Golden Retriever Energy' },
];
// #425: Personality used to be strictly these three fixed, hardcoded
// 3-9-word presets (Temperament/Archetype/Energy above) -- she asked to be
// able to type brand-new words on the fly, the same way regular tags work.
// Rather than make the hardcoded lists themselves mutable, new/typed words
// (and, per #426 below, the old Couple-section tags being folded in) land
// in this separate, persisted-and-synced set instead, which the Personality
// pool pulls in alongside the three presets. See addCustomPersonalityWord()
// and its meta-sync counterpart in applyMetaSnapshot() for how it's kept in
// sync across devices, same mechanism as USER_HIDDEN_TAG_KEYS etc.
let CUSTOM_PERSONALITY_WORDS = new Set();
// #427: tombstone for words removed (or renamed away) from the pool above,
// same forever-growing-union idea as DELETED_TAG_KEYS. Plain union-merging
// CUSTOM_PERSONALITY_WORDS across devices (as #425 originally did) means a
// delete/rename made on one device can never actually stick everywhere --
// a device that hasn't made the same edit keeps re-contributing the old
// word every time its own (stale) snapshot gets pushed or merged in. Every
// delete or rename-away adds the old word's key here; applyMetaSnapshot
// unions this set in exactly like CUSTOM_PERSONALITY_WORDS itself, then
// filters the word pool against it, so once any device has tombstoned a
// word it can't silently resurrect via another device's lagging state.
// addCustomPersonalityWord() clears a word's tombstone on the way back in,
// so deliberately re-adding a previously-deleted word still works.
let DELETED_PERSONALITY_WORD_KEYS = new Set();
// #444: per-key timestamp for the tombstone set above. The comment right
// above explains why tombstones union-merge instead of plain-overwriting --
// but a PURE forever-growing union also means an undelete can never
// actually stick: the moment any device's lagging snapshot (even this same
// device's own queued write, mid-flight) gets merged in again, the old
// tombstone silently comes right back and wipes the restored word back out
// -- "Gangs / Mafia / Paid Killers" (and friends) kept disappearing from the
// Personality pool/dropdown after being restored, exactly because of this.
// Same fix shape as #437 (H_TAG_MAP_TS): record when a key's tombstone
// state last changed (added OR cleared), and let a merge only apply an
// incoming tombstone when it's actually newer than whatever this device
// last did to that same key -- so a deliberate addCustomPersonalityWord()
// undelete, which bumps this to "now", wins over a stale incoming delete.
let DELETED_PERSONALITY_WORD_TS = {};
// #345: shared name-builder for the auto-tag each flag button keeps in
// sync with the tag box (one-way: flag -> tag only). "who" is 'semi'
// (Main Lead) or 'uke' (Main Character), matching the notes-lead-head
// labels shown above each flag picker.
function flagTagName(color, who) {
  const cap = color.charAt(0).toUpperCase() + color.slice(1);
  const role = who === 'semi' ? 'Main Lead' : 'Main Character';
  return cap + ' Flag ' + role;
}

// "Format" here is the media type (Manhwa/Manhua/Manga/Novel/Doujinshi/TV
// Show/Movie) — a separate concept from the existing e.format field, which
// is the broader Reading vs. Watching split used for shelves/match-search
// routing. Stored on e.mediaFormat; shown as a dropdown in the Details
// container and as a filter row on the homepage.
const MEDIA_FORMATS = [
  { value: 'manhwa', label: 'Manhwa' },
  { value: 'manhua', label: 'Manhua' },
  { value: 'manga', label: 'Manga' },
  { value: 'webtoon', label: 'Webtoon' },
  { value: 'novel', label: 'Novel' },
  { value: 'doujinshi', label: 'Doujinshi' },
  { value: 'tv-show', label: 'TV Show' },
  { value: 'movie', label: 'Movie' },
];
function mediaFormatLabel(v) {
  const found = MEDIA_FORMATS.find((f) => f.value === v);
  return found ? found.label : '';
}
// #330: book-type mediaFormat values, used to tell book-flavored entries
// (Reading/chapters/manga-scan vocabulary) apart from TV-flavored ones
// (Watching/episodes) now that mediaFormat -- not the legacy e.format field
// -- is the real source of truth for that split. See isBookFormat call
// sites for the bug this replaced: changing the Format dropdown never
// touched e.format, so anything still keyed off e.format silently kept
// showing the pre-change book/TV terminology forever.
const BOOK_MEDIA_FORMATS = ['manhwa', 'manhua', 'manga', 'webtoon', 'novel', 'doujinshi'];
function isBookFormat(e) {
  return e.mediaFormat ? BOOK_MEDIA_FORMATS.includes(e.mediaFormat) : e.format === 'reading';
}

/* ---------------------------------------------------------------------- */
/* SFW / NSFW account theme                                               */
/* A one-time, per-account choice made at sign-up (or, for accounts that   */
/* predate this feature, via a one-time button in Database). Deliberately  */
/* NOT changeable afterward once saved. Internally the existing "hentai"   */
/* tag/state names (HENTAI_TAG_KEY, isHentai(), showHentaiOnly, etc.) are  */
/* left completely alone on purpose — renaming the actual stored tag       */
/* string risks silently orphaning every already-tagged entry/H image if   */
/* a migration step ever partially fails across devices. SFW mode just     */
/* hides/relabels all of that in the UI; NSFW mode looks exactly like the  */
/* app always has. See THEME_MODE below for the synced value itself.       */
/* ---------------------------------------------------------------------- */
const ADMIN_EMAIL = 'noondaeyoja@gmail.com';
let THEME_MODE = null;           // 'sfw' | 'nsfw' | null (not chosen yet)
let BG_MODE = 'cyan'; // 'cyan' | 'pink' — homepage/app page-background choice, same sync pattern as THEME_MODE
let THEME_PICKER_BLOCKING = false; // true only while the auto-forced new-user picker is open
let THEME_PICKER_AUTO_SHOWN = false; // guards against re-popping the auto picker more than once per session
function isSFW() { return THEME_MODE === 'sfw'; }
function isAdmin() { return !!(CURRENT_USER && CURRENT_USER.email === ADMIN_EMAIL); }
// The one shared "mascot" glyph used for decorative placeholders (cover
// fallbacks, the global header, the Smut/Cute rating icon) — swaps for SFW
// accounts so nothing eggplant-shaped shows up for someone who picked the
// clean version.
function themeIcon() { return isSFW() ? '💕' : '🍆'; }

/* ---------------------------------------------------------------------- */
/* Firebase (cross-device sync)                                          */
/* Firestore is the cross-device source of truth; IndexedDB stays as a   */
/* fast local cache so the app still works offline. Data lives under     */
/* users/{uid}/entries/{entryId}, locked down to that uid by security    */
/* rules — nobody else can read or write it.                              */
/* ---------------------------------------------------------------------- */
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCyBqSubWsKqBIUzPeSD_1DJcanZTe3byY",
  authDomain: "yaoi-journal.firebaseapp.com",
  projectId: "yaoi-journal",
  storageBucket: "yaoi-journal.firebasestorage.app",
  messagingSenderId: "831194325870",
  appId: "1:831194325870:web:473e60f21f69e8ccae177f",
  measurementId: "G-9BDDPEG94P"
};
firebase.initializeApp(FIREBASE_CONFIG);
const fbAuth = firebase.auth();
const fbStore = firebase.firestore();
try { fbStore.enablePersistence({ synchronizeTabs: true }).catch(() => {}); } catch (e) {}

let CURRENT_USER = null;         // signed-in Firebase user, or null = show the sign-in screen
let FIRESTORE_UNSUB = null;      // unsubscribe fn for the live cross-device entries listener
let REACTIONS_FIRESTORE_UNSUB = null; // same, for the Reactions library — see startReactionsFirestoreListener()
let H_FIRESTORE_UNSUB = null;    // same, for the standalone H library — see startHImagesFirestoreListener()
let AUTH_ERROR = '';
let AUTH_BUSY = false;
let SYNC_BUSY = false;           // true while the initial pull/push migration is running

// Google Drive access token (for image upload/download), separate from the
// Firebase Auth session above. Firebase keeps you signed in persistently,
// but this token is only good for ~1hr and is NOT silently refreshed on
// reload — so DRIVE_NEEDS_RECONNECT flips true whenever a Drive call fails
// from an expired/missing token, and the UI offers a one-click reconnect
// (re-running Google sign-in) rather than failing silently.
let DRIVE_ACCESS_TOKEN = null;
let DRIVE_TOKEN_EXPIRES_AT = 0;
let DRIVE_NEEDS_RECONNECT = false;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
// Folder layout: one "Yaoi Journal" root with "Images" and "Reactions"
// subfolders underneath it (previously a single flat "Yaoi Journal Images"
// folder — DRIVE_FOLDER_NAME/DRIVE_FOLDER_ID kept below only so any old
// cached references still resolve; new uploads go through the hierarchy).
const DRIVE_ROOT_FOLDER_NAME = 'Yaoi Journal';
const DRIVE_IMAGES_SUBFOLDER_NAME = 'Images';
const DRIVE_REACTIONS_SUBFOLDER_NAME = 'Reactions';
const DRIVE_H_SUBFOLDER_NAME = 'H'; // standalone H-tab uploads, see ensureDriveHFolder()
const DRIVE_FOLDER_NAME = 'Yaoi Journal Images'; // legacy flat-folder name, used only by the one-time consolidation tool
let DRIVE_FOLDER_ID = null; // cached once found/created, see ensureDriveFolder()

// Raw HD-scan lines already fully handled (auto-tagged, manually confirmed,
// or explicitly skipped) — see the HD-match tool. Prevents "re-matching the
// same titles" every time the same drive listing gets pasted back in.
let HD_RESOLVED_RAW = new Set();
// Duplicate-group signatures the user has explicitly said "not a duplicate,
// keep both" for — see Review Duplicates. Prevents that same pair from
// re-surfacing every visit.
let IGNORED_DUP_GROUPS = new Set();
// IDs of entries deleted on this device (e.g. via duplicate merge). Firestore
// deletes are fire-and-forget — if one fails (offline, closed tab mid-flight,
// dropped request) the doc lingers server-side and the next boot's
// syncWithFirestore() would otherwise see "a remote entry with no local
// counterpart" and silently resurrect it, which is exactly why merged/deleted
// duplicates kept coming back. Anything in here is skipped on re-sync and its
// remote delete is retried instead of being treated as new.
let DELETED_ENTRY_IDS = new Set();
// Same idea, for Reactions. Reactions are each their own Firestore doc
// (deleted via deleteReactionFromFirestore()), so they were exposed to the
// exact same resurrection bug entries had before DELETED_ENTRY_IDS existed:
// a device that still has a deleted reaction cached locally, syncing back
// after the deletion happened elsewhere, would see "a reaction that exists
// locally but not in the remote snapshot" and — with nothing telling it
// otherwise — treat that as a brand-new local-only reaction and push it
// straight back up, undoing the deletion everywhere.
let DELETED_REACTION_IDS = new Set();
// Same idea as IGNORED_DUP_GROUPS above but for the perceptual-hash-based
// "Possible Duplicates" scanners in the Images and Reactions tabs — those
// scanners used to have zero memory (every scan recomputed from nothing),
// which is why the same ~40 groups kept coming back for review forever.
let IGNORED_IMAGE_DUP_GROUPS = new Set();
let IGNORED_MEME_DUP_GROUPS = new Set();
let IGNORED_H_DUP_GROUPS = new Set();
// Which existing (entry-sourced) images the user has "pulled" into the H
// tab — a Set of imageKey(dataUrl), same lightweight technique as
// IMAGE_TAG_MAP below, so a photo already attached to a journal entry can be
// flagged into H without duplicating the underlying image data anywhere.
// Flagged images are excluded from the normal Images tab aggregation (see
// allAppImages()) so they stop "floating around the rest of the app".
let H_IMAGE_KEYS = new Set();
// User-created custom mood groups for the Reactions library (e.g. "creepy",
// "cute") on top of the 4 built-in moods — synced across devices the same
// way as the sets above (Firestore meta doc + local IDB mirror).
// Images and Reactions used to keep two completely separate group lists
// (IMAGE_GROUPS here, CUSTOM_MOODS in Reactions) — creating "Foodie" in one
// gallery never made it available in the other, so anything worth grouping
// had to be organized twice. Per her request, they now share one
// vocabulary: IMAGE_GROUPS (declared further down, near the Images tab
// code) is set to this SAME Set object rather than a new one, so adding a
// group from either gallery is instantly visible in both — see
// addImageGroup/addCustomMood and their rename/delete counterparts, which
// now persist to both legacy meta keys and clean up tags in both
// IMAGE_TAG_MAP and every reaction's moodTags. NSFW's H_GROUPS stays its
// own separate, private list, unaffected by this merge.
let CUSTOM_MOODS = new Set();

let db = null;
let ALL_ENTRIES = [];              // in-memory cache, synced with IndexedDB
let ALL_REACTIONS = [];            // meme/reaction image library, in-memory cache
let ALL_H_IMAGES = [];             // standalone H-tab uploads (not pulled from an entry), in-memory cache
let DETAIL_EDIT_MODE = false;      // whether the detail page's top fields are in edit mode
let TAG_EDIT_MODE = false;
// #410: single source of truth for which dropdown is open ANYWHERE in the
// app (her explicit rule: only one dropdown open at a time, period) --
// replaces the pile of separate per-section flags this app used to juggle
// (TAG_ADD_SECTION/TAG_ADD_MODE, COLL_ADD_KIND, NOTES_PICK_OPEN,
// STATS_FLAGS_OPEN, and the homepage's own TAG_FILTER_OPEN/new home-flags
// state). Every dropdown toggle checks `OPEN_DROPDOWN_ID === itsOwnKey` and
// setting this to a new key automatically closes whatever else was open --
// no section needs to know about any other section. Keys in use: 'home-
// tags', 'home-flags', 'stats-shelf', 'stats-status', 'stats-format',
// 'stats-style', 'stats-flags', 'coll:playlist', 'coll:award',
// 'lead:<who>:<field>', 'tag:<section>'.
let OPEN_DROPDOWN_ID = null;
let TAG_ADD_AUTOFOCUS = false;  // one-shot: only steal focus into the tag input when the panel was just opened or a tag was just typed -- NOT on every background re-render (that was fighting clicks on tag-pool chips via scroll/refocus)         // whether the Tags panel is showing its editable (toggle/add/save) UI
// #479/#480: the "+ Add Tag" pool is visible and browsable as soon as the
// search bar opens (see renderTagAddPanelForSection), same as always --
// typing into the search bar still narrows its chips down to matches (see
// applyTagPoolFilter). Picking a suggestion by click calls the normal
// render(), which would otherwise wipe the typed query back to empty on
// every single pick -- exactly the "clicking several in a row" case her
// #478 bug report was about. Carrying the in-progress query across renders
// here (restored + re-filtered the moment the fresh input exists, see its
// wiring below) means a chain of clicks keeps the same narrowed list up
// instead of making her retype the search after every tag she adds.
let TAG_ADD_QUERY = '';
// #472: same one-shot autofocus idea as TAG_ADD_AUTOFOCUS, for the homepage
// Tags filter dropdown's search box (home-tag-filter-search) -- she asked
// for every tag search bar to behave like the entry-detail one already does.
let HOME_TAG_FILTER_AUTOFOCUS = false;
let TAG_ENTRIES_FILTER = null;     // which tag name the "view entries with this tag" screen is showing
// #410: TAG_FILTER_OPEN folded into OPEN_DROPDOWN_ID (key 'home-tags') --
let FILTERS_COLLAPSED = false;     // whether the homepage search/tabs/format/Status/Tags/Ratings&Flags block is tucked away
let SEARCH_INPUT_SHOULD_FOCUS = false; // one-shot flag: refocus the global search box after it causes a view jump
let MEME_SEARCH_INPUT_SHOULD_FOCUS = false; // stays false on a fresh nav into Reactions so the mobile keyboard doesn't pop uninvited
// #338/#340: background Firestore echoes (e.g. Drive image hydration
// finishing while an entry is open) used to call render() unconditionally,
// which rebuilds the whole page from scratch. If the user was mid-keystroke
// in the Notes box (or any other text field) when that happened, the
// rebuilt field came back showing whatever was last SAVED (Notes only saves
// on blur) -- wiping out anything typed since, and stealing focus/scroll
// along with it. RENDER_DEFERRED lets those background renders skip
// themselves while the user is actively editing, then catch up right after
// the field blurs (once its own save has had a chance to run) instead of
// ever touching a focused field's DOM mid-edit.
let RENDER_DEFERRED = false;
function isEditingTextField() {
  const ae = document.activeElement;
  if (!ae) return false;
  return ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA';
}
// #478: her catch -- "clicking a tag sometimes just doesn't register." Root
// cause: a background render (Firestore echo of her OWN just-saved click,
// most often -- saveEntry() pushes to Firestore, which then fires this same
// device's own onSnapshot listener back a moment later) called render()
// unconditionally whenever nothing was isEditingTextField(), rebuilding the
// ENTIRE page from scratch, tag/Personality pool included. Clicking a pool
// chip doesn't focus a text field, so isEditingTextField() never caught
// this case the way it already does for Notes/tag-typing. If that rebuild
// landed between her mousedown and mouseup on the NEXT chip she was
// clicking, the chip she moused down on no longer existed by the time she
// released -- no click event fires on anything, so nothing happens. Most
// likely to hit exactly when quickly tagging several things in a row, which
// matches what she described. Fixed by making a dropdown/pool being open
// count the same as editing a text field for this purpose -- a background
// echo can't be more than a few hundred ms stale either way, and it's far
// better to let it wait until she's done clicking than to risk eating a
// click.
function shouldDeferBackgroundRender() {
  return isEditingTextField() || OPEN_DROPDOWN_ID !== null;
}
// #347: the background image-hydration loops below (hydrateMissingEntryImages,
// hydrateMissingHImages) call render() directly and repeatedly -- unlike the
// Firestore listeners above, they aren't routed through the deferred-render
// flag at all, so right after login (when dozens of images can be hydrating
// in a burst) they were still rebuilding the whole page every ~400ms even
// while someone was mid-keystroke in the detail page's Notes box or typing
// a new tag, making both fields impossible to use. Same fix, same flag.
function renderOrDefer() {
  if (shouldDeferBackgroundRender()) { RENDER_DEFERRED = true; } else { render(); }
}
document.addEventListener('focusout', () => {
  if (!RENDER_DEFERRED) return;
  RENDER_DEFERRED = false;
  // Let the field's own onblur (e.g. notesArea.onblur saving e.notes) run
  // and finish first, so the deferred render picks up the just-saved value
  // instead of racing it.
  setTimeout(() => render(), 0);
}, true);
let STATE = {
  view: 'home',            // 'home' | 'detail' | 'tags' | 'database' | 'review' | 'duplicates'
  entryId: null,
  format: null,             // 'reading' | 'watching' | null — legacy book/tv split, no longer
                            // driven by any homepage UI (replaced by mediaFormatFilter below);
                            // left in place since e.format itself still matters per-entry.
  mediaFormatFilter: null,  // null or one of MEDIA_FORMATS' values — homepage Format filter row
  // #424: showFavoritesOnly/showOnDriveOnly/showHentaiOnly/showArtworkOnly
  // removed -- NSFW/On HD/Favorite/Artwork filtering now goes entirely
  // through playlistFilter below (they're system playlists, same as
  // Favorites/Artwork always were), so there's one filter field for this
  // instead of five overlapping ones.
  shelf: 'ALL',             // 'ALL' or one of SHELVES_READING
  tagFilters: [],           // array of tag strings; entry matches if it has ANY of these
  smutFilter: null,         // null or 1-5, meaning "at least N eggplants"
  qualityFilter: null,      // null or 1-5, meaning "at least N hearts"
  lolFilter: null,          // null or 1-5, meaning "at least N laughing faces"
  cryFilter: null,          // null or 1-5, meaning "at least N crying faces"
  flagFilter: null,         // null or 'green'|'red'|'black'
  linkFilter: false,        // true = only show entries with a reading link attached
  noLinkFilter: false,      // true = only show entries WITHOUT a reading link attached
  storyStatusFilter: null,  // null or 'WIP'|'Finished' — the story's own completion state
  wtfFilter: null,          // null or 1-5, meaning "at least N WTFs"
  darknessFilter: null,     // null or 1-5, meaning "at least N Darkness"
  search: '',
  // #419: Awards merged into Playlists (redundant kinds) -- awardFilter
  // removed, playlistFilter is now the only collection filter.
  playlistFilter: null,     // null or a collection id — only show entries belonging to this playlist
  // #434: separate Main Character/Main Lead filter boxes, per her request --
  // each is its own Flag/Position/2nd Gender/Physique dropdown so e.g. "MC
  // is a Green Flag" and "ML is a Pretty Bottom" can be searched independently
  // (distinct from the older combined STATE.flagFilter above, which matches
  // either lead and isn't exposed on this filter row).
  mcFlagFilter: null, mcPositionFilter: null, mcDynamicFilter: null, mcBodyTypeFilter: null,
  mlFlagFilter: null, mlPositionFilter: null, mlDynamicFilter: null, mlBodyTypeFilter: null,
};

// Shared by both paths back to a completely clean homepage — the footer
// Journal button and the "Yaoi Journal" logo/name in the global header.
// Clears every filter and the search box, not just the favorites/on-HD/
// hentai toggles, so either one always lands on the same blank-slate view.
function resetHomeFiltersClean() {
  STATE.shelf = 'ALL';
  STATE.tagFilters = [];
  STATE.search = '';
  STATE.smutFilter = null;
  STATE.qualityFilter = null;
  STATE.lolFilter = null;
  STATE.cryFilter = null;
  STATE.wtfFilter = null;
  STATE.darknessFilter = null;
  STATE.flagFilter = null;
  STATE.linkFilter = false;
  STATE.noLinkFilter = false;
  STATE.storyStatusFilter = null;
  STATE.mediaFormatFilter = null;
  STATE.playlistFilter = null;
  STATE.mcFlagFilter = null; STATE.mcPositionFilter = null; STATE.mcDynamicFilter = null; STATE.mcBodyTypeFilter = null;
  STATE.mlFlagFilter = null; STATE.mlPositionFilter = null; STATE.mlDynamicFilter = null; STATE.mlBodyTypeFilter = null;
  FILTERS_COLLAPSED = false;
}

/* ---------------------------------------------------------------------- */
/* IndexedDB layer                                                        */
/* ---------------------------------------------------------------------- */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const _db = e.target.result;
      if (!_db.objectStoreNames.contains(STORE_ENTRIES)) {
        _db.createObjectStore(STORE_ENTRIES, { keyPath: 'id' });
      }
      if (!_db.objectStoreNames.contains(STORE_META)) {
        _db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
      if (!_db.objectStoreNames.contains(STORE_REACTIONS)) {
        _db.createObjectStore(STORE_REACTIONS, { keyPath: 'id' });
      }
      if (!_db.objectStoreNames.contains(STORE_H_IMAGES)) {
        _db.createObjectStore(STORE_H_IMAGES, { keyPath: 'id' });
      }
    };
    // If another tab/window has this same site open on an older version, the
    // upgrade needed here would otherwise hang forever waiting for that other
    // connection to close. onversionchange lets THIS connection release
    // itself the moment a newer version is requested elsewhere (so an old
    // tab doesn't block a new one), and onblocked surfaces a clear message
    // instead of silently hanging if some other tab can't close itself.
    req.onsuccess = (e) => {
      const _db = e.target.result;
      _db.onversionchange = () => { _db.close(); };
      resolve(_db);
    };
    req.onerror = (e) => reject(e.target.error);
    req.onblocked = () => {
      document.getElementById('view-root').innerHTML = `
        <div style="max-width:480px;margin:80px auto;padding:20px;font-family:-apple-system,sans-serif;color:#f4f2ff;text-align:center;">
          <h2 style="color:#ff4fc3;">Almost there</h2>
          <p style="color:#a99fc0;font-size:14px;line-height:1.5;">Yaoi Journal is open in another tab or window somewhere on this device. Close it, then reload this page to finish updating.</p>
        </div>`;
    };
  });
}

function idbGetAll(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Every IndexedDB write goes through this one queue instead of firing its
// own independent transaction the instant it's called. Right after an edit
// it's normal for several writers to all want the SAME record within
// milliseconds of each other — the save itself, the live Firestore
// listener's echo of that same write coming back down, and that echo's own
// Drive-hydration follow-up. Each used to open its own separate
// db.transaction() and race the others; IndexedDB doesn't promise those
// finish in the order they were called, so whichever one happened to still
// be mid-flight when an earlier one's transaction actually landed could get
// silently clobbered — losing an image moments after attaching it, with
// nothing in any of the individual calls looking wrong. Chaining every
// write onto one promise means each one now genuinely waits for the
// previous to fully commit before it even starts, so the write that
// actually happened last in real call order is the one guaranteed to win.
let IDB_WRITE_QUEUE = Promise.resolve();
function queueIdbWrite(fn) {
  const run = IDB_WRITE_QUEUE.then(fn, fn);
  IDB_WRITE_QUEUE = run.then(() => {}, () => {});
  return run;
}
// Snapshots a value with structuredClone before it goes on the write queue
// above. Queuing means the actual put() doesn't run until every write ahead
// of it has committed, which can be a real (if small) delay — and several
// call sites hand idbPut the SAME live object they keep mutating in place
// afterward (e.g. the Firestore listener immediately hands that exact
// object to hydrateDriveImages next). Without cloning here, a deferred
// write would serialize whatever that shared object happens to look like
// at the moment its turn finally comes up, not what it looked like when it
// was actually queued — silently persisting a stale/wrong snapshot even
// though IndexedDB itself clones synchronously on put(). Cloning up front
// pins down the correct data before anything else gets a chance to touch it.
function idbSnapshot(value) {
  try { return structuredClone(value); } catch (err) { return value; }
}
// Resolves on the TRANSACTION committing (tx.oncomplete), not just the
// individual put request succeeding (req.onsuccess). Those aren't the same
// moment — a request can fire onsuccess and then still have its whole
// transaction silently abort/roll back afterward, and a caller awaiting
// only req.onsuccess would believe a write landed when IndexedDB actually
// discarded it.
function idbPut(storeName, value) {
  const snapshot = idbSnapshot(value);
  return queueIdbWrite(() => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).put(snapshot);
    let result;
    req.onsuccess = () => { result = req.result; };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  }));
}

function idbBulkPut(storeName, values) {
  const snapshot = values.map(idbSnapshot);
  return queueIdbWrite(() => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    snapshot.forEach((v) => store.put(v));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }));
}

function idbDelete(storeName, key) {
  return queueIdbWrite(() => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  }));
}

// Used to bulk-load her original manga/anime library from seed_data.json
// into IndexedDB on every fresh browser/device — a one-time bootstrap from
// before Google sign-in existed, back when this was a single-user app.
// Left running unconditionally, it turned into a real problem the moment
// this app started going to other people: a brand-new beta user's very
// first sign-in on a fresh device would find this seeded data already
// sitting in local storage with nothing yet in their own Firestore account,
// and syncWithFirestore()'s "push up anything local-only" logic would treat
// it as theirs to upload — silently copying her entire library, hentai tags
// included, into a stranger's account. Her own data has lived safely in
// Firestore under her own uid for a long time now and doesn't need this
// bootstrap anymore, so this just marks seeding done without ever writing
// the seed entries, for every device from here on.
async function ensureSeeded() {
  const meta = await idbGet(STORE_META, 'seeded');
  if (meta && meta.value) return;
  await idbPut(STORE_META, { key: 'seeded', value: true });
}

// Every entry is supposed to have a semi/uke object (see addEntry()'s
// default shape), but at least one entry has been found on this account
// with both missing entirely — likely stray test data from early on, before
// that default was consistently applied. The Database table, CSV export,
// and Possible-Duplicates diff view all read e.semi.flag/e.uke.flag
// directly (no guard, since every OTHER call site already checks
// `e.semi &&` first), so a single entry like that threw and broke those
// screens for the WHOLE account, not just that one entry. Called wherever
// entries enter memory so nothing downstream has to guard against this again.
function normalizeEntry(e) {
  if (!e.semi) e.semi = { flag: null, notes: '', photo: null };
  if (!e.uke) e.uke = { flag: null, notes: '', photo: null };
  // #360: Favorite <-> tag two-way sync. The "Favorite" tag is the source of
  // truth; e.favorite is always derived from it here, so toggling the Stats
  // button (which just adds/removes the tag, like Hentai/On HD/Artwork) and
  // manually typing/removing the "Favorite" tag in the Tags panel both work
  // and always agree with each other.
  e.favorite = [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === FAVORITE_TAG_KEY);
  // Repair sparse (hole-containing) screencapDriveIds arrays. A hole (as
  // opposed to an explicit null) makes Firestore's WriteBatch.set() reject
  // the WHOLE document with "Unsupported field value: undefined" the
  // instant this entry tries to sync -- silently blocking every future
  // save (images or otherwise) until the array is densified. Holes can
  // sneak in from old data / partial upload runs; converting them to
  // explicit null here (which already means "not yet uploaded" elsewhere
  // in this file) heals it automatically on every load, local or remote.
  if (Array.isArray(e.screencapDriveIds)) {
    // Array.prototype.map() skips holes and PRESERVES them in its output,
    // so a sparse array survived the first pass at this fix untouched.
    // Array.from() visits every index (0..length-1) via a plain Get, which
    // returns undefined for a hole same as a missing property access would
    // -- so this actually densifies the array instead of just re-wrapping
    // the same holes.
    e.screencapDriveIds = Array.from(e.screencapDriveIds, (id) => (id === undefined ? null : id));
  }
  return e;
}

async function loadAllEntries() {
  ALL_ENTRIES = (await idbGetAll(STORE_ENTRIES)).map(normalizeEntry);
}

// Visible "Saving…" / "Saved" status + a close-time safety net. Added after
// a real incident: notes, screencaps and an award added in one sitting were
// lost even though the laptop was closed normally, not crashed. The notes
// box (and a few other fields) only save on blur, and that save — like
// every save in this app — is asynchronous (local IndexedDB write, then a
// separate cloud write). There was nothing on screen telling her it was
// safe to close, so a lid-close or tab-close right after a flurry of edits
// could beat the write to disk. SAVE_IN_FLIGHT counts every save (local +
// cloud) currently in progress; the indicator reflects it, and the
// beforeunload guard below warns before a tab close/reload while it's
// nonzero (it can't catch an abrupt lid-close/sleep, which fires no
// beforeunload at all — nothing in-page can — but it does catch the much
// more common "closed the tab right after typing" case).
let SAVE_IN_FLIGHT = 0;
let SAVE_STATUS = 'idle'; // 'idle' | 'saving' | 'saved'
let SAVE_STATUS_TIMER = null;
function updateSaveStatusUI() {
  const el = document.getElementById('save-status-indicator');
  if (!el) return;
  el.textContent = SAVE_STATUS === 'saving' ? '💾 Saving…' : SAVE_STATUS === 'saved' ? '✅ Saved' : '';
  el.className = 'save-status-indicator ' + SAVE_STATUS;
}
function bumpSaveStart() {
  SAVE_IN_FLIGHT++;
  if (SAVE_STATUS_TIMER) { clearTimeout(SAVE_STATUS_TIMER); SAVE_STATUS_TIMER = null; }
  SAVE_STATUS = 'saving';
  updateSaveStatusUI();
}
function bumpSaveEnd() {
  SAVE_IN_FLIGHT = Math.max(0, SAVE_IN_FLIGHT - 1);
  if (SAVE_IN_FLIGHT === 0) {
    SAVE_STATUS = 'saved';
    updateSaveStatusUI();
    SAVE_STATUS_TIMER = setTimeout(() => { SAVE_STATUS = 'idle'; updateSaveStatusUI(); }, 1500);
  } else {
    updateSaveStatusUI();
  }
}
window.addEventListener('beforeunload', (ev) => {
  if (SAVE_IN_FLIGHT > 0) { ev.preventDefault(); ev.returnValue = ''; return ''; }
});

async function saveEntry(entry, opts) {
  bumpSaveStart();
  try {
    normalizeEntry(entry);
    // Track when a read was marked Completed (for most-recently-completed-first
    // ordering) -- #481: or Discontinued, for the new Database > History list.
    // Reads already in one of these with no stamp fall back to their last
    // update time; leaving both clears the stamp.
    if (FINISHED_SHELVES.includes(entry.shelf)) {
      if (!entry.completedAt) entry.completedAt = entry.updatedAt || entry.createdAt || new Date().toISOString();
    } else if (entry.completedAt) {
      entry.completedAt = null;
    }
    // opts.silent: background/system saves (image backfill, migrations, match
    // sweeps) must NOT bump updatedAt, or they flood the homepage Recents row
    // with reads the user never touched.
    if (!(opts && opts.silent) || !entry.updatedAt) entry.updatedAt = new Date().toISOString();
    await idbPut(STORE_ENTRIES, entry);
    const idx = ALL_ENTRIES.findIndex((e) => e.id === entry.id);
    if (idx > -1) ALL_ENTRIES[idx] = entry; else ALL_ENTRIES.push(entry);
    pushEntryToFirestore(entry);
  } finally {
    bumpSaveEnd();
  }
}

// #370/#371: force whatever field is currently focused on the detail page
// to save right now, by blurring it -- which fires that field's own onblur
// handler, the thing that actually knows whether anything changed and which
// entry it belongs to. Used by the visibilitychange/pagehide safety net
// below, which fires on every single tab-switch/app-background while any
// detail page is open, edited or not.
// #423: this used to ALSO call saveEntry(e) once more itself, unconditionally,
// after the blur -- on top of whatever the field's own onblur handler did.
// That meant simply backgrounding the app while just *viewing* an entry (no
// edit, maybe no field even focused) re-saved -- and re-stamped with a brand
// new updatedAt, and unconditionally pushed to Firestore -- the WHOLE entry
// currently sitting in memory. If this device's copy of that entry hadn't
// yet picked up a newer edit from elsewhere (tags, images, notes added on
// another device/session), that stale copy got the freshest timestamp and
// silently overwrote the real thing everywhere once synced -- exactly the
// "disappeared in real time" reports. Every field's own onblur handler
// (chapter, reading link, lead name/age, title/author/etc., notes) now
// already skips its save when nothing actually changed, so blurring is
// enough on its own -- this no longer needs (or should do) a second,
// unconditional resave of its own.
function forceSaveActiveField() {
  if (STATE.view !== 'detail' || !STATE.entryId) return;
  if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) forceSaveActiveField();
});
window.addEventListener('pagehide', () => { forceSaveActiveField(); });

function getEntry(id) {
  return ALL_ENTRIES.find((e) => e.id === id);
}

async function recordDeletedEntryId(id) {
  DELETED_ENTRY_IDS.add(id);
  const arr = Array.from(DELETED_ENTRY_IDS);
  await idbPut(STORE_META, { key: 'deletedEntryIds', value: arr });
  pushMetaField('deletedEntryIds', arr);
}

async function recordDeletedReactionId(id) {
  DELETED_REACTION_IDS.add(id);
  const arr = Array.from(DELETED_REACTION_IDS);
  await idbPut(STORE_META, { key: 'deletedReactionIds', value: arr });
  pushMetaField('deletedReactionIds', arr);
}

async function deleteEntry(id) {
  await idbDelete(STORE_ENTRIES, id);
  ALL_ENTRIES = ALL_ENTRIES.filter((e) => e.id !== id);
  await recordDeletedEntryId(id);
  deleteEntryFromFirestore(id);
  // #453: deleting the whole entry can be the thing that drops a custom
  // Personality word's usage to zero, same as un-picking it on a live one.
  await pruneUnusedCustomPersonalityWords();
}

/* ---------------------------------------------------------------------- */
/* Reactions / meme library                                              */
/* A separate small IndexedDB store (+ Firestore subcollection) of        */
/* uploaded reaction/meme images, reusable across any journal entry.      */
/* ---------------------------------------------------------------------- */

async function loadAllReactions() {
  ALL_REACTIONS = await idbGetAll(STORE_REACTIONS);
}

// SHA-256 of the image bytes (not the whole data-URL string, so the same
// picture re-saved at the same compression settings always hashes the same)
// — used to catch "you already have this meme" on upload.
async function hashDataUrl(dataUrl) {
  const base64 = String(dataUrl || '').split(',')[1] || '';
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Scoped per-gallery so uploading to Images never gets flagged as "you
// already have this" just because the same file happens to already exist
// as a Reactions-only upload (or vice versa) — Images and Reactions are
// separate pools now, so their duplicate checks shouldn't cross over.
// Legacy records saved before the source field existed (source == null)
// are still visible in both galleries (see allAppImages()/memeFilteredItems),
// so they still count as a dupe match either way.
function findReactionByHash(hash, source) {
  return ALL_REACTIONS.find((r) => r.hash === hash && (source == null || r.source == null || r.source === source));
}

async function saveReaction(reaction) {
  reaction.updatedAt = new Date().toISOString();
  await idbPut(STORE_REACTIONS, reaction);
  const idx = ALL_REACTIONS.findIndex((r) => r.id === reaction.id);
  if (idx > -1) ALL_REACTIONS[idx] = reaction; else ALL_REACTIONS.push(reaction);
  pushReactionToFirestore(reaction);
}

async function deleteReaction(id) {
  await idbDelete(STORE_REACTIONS, id);
  ALL_REACTIONS = ALL_REACTIONS.filter((r) => r.id !== id);
  await recordDeletedReactionId(id);
  deleteReactionFromFirestore(id);
}

function userReactionsCol() {
  if (!CURRENT_USER) return null;
  return fbStore.collection('users').doc(CURRENT_USER.uid).collection('reactions');
}

function pushReactionToFirestore(reaction) {
  const col = userReactionsCol();
  if (!col) return;
  // Once it's up on Drive, the base64 copy doesn't need to also ride along
  // in Firestore — keeps this doc tiny regardless of image size.
  const safe = (reaction.driveId && reaction.dataUrl) ? { ...reaction, dataUrl: null } : reaction;
  const json = JSON.stringify(safe);
  if (json.length > 900 * 1024) {
    console.error(`Reaction image too large to sync to Firestore (kept locally on this device only).`);
    showToast(`That reaction image is too big to back up to the cloud — kept on this device only.`);
    return;
  }
  col.doc(reaction.id).set(safe).catch((err) => {
    console.error('Reaction sync failed:', err);
    showToast(`Couldn't back up that reaction to the cloud — saved locally, will retry later.`);
  });
}

function deleteReactionFromFirestore(id) {
  const col = userReactionsCol();
  if (!col) return;
  col.doc(id).delete().catch((err) => console.error('Reaction delete sync failed:', err));
}

function reactionSafeForFirestore(r) {
  return (r.driveId && r.dataUrl) ? { ...r, dataUrl: null } : r;
}

// Same last-write-wins merge philosophy as syncWithFirestore, applied to the
// much smaller reactions library.
async function syncReactionsWithFirestore(user) {
  const col = fbStore.collection('users').doc(user.uid).collection('reactions');
  // See the matching comment in syncWithFirestore — force a real server
  // read so this boot-time merge never acts on a stale multi-tab cache.
  const snap = await col.get({ source: 'server' }).catch(() => col.get());
  if (snap.empty) {
    if (ALL_REACTIONS.length) {
      const batch = fbStore.batch();
      ALL_REACTIONS.forEach((r) => {
        const safe = reactionSafeForFirestore(r);
        if (JSON.stringify(safe).length <= 900 * 1024) batch.set(col.doc(r.id), safe);
      });
      await batch.commit();
    }
    return;
  }
  const remote = snap.docs.map((d) => d.data());
  const localById = new Map(ALL_REACTIONS.map((r) => [r.id, r]));
  const merged = [];
  const toLocal = [];
  const toRemote = [];
  remote.forEach((rr) => {
    const lr = localById.get(rr.id);
    if (!lr) {
      if (DELETED_REACTION_IDS.has(rr.id)) {
        // Deleted already (on this device or another) but the Firestore
        // delete never actually landed — retry it instead of resurrecting
        // the reaction locally.
        deleteReactionFromFirestore(rr.id);
        return;
      }
      merged.push(rr); toLocal.push(rr);
    }
    else {
      const rt = new Date(rr.updatedAt || 0).getTime();
      const lt = new Date(lr.updatedAt || 0).getTime();
      merged.push(rt > lt ? rr : lr);
      if (rt > lt) toLocal.push(rr);
      else if (lt > rt) toRemote.push(lr);
    }
    localById.delete(rr.id);
  });
  // This used to just get added to `merged` and nothing else — a reaction
  // that only existed locally (e.g. its very first upload never made it up,
  // whether from being offline, an oversized image, or a dropped request)
  // stayed local-only forever, because nothing ever retried the push on a
  // later sync. Now every local-only reaction gets pushed up again here too
  // — EXCEPT anything this device has already tombstoned (deleted here or
  // told about from another device), which would otherwise get treated as
  // "new" and pushed straight back up, resurrecting a deletion everywhere.
  const toDeleteLocally = [];
  localById.forEach((lr) => {
    if (DELETED_REACTION_IDS.has(lr.id)) { toDeleteLocally.push(lr.id); return; }
    merged.push(lr); toRemote.push(lr);
  });
  if (toLocal.length) await idbBulkPut(STORE_REACTIONS, toLocal);
  if (toDeleteLocally.length) {
    await Promise.all(toDeleteLocally.map((id) => idbDelete(STORE_REACTIONS, id).catch(() => {})));
  }
  if (toRemote.length) {
    const batch = fbStore.batch();
    let anySkipped = false;
    toRemote.forEach((r) => {
      const safe = reactionSafeForFirestore(r);
      if (JSON.stringify(safe).length <= 900 * 1024) batch.set(col.doc(r.id), safe);
      else anySkipped = true;
    });
    await batch.commit().catch((err) => console.error('Reaction bulk sync failed:', err));
    if (anySkipped) showToast('Some reaction images are too large to back up to the cloud — kept on this device only.');
  }
  ALL_REACTIONS = merged;
  toLocal.forEach((r) => { hydrateDriveReaction(r).catch(() => {}); });
}

/* ---------------------------------------------------------------------- */
/* Firestore sync layer                                                   */
/* Best-effort: these never block or throw into the caller. Firestore's   */
/* own offline queue (enablePersistence above) means a write made while   */
/* offline just sits queued and flushes once the connection comes back.   */
/* ---------------------------------------------------------------------- */

function userEntriesCol() {
  if (!CURRENT_USER) return null;
  return fbStore.collection('users').doc(CURRENT_USER.uid).collection('entries');
}

/* ---------------------------------------------------------------------- */
/* Small cross-device "app state" sync — deleted-tag memory, HD-match      */
/* resolved lines, ignored duplicate-groups. These are tiny arrays (not    */
/* image data) so they all live in one Firestore doc, separate from the    */
/* per-entry sync above. Same best-effort, never-throws philosophy.       */
/* ---------------------------------------------------------------------- */

function metaDocRef() {
  if (!CURRENT_USER) return null;
  return fbStore.collection('users').doc(CURRENT_USER.uid).collection('meta').doc('appState');
}

function pushMetaField(field, value) {
  const ref = metaDocRef();
  if (!ref) return;
  ref.set({ [field]: value }, { merge: true }).catch((err) => console.error('Meta sync failed:', err));
}

// Same as pushMetaField but writes several fields in one round trip — used
// wherever a value and its "last write wins" timestamp need to land together
// (see applyMetaSnapshot()), so a listener on another device never sees the
// new map without its matching timestamp, or vice versa.
function pushMetaFields(fields) {
  const ref = metaDocRef();
  if (!ref) return;
  ref.set(fields, { merge: true }).catch((err) => console.error('Meta sync failed:', err));
}

// Saves the one-time SFW/NSFW choice both locally and to Firestore — same
// dual-write pattern as every other piece of synced meta state. There's
// deliberately no "unsave"/change function: once this is set it's meant to
// stay set (see the big comment above THEME_MODE).
async function saveThemeMode(mode) {
  THEME_MODE = mode;
  await idbPut(STORE_META, { key: 'themeMode', value: mode });
  pushMetaField('themeMode', mode);
}

async function saveBgMode(mode) {
  BG_MODE = mode;
  await idbPut(STORE_META, { key: 'bgMode', value: mode });
  pushMetaField('bgMode', mode);
}

// Applies one Firestore meta-doc snapshot to local state. Shared by the
// once-at-boot pull (pullMetaState()) and the live listener
// (startMetaFirestoreListener()) so both go through the exact same merge
// logic instead of two copies drifting apart.
//
// Most fields here (dismissed duplicates, hidden/deleted tag and group keys,
// custom mood/group names, etc.) are append-only sets — "delete/hide this"
// is recorded as adding a key to a set, so a plain union of local+remote can
// never lose a decision either device already made, regardless of order.
//
// IMAGE_TAG_MAP / H_TAG_MAP / H_NOTE_MAP are different: they're whole
// objects whose VALUES change in place (re-tagging an image overwrites its
// entry, it doesn't just add one). A union merge can't represent "this
// device's value for key X is now stale" — so this used to always keep
// EVERY key this device already had, even after it was edited elsewhere,
// with only brand-new keys ever coming through from another device. That's
// exactly why cleanup done on desktop wasn't showing up on mobile. Each of
// these three now carries a whole-map "last write wins" timestamp (bumped
// on every persist*Map() call): if the incoming snapshot's timestamp is
// newer than this device's, the WHOLE incoming map replaces the local one;
// otherwise local stays untouched. Combined with the live listener below,
// two devices converge within seconds of either one saving a change instead
// of only at the next full reload.
async function applyMetaSnapshot(data) {
  if (!data) return false;
  let changed = false;
  if (Array.isArray(data.deletedTagKeys) && data.deletedTagKeys.length) {
    const before = DELETED_TAG_KEYS.size;
    DELETED_TAG_KEYS = new Set([...DELETED_TAG_KEYS, ...data.deletedTagKeys]);
    if (DELETED_TAG_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'deletedTagKeys', value: Array.from(DELETED_TAG_KEYS) });
  }
  if (Array.isArray(data.ignoredDupGroups) && data.ignoredDupGroups.length) {
    const before = IGNORED_DUP_GROUPS.size;
    IGNORED_DUP_GROUPS = new Set([...IGNORED_DUP_GROUPS, ...data.ignoredDupGroups]);
    if (IGNORED_DUP_GROUPS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'ignoredDupGroups', value: Array.from(IGNORED_DUP_GROUPS) });
  }
  if (Array.isArray(data.deletedEntryIds) && data.deletedEntryIds.length) {
    const before = DELETED_ENTRY_IDS.size;
    DELETED_ENTRY_IDS = new Set([...DELETED_ENTRY_IDS, ...data.deletedEntryIds]);
    if (DELETED_ENTRY_IDS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'deletedEntryIds', value: Array.from(DELETED_ENTRY_IDS) });
  }
  if (Array.isArray(data.deletedReactionIds) && data.deletedReactionIds.length) {
    const before = DELETED_REACTION_IDS.size;
    DELETED_REACTION_IDS = new Set([...DELETED_REACTION_IDS, ...data.deletedReactionIds]);
    if (DELETED_REACTION_IDS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'deletedReactionIds', value: Array.from(DELETED_REACTION_IDS) });
  }
  if (data.tagHideTs && typeof data.tagHideTs === 'object') {
    const remoteHidden = new Set(Array.isArray(data.userHiddenTagKeys) ? data.userHiddenTagKeys : []);
    for (const k of Object.keys(data.tagHideTs)) {
      const rts = Number(data.tagHideTs[k]) || 0;
      if (rts > (TAG_HIDE_TS[k] || 0)) {
        TAG_HIDE_TS[k] = rts;
        if (remoteHidden.has(k)) USER_HIDDEN_TAG_KEYS.add(k); else USER_HIDDEN_TAG_KEYS.delete(k);
        changed = true;
      }
    }
    await idbPut(STORE_META, { key: 'tagHideTs', value: TAG_HIDE_TS });
    await idbPut(STORE_META, { key: 'userHiddenTagKeys', value: Array.from(USER_HIDDEN_TAG_KEYS) });
  }
  if (Array.isArray(data.userHiddenTagKeys) && data.userHiddenTagKeys.length) {
    const before = USER_HIDDEN_TAG_KEYS.size;
    // Skip keys the user explicitly unhid here (timestamped) -- a stale list from another device must not re-hide them.
    const incomingHidden = data.userHiddenTagKeys.filter((k) => !(TAG_HIDE_TS[k] && !USER_HIDDEN_TAG_KEYS.has(k)));
    USER_HIDDEN_TAG_KEYS = new Set([...USER_HIDDEN_TAG_KEYS, ...incomingHidden]);
    if (USER_HIDDEN_TAG_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'userHiddenTagKeys', value: Array.from(USER_HIDDEN_TAG_KEYS) });
  }
  if (data.tagSectionOverrides && typeof data.tagSectionOverrides === 'object') {
    const merged = { ...TAG_SECTION_OVERRIDES, ...data.tagSectionOverrides };
    if (JSON.stringify(merged) !== JSON.stringify(TAG_SECTION_OVERRIDES)) changed = true;
    TAG_SECTION_OVERRIDES = merged;
    await idbPut(STORE_META, { key: 'tagSectionOverrides', value: TAG_SECTION_OVERRIDES });
  }
  // #452: "first seen" should only ever move earlier, never later -- unlike
  // tagSectionOverrides above (where the incoming value just wins), keep
  // whichever of the two timestamps per tag is earlier.
  if (data.tagFirstSeen && typeof data.tagFirstSeen === 'object') {
    const merged = { ...TAG_FIRST_SEEN };
    let touched = false;
    Object.keys(data.tagFirstSeen).forEach((key) => {
      const incoming = data.tagFirstSeen[key];
      if (typeof incoming !== 'number') return;
      if (!(key in merged) || incoming < merged[key]) { merged[key] = incoming; touched = true; }
    });
    if (touched) {
      changed = true;
      TAG_FIRST_SEEN = merged;
      await idbPut(STORE_META, { key: 'tagFirstSeen', value: TAG_FIRST_SEEN });
    }
  }
  if (Array.isArray(data.customTagSections) && data.customTagSections.length) {
    const have = new Set(CUSTOM_TAG_SECTIONS.map((s) => s.toLowerCase()));
    const incoming = data.customTagSections.filter((s) => typeof s === 'string' && s.trim() && !have.has(s.trim().toLowerCase()));
    if (incoming.length) {
      CUSTOM_TAG_SECTIONS = [...CUSTOM_TAG_SECTIONS, ...incoming.map((s) => s.trim())];
      changed = true;
      await idbPut(STORE_META, { key: 'customTagSections', value: CUSTOM_TAG_SECTIONS });
    }
  }
  // #456: same merge shape as customTagSections/tagSectionOverrides above,
  // for the Personality bucket's own inner sections.
  if (Array.isArray(data.personalitySubsections) && data.personalitySubsections.length) {
    const have = new Set(PERSONALITY_SUBSECTIONS.map((s) => s.toLowerCase()));
    const incoming = data.personalitySubsections.filter((s) => typeof s === 'string' && s.trim() && !have.has(s.trim().toLowerCase()));
    if (incoming.length) {
      PERSONALITY_SUBSECTIONS = [...PERSONALITY_SUBSECTIONS, ...incoming.map((s) => s.trim())];
      changed = true;
      await idbPut(STORE_META, { key: 'personalitySubsections', value: PERSONALITY_SUBSECTIONS });
    }
  }
  if (data.personalityTagSubsection && typeof data.personalityTagSubsection === 'object') {
    const merged = { ...PERSONALITY_TAG_SUBSECTION, ...data.personalityTagSubsection };
    if (JSON.stringify(merged) !== JSON.stringify(PERSONALITY_TAG_SUBSECTION)) changed = true;
    PERSONALITY_TAG_SUBSECTION = merged;
    await idbPut(STORE_META, { key: 'personalityTagSubsection', value: PERSONALITY_TAG_SUBSECTION });
  }
  // Manage Sections reorder (up/down arrows): last-write-wins rather than
  // merged, like tagSuggestionsCollapsed -- two different orderings can't be
  // meaningfully interleaved, and this only ever changes from a deliberate
  // click, so whichever device wrote it last is taken as-is.
  if (Array.isArray(data.tagSectionCustomOrder) && JSON.stringify(data.tagSectionCustomOrder) !== JSON.stringify(TAG_SECTION_CUSTOM_ORDER)) {
    TAG_SECTION_CUSTOM_ORDER = data.tagSectionCustomOrder;
    changed = true;
    await idbPut(STORE_META, { key: 'tagSectionCustomOrder', value: TAG_SECTION_CUSTOM_ORDER });
  }
  if (Array.isArray(data.ignoredTagSuggestions) && data.ignoredTagSuggestions.length) {
    const before = IGNORED_TAG_SUGGESTIONS.size;
    IGNORED_TAG_SUGGESTIONS = new Set([...IGNORED_TAG_SUGGESTIONS, ...data.ignoredTagSuggestions]);
    if (IGNORED_TAG_SUGGESTIONS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'ignoredTagSuggestions', value: Array.from(IGNORED_TAG_SUGGESTIONS) });
  }
  // #427: a plain union merge here (as #425 originally did) can't actually
  // make a delete or rename stick -- a device that hasn't made the same
  // edit keeps re-contributing the old word every time its own lagging
  // snapshot gets merged in or pushed back out, overwriting the delete.
  // Fix: union-merge the tombstone set too (it only ever grows, same as
  // DELETED_TAG_KEYS), then filter the word pool against it on every
  // merge. A word only survives here if nothing, anywhere, has ever
  // tombstoned it -- and deliberately re-adding one via
  // addCustomPersonalityWord() clears its tombstone, so "undelete" still
  // works. Tombstones must merge and filter BEFORE size-comparing against
  // the word set, or a delete that races a merge could look like a no-op
  // change and skip the idb write.
  // #444: per-key LWW against DELETED_PERSONALITY_WORD_TS instead of a blind
  // union -- see that variable's declaration for why the plain union above
  // broke undelete (a restored word kept getting silently re-tombstoned by a
  // lagging snapshot/echo, even one from this same device). An incoming
  // tombstone is only adopted when it's actually newer than whatever this
  // device last did to that same key; data with no recorded timestamp
  // (anything written before this fix) defaults to 0, which loses to any
  // real local timestamp -- same "missing never beats real data" shape #437
  // used for the mood-tag maps.
  if (Array.isArray(data.deletedPersonalityWordKeys) && data.deletedPersonalityWordKeys.length) {
    const incomingTs = (data.deletedPersonalityWordTs && typeof data.deletedPersonalityWordTs === 'object') ? data.deletedPersonalityWordTs : {};
    const beforeDel = DELETED_PERSONALITY_WORD_KEYS.size;
    let tsChanged = false;
    data.deletedPersonalityWordKeys.forEach((k) => {
      const remoteTs = incomingTs[k] || 0;
      const localTs = DELETED_PERSONALITY_WORD_TS[k] || 0;
      if (remoteTs > localTs) {
        DELETED_PERSONALITY_WORD_KEYS.add(k);
        DELETED_PERSONALITY_WORD_TS[k] = remoteTs;
        tsChanged = true;
      }
    });
    if (DELETED_PERSONALITY_WORD_KEYS.size !== beforeDel || tsChanged) changed = true;
    await idbPut(STORE_META, { key: 'deletedPersonalityWordKeys', value: Array.from(DELETED_PERSONALITY_WORD_KEYS) });
    await idbPut(STORE_META, { key: 'deletedPersonalityWordTs', value: DELETED_PERSONALITY_WORD_TS });
  }
  if (Array.isArray(data.customPersonalityWords)) {
    const before = CUSTOM_PERSONALITY_WORDS.size;
    // #476: her catch -- this used to be a plain Set union, which is
    // case-SENSITIVE. Two devices that happened to type/pick the same word
    // with different casing (or synced before this word pool existed) ended
    // up with both "Jealous" and "jealous" stuck in the pool forever, both
    // showing as separate, selectable options in the Personality dropdown --
    // even though Manage Tags only ever showed one, since allTagCounts()
    // naturally collapses by whatever's actually on entries. Dedupe
    // case-insensitively here too, same rule addCustomPersonalityWord (above)
    // already uses, preferring whichever casing is already local over the
    // incoming one so this doesn't flip-flop on every sync.
    const seenLower = new Set(Array.from(CUSTOM_PERSONALITY_WORDS).map((w) => w.toLowerCase()));
    const merged = new Set(CUSTOM_PERSONALITY_WORDS);
    data.customPersonalityWords.forEach((w) => {
      const lw = String(w).toLowerCase();
      if (seenLower.has(lw)) return;
      seenLower.add(lw);
      merged.add(w);
    });
    CUSTOM_PERSONALITY_WORDS = new Set(Array.from(merged).filter((w) => !DELETED_PERSONALITY_WORD_KEYS.has(normalizeTagKey(w))));
    if (CUSTOM_PERSONALITY_WORDS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'customPersonalityWords', value: Array.from(CUSTOM_PERSONALITY_WORDS) });
  }
  // Only fill in the proxy URL from the cloud if this device doesn't
  // already have one set locally — never overwrite a value someone just
  // typed in on this device with an older/blank remote one.
  if (typeof data.proxyUrl === 'string' && data.proxyUrl && !localStorage.getItem('yj_proxy_url')) {
    localStorage.setItem('yj_proxy_url', data.proxyUrl);
  }
  if (typeof data.tagSuggestionsCollapsed === 'boolean' && data.tagSuggestionsCollapsed !== TAG_SUGGESTIONS_COLLAPSED) {
    TAG_SUGGESTIONS_COLLAPSED = data.tagSuggestionsCollapsed;
    changed = true;
    await idbPut(STORE_META, { key: 'tagSuggestionsCollapsed', value: TAG_SUGGESTIONS_COLLAPSED });
  }
  if (Array.isArray(data.homeCollapsedSections)) {
    const before = HOME_COLLAPSED_SECTIONS.size;
    HOME_COLLAPSED_SECTIONS = new Set([...HOME_COLLAPSED_SECTIONS, ...data.homeCollapsedSections]);
    if (HOME_COLLAPSED_SECTIONS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'homeCollapsedSections', value: Array.from(HOME_COLLAPSED_SECTIONS) });
  }
  // Adopt whatever Drive folder id(s) another device already established
  // (see findOrCreateDriveFolder()) so this device never independently
  // searches/creates its own copy of "Yaoi Journal"/"Images"/"Reactions" —
  // that race is what caused the duplicate-folder bug in the first place.
  for (const key of Object.keys(data)) {
    if (key.indexOf('driveFolder:') === 0 && typeof data[key] === 'string' && data[key]) {
      const cached = await idbGet(STORE_META, key);
      if (!cached || !cached.value) await idbPut(STORE_META, { key, value: data[key] });
    }
  }
  // CUSTOM_MOODS and IMAGE_GROUPS are the same shared Set (see its
  // declaration) — merge incoming updates from EITHER legacy meta field
  // into it and reassign both variables together, so they can't drift
  // back apart into two separate objects as sync events come in.
  if ((Array.isArray(data.customMoods) && data.customMoods.length) || (Array.isArray(data.imageGroups) && data.imageGroups.length)) {
    const before = CUSTOM_MOODS.size;
    const merged = new Set([...CUSTOM_MOODS, ...(data.customMoods || []), ...(data.imageGroups || [])]);
    CUSTOM_MOODS = merged;
    IMAGE_GROUPS = merged;
    if (merged.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'customMoods', value: Array.from(merged) });
    await idbPut(STORE_META, { key: 'imageGroups', value: Array.from(merged) });
  }
  // Per-KEY merge, not whole-map replace — see the big comment on
  // IMAGE_TAG_MAP_TS above. Only overwrite an individual image's tag list
  // when the incoming copy of THAT key is actually newer than what this
  // device already has for it; keys neither side touched, or where this
  // device's own edit is newer, are left alone.
  if (data.imageTagMap && typeof data.imageTagMap === 'object') {
    const incomingTs = (data.imageTagMapTs && typeof data.imageTagMapTs === 'object') ? data.imageTagMapTs : {};
    let imageTagMapChanged = false;
    Object.keys(data.imageTagMap).forEach((k) => {
      const remoteTs = incomingTs[k] || 0;
      // #437: same missing-local-key gap as H_TAG_MAP below -- a remote
      // entry with no recorded timestamp could never win against a local
      // key that also had none (0 is never > 0), even when this device had
      // no value for that key at all. Missing local data always loses to
      // ANY remote data.
      if (!Object.prototype.hasOwnProperty.call(IMAGE_TAG_MAP, k) || remoteTs > (IMAGE_TAG_MAP_TS[k] || 0)) {
        IMAGE_TAG_MAP[k] = data.imageTagMap[k];
        IMAGE_TAG_MAP_TS[k] = remoteTs;
        imageTagMapChanged = true;
      }
    });
    if (imageTagMapChanged) {
      changed = true;
      await idbPut(STORE_META, { key: 'imageTagMap', value: IMAGE_TAG_MAP });
      await idbPut(STORE_META, { key: 'imageTagMapTs', value: IMAGE_TAG_MAP_TS });
    }
  }
  if (Array.isArray(data.hiddenGroupKeys) && data.hiddenGroupKeys.length) {
    const before = HIDDEN_GROUP_KEYS.size;
    HIDDEN_GROUP_KEYS = new Set([...HIDDEN_GROUP_KEYS, ...data.hiddenGroupKeys]);
    if (HIDDEN_GROUP_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'hiddenGroupKeys', value: Array.from(HIDDEN_GROUP_KEYS) });
  }
  if (Array.isArray(data.deletedGroupKeys) && data.deletedGroupKeys.length) {
    const before = DELETED_GROUP_KEYS.size;
    DELETED_GROUP_KEYS = new Set([...DELETED_GROUP_KEYS, ...data.deletedGroupKeys]);
    if (DELETED_GROUP_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'deletedGroupKeys', value: Array.from(DELETED_GROUP_KEYS) });
  }
  if (Array.isArray(data.ignoredImageDupGroups) && data.ignoredImageDupGroups.length) {
    const before = IGNORED_IMAGE_DUP_GROUPS.size;
    IGNORED_IMAGE_DUP_GROUPS = new Set([...IGNORED_IMAGE_DUP_GROUPS, ...data.ignoredImageDupGroups]);
    if (IGNORED_IMAGE_DUP_GROUPS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'ignoredImageDupGroups', value: Array.from(IGNORED_IMAGE_DUP_GROUPS) });
    // #299: a dismissal synced in from another device should immediately drop that
    // group from an already-computed scan sitting on screen here too -- otherwise
    // it keeps showing until the next manual rescan, looking like it 'came back'.
    if (IMAGE_DUP_GROUPS) IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS.filter((g) => !IGNORED_IMAGE_DUP_GROUPS.has(imageDupSignature(g)));
  }
  if (Array.isArray(data.ignoredMemeDupGroups) && data.ignoredMemeDupGroups.length) {
    const before = IGNORED_MEME_DUP_GROUPS.size;
    IGNORED_MEME_DUP_GROUPS = new Set([...IGNORED_MEME_DUP_GROUPS, ...data.ignoredMemeDupGroups]);
    if (IGNORED_MEME_DUP_GROUPS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'ignoredMemeDupGroups', value: Array.from(IGNORED_MEME_DUP_GROUPS) });
    // #299: same fix as IMAGE_DUP_GROUPS above, for the Reactions duplicate scanner.
    if (MEME_DUP_GROUPS) MEME_DUP_GROUPS = MEME_DUP_GROUPS.filter((g) => !IGNORED_MEME_DUP_GROUPS.has(reactionDupSignature(g)));
  }
  if (Array.isArray(data.ignoredHDupGroups) && data.ignoredHDupGroups.length) {
    const before = IGNORED_H_DUP_GROUPS.size;
    IGNORED_H_DUP_GROUPS = new Set([...IGNORED_H_DUP_GROUPS, ...data.ignoredHDupGroups]);
    if (IGNORED_H_DUP_GROUPS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'ignoredHDupGroups', value: Array.from(IGNORED_H_DUP_GROUPS) });
    // #299: same fix as IMAGE_DUP_GROUPS above, for the H duplicate scanner.
    if (H_DUP_GROUPS) H_DUP_GROUPS = H_DUP_GROUPS.filter((g) => !IGNORED_H_DUP_GROUPS.has(hDupSignature(g)));
  }
  if (Array.isArray(data.hImageKeys) && data.hImageKeys.length) {
    const before = H_IMAGE_KEYS.size;
    H_IMAGE_KEYS = new Set([...H_IMAGE_KEYS, ...data.hImageKeys]);
    if (H_IMAGE_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'hImageKeys', value: Array.from(H_IMAGE_KEYS) });
  }
  if (Array.isArray(data.hGroups) && data.hGroups.length) {
    const before = H_GROUPS.size;
    H_GROUPS = new Set([...H_GROUPS, ...data.hGroups]);
    if (H_GROUPS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'hGroups', value: Array.from(H_GROUPS) });
  }
  if (data.hTagMap && typeof data.hTagMap === 'object') {
    const incomingTs = (data.hTagMapTs && typeof data.hTagMapTs === 'object') ? data.hTagMapTs : {};
    let hTagChanged = false;
    Object.keys(data.hTagMap).forEach((k) => {
      const remoteTs = incomingTs[k] || 0;
      // #437: a remote entry with no recorded timestamp (mood tags saved
      // before per-key LWW timestamps existed) always lost this comparison
      // on a device that had never seen that key before either -- 0 is
      // never > 0 -- so hundreds of pre-existing mood matches could never
      // sync down to a device that didn't already have them cached locally.
      // Missing local data always loses to ANY remote data, timestamped or
      // not; only a key THIS device already has falls back to the
      // timestamp comparison.
      if (!Object.prototype.hasOwnProperty.call(H_TAG_MAP, k) || remoteTs > (H_TAG_MAP_TS[k] || 0)) {
        H_TAG_MAP[k] = data.hTagMap[k];
        H_TAG_MAP_TS[k] = remoteTs;
        hTagChanged = true;
      }
    });
    if (hTagChanged) {
      changed = true;
      await idbPut(STORE_META, { key: 'hTagMap', value: H_TAG_MAP });
      await idbPut(STORE_META, { key: 'hTagMapTs', value: H_TAG_MAP_TS });
    }
  }
  if (Array.isArray(data.hHiddenGroupKeys) && data.hHiddenGroupKeys.length) {
    const before = H_HIDDEN_GROUP_KEYS.size;
    H_HIDDEN_GROUP_KEYS = new Set([...H_HIDDEN_GROUP_KEYS, ...data.hHiddenGroupKeys]);
    if (H_HIDDEN_GROUP_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'hHiddenGroupKeys', value: Array.from(H_HIDDEN_GROUP_KEYS) });
  }
  if (Array.isArray(data.hDeletedGroupKeys) && data.hDeletedGroupKeys.length) {
    const before = H_DELETED_GROUP_KEYS.size;
    H_DELETED_GROUP_KEYS = new Set([...H_DELETED_GROUP_KEYS, ...data.hDeletedGroupKeys]);
    if (H_DELETED_GROUP_KEYS.size !== before) changed = true;
    await idbPut(STORE_META, { key: 'hDeletedGroupKeys', value: Array.from(H_DELETED_GROUP_KEYS) });
  }
  if (data.hNoteMap && typeof data.hNoteMap === 'object') {
    const incomingTs = (data.hNoteMapTs && typeof data.hNoteMapTs === 'object') ? data.hNoteMapTs : {};
    let hNoteChanged = false;
    Object.keys(data.hNoteMap).forEach((k) => {
      const remoteTs = incomingTs[k] || 0;
      // #437: same missing-local-key gap as H_TAG_MAP/IMAGE_TAG_MAP above.
      if (!Object.prototype.hasOwnProperty.call(H_NOTE_MAP, k) || remoteTs > (H_NOTE_MAP_TS[k] || 0)) {
        H_NOTE_MAP[k] = data.hNoteMap[k];
        H_NOTE_MAP_TS[k] = remoteTs;
        hNoteChanged = true;
      }
    });
    if (hNoteChanged) {
      changed = true;
      await idbPut(STORE_META, { key: 'hNoteMap', value: H_NOTE_MAP });
      await idbPut(STORE_META, { key: 'hNoteMapTs', value: H_NOTE_MAP_TS });
    }
  }
  // Only adopt a remote themeMode if this device doesn't already have one
  // cached — same "never overwrite what's already decided" rule as the
  // proxy URL above. Once set anywhere, it should read the same everywhere.
  if (typeof data.themeMode === 'string' && data.themeMode && !THEME_MODE) {
    THEME_MODE = data.themeMode;
    changed = true;
    await idbPut(STORE_META, { key: 'themeMode', value: THEME_MODE });
  }
  if (typeof data.bgMode === 'string' && data.bgMode && data.bgMode !== BG_MODE) {
    BG_MODE = data.bgMode;
    changed = true;
    await idbPut(STORE_META, { key: 'bgMode', value: BG_MODE });
  }
  if (await mergeRemoteCollections(data)) changed = true;
  return changed;
}

// Pulls whatever's already in Firestore once (at boot, or right after a
// manual reconnect) and applies it via applyMetaSnapshot(). See
// startMetaFirestoreListener() for the live counterpart that keeps this in
// sync afterward without needing a reload.
async function pullMetaState() {
  const ref = metaDocRef();
  if (!ref) return;
  try {
    const snap = await ref.get({ source: 'server' }).catch(() => ref.get());
    if (!snap.exists) return;
    // #299: this used to discard the return value entirely, so a dismissed-duplicate
    // sync that arrived via this boot-time pull (as opposed to the live listener)
    // never repainted the already-open gallery -- the stale, since-resolved group
    // just sat there looking unresolved until something else happened to re-render.
    const changed299 = await applyMetaSnapshot(snap.data());
    if (changed299 && ['reactions', 'meme', 'h', 'tags', 'tagEntries', 'home', 'collection', 'detail'].includes(STATE.view)) render();
  } catch (err) {
    console.error('Meta pull failed:', err);
  }
}

// Live counterpart to pullMetaState() — without this, tag/mood cleanup done
// on one device only ever reached another device at that OTHER device's next
// full reload (meta state had no live listener at all, unlike entries/
// reactions/H images which already got cross-device updates within
// seconds). Subscribes to the same meta doc and re-applies every incoming
// snapshot through applyMetaSnapshot(), so both devices converge quickly
// while both apps are open.
let META_UNSUB = null;
function startMetaFirestoreListener(user) {
  if (META_UNSUB) { META_UNSUB(); META_UNSUB = null; }
  const ref = metaDocRef();
  if (!ref) return;
  let skippedFirst = false;
  META_UNSUB = ref.onSnapshot(async (snap) => {
    if (!skippedFirst) { skippedFirst = true; return; }
    if (!snap.exists) return;
    const changed = await applyMetaSnapshot(snap.data());
    if (changed && ['reactions', 'meme', 'h', 'tags', 'tagEntries', 'home', 'collection', 'detail'].includes(STATE.view)) { if (shouldDeferBackgroundRender()) RENDER_DEFERRED = true; else render(); }
  }, (err) => console.error('Meta listener error:', err));
}

// Firestore caps each document at 1MiB. Manually-uploaded cover images are
// stored as base64 data URLs and, on rare oversized uploads, could push a
// single entry over that limit. Rather than fail the whole sync, drop just
// the embedded image from the copy that goes to Firestore (it still lives
// fine in local IndexedDB on this device) and warn once.
const FIRESTORE_DOC_SAFE_BYTES = 900 * 1024;
// Strips the heaviest fields one at a time (biggest offender first — usually
// screencaps, since there can be several) until the doc fits, instead of
// only ever trimming coverUrl. The old version gave up and returned null —
// meaning the ENTIRE entry (title, tags, reference link, favorite status,
// everything) silently never synced at all, not just the image — which is
// exactly the "manual match doesn't show up, images don't show up" bug.
// Now only the oversized image fields get dropped from the synced copy;
// everything else about the entry still makes it to the cloud, and the
// images stay fully intact in this device's own local IndexedDB.
function firestoreSafeEntry(entry) {
  let candidate = entry;
  // Images that have already made it to Drive don't need to ride along as
  // base64 in Firestore at all anymore — drop them unconditionally (not
  // just when oversized) so entries stay small no matter how many photos
  // get added over time, instead of only trimming once already too big.
  // Each drop here sets the same *TooLargeForSync flag the size-based
  // trimming below uses (without adding to trimmedFields — this isn't an
  // actual size problem, so no "too large to sync" toast should fire).
  // That flag is what tells restoreLocallyKeptImages() to patch this
  // device's local copy back in when the echo of this exact write comes
  // back down. Without it, an entry that already has some Drive-backed
  // screencaps and then gets ONE brand-new, not-yet-uploaded local image
  // (e.g. via "Attach to a read") would have this write go out with
  // screencaps: [] (correct, since the old ones are Drive-backed and don't
  // need to ride along) — but the live listener's echo of that same write
  // would then win with screencaps: [] and, with no flag telling it
  // otherwise, wipe the brand-new local-only image right back out within
  // seconds of attaching it. This was the actual cause of "attach to a
  // read" never sticking in the Unattached count.
  if (candidate.coverDriveId && candidate.coverUrl && candidate.coverUrl.startsWith('data:')) {
    candidate = { ...candidate, coverUrl: null, coverTooLargeForSync: true };
  }
  if (candidate.screencapDriveIds && candidate.screencapDriveIds.length && candidate.screencaps && candidate.screencaps.length) {
    // #189 fix: only drop the Drive-backed portion (the first
    // screencapDriveIds.length entries, per the same prefix convention
    // restoreLocallyKeptImages() relies on via its pendingNew slice) since
    // Drive is the source of truth for those. Anything past that point is a
    // brand-new, not-yet-uploaded local image (e.g. from "Attach to a
    // read") and must stay in the write or it never reaches Firestore at
    // all -- this was the actual cause of "attach to a read" never sticking.
    const pendingNewScreencaps = candidate.screencaps.slice(candidate.screencapDriveIds.length);
    candidate = { ...candidate, screencaps: pendingNewScreencaps, screencapsTooLargeForSync: true };
  }
  if (candidate.semi && candidate.semi.photoDriveId && candidate.semi.photo) {
    candidate = { ...candidate, semi: { ...candidate.semi, photo: null }, semiPhotoTooLargeForSync: true };
  }
  if (candidate.uke && candidate.uke.photoDriveId && candidate.uke.photo) {
    candidate = { ...candidate, uke: { ...candidate.uke, photo: null }, ukePhotoTooLargeForSync: true };
  }
  const trimmedFields = [];
  if (JSON.stringify(candidate).length <= FIRESTORE_DOC_SAFE_BYTES) {
    return { safe: candidate, trimmedFields };
  }
  if (candidate.screencaps && candidate.screencaps.length) {
    candidate = { ...candidate, screencaps: [], screencapsTooLargeForSync: true };
    trimmedFields.push('screencaps');
  }
  if (JSON.stringify(candidate).length > FIRESTORE_DOC_SAFE_BYTES && candidate.uke && candidate.uke.photo) {
    candidate = { ...candidate, uke: { ...candidate.uke, photo: null }, ukePhotoTooLargeForSync: true };
    trimmedFields.push('uke photo');
  }
  if (JSON.stringify(candidate).length > FIRESTORE_DOC_SAFE_BYTES && candidate.semi && candidate.semi.photo) {
    candidate = { ...candidate, semi: { ...candidate.semi, photo: null }, semiPhotoTooLargeForSync: true };
    trimmedFields.push('semi photo');
  }
  if (JSON.stringify(candidate).length > FIRESTORE_DOC_SAFE_BYTES && candidate.coverUrl && candidate.coverUrl.startsWith('data:')) {
    candidate = { ...candidate, coverUrl: null, coverTooLargeForSync: true };
    trimmedFields.push('cover image');
  }
  if (JSON.stringify(candidate).length <= FIRESTORE_DOC_SAFE_BYTES) {
    console.warn(`Entry "${entry.title || entry.id}" trimmed for Firestore sync (too large otherwise): ${trimmedFields.join(', ')} — kept locally, not synced.`);
    return { safe: candidate, trimmedFields };
  }
  console.error(`Entry "${entry.title || entry.id}" is too large to sync to Firestore even after trimming every image field; skipping remote sync for this entry entirely.`);
  return { safe: null, trimmedFields };
}

function pushEntryToFirestore(entry) {
  const col = userEntriesCol();
  if (!col) return;
  const { safe, trimmedFields } = firestoreSafeEntry(entry);
  if (!safe) {
    showToast(`"${entry.title || 'This entry'}" is too large to back up to the cloud — it's saved on this device only.`);
    return;
  }
  if (trimmedFields.length) {
    showToast(`"${entry.title || 'This entry'}": ${trimmedFields.join(', ')} too large to sync — kept on this device only, rest saved to the cloud.`);
  }
  // Counted separately from (and not awaited by) saveEntry() above — the UI
  // shouldn't wait on the network to feel responsive — but it still holds
  // the "Saving…" indicator and the close-tab warning up until the cloud
  // copy actually lands, since that's the backup that protects against
  // losing this device entirely, not just a crash.
  bumpSaveStart();
  col.doc(entry.id).set(safe).catch((err) => {
    console.error('Firestore save failed:', err);
    showToast(`Couldn't back up "${entry.title || 'this entry'}" to the cloud — saved locally, will retry later.`);
  }).finally(() => bumpSaveEnd());
}

function deleteEntryFromFirestore(id) {
  const col = userEntriesCol();
  if (!col) return;
  col.doc(id).delete().catch((err) => console.error('Firestore delete failed:', err));
}

// When a remote copy of an entry was trimmed by firestoreSafeEntry (marked
// with the *TooLargeForSync flags), it's missing images this device may
// already have in full. Without this, accepting that remote copy — which
// happens constantly, including the live listener echoing back this same
// device's OWN just-made write — would silently blank out images that were
// only ever "too big for Firestore," never actually deleted. This was the
// actual cause of images vanishing moments after upload: the write goes out
// trimmed, Firestore echoes it straight back, and the echo used to win and
// overwrite the fuller local copy this very save had just produced.
function restoreLocallyKeptImages(remote, local) {
  if (!local) return remote;
  let patched = remote;
  if (remote.screencapsTooLargeForSync) {
    // Rebuild against remote.screencapDriveIds — the authoritative "what
    // should exist now" list, which shrinks the moment an image is deleted
    // on any device. Only reuse this device's cached bytes wholesale when
    // they cover every remote drive id (fast path, no gaps); otherwise
    // leave the Drive-backed portion empty and let hydrateDriveImages()'s
    // existing re-fetch-everything-in-order logic rebuild it correctly —
    // safer than trying to patch in partial/possibly-misaligned bytes.
    // Any local image past this device's own screencapDriveIds list is a
    // genuinely new, not-yet-uploaded image and is kept regardless (same
    // as before).
    const remoteDriveIds = remote.screencapDriveIds || [];
    const localDriveIds = local.screencapDriveIds || [];
    const localCaps = local.screencaps || [];
    // #329 fix: rebuild positionally against every remote drive id
    // instead of gating on an all-or-nothing "is every remote id present
    // locally" check. That check only proved the id was *listed* locally,
    // not that real bytes were cached at that position -- so a single
    // stale/incomplete id used to null out this device's entire cached set,
    // and once a gap slipped in it got faithfully copied forward by this
    // same function on every later sync. A per-id gap here is fine: it's
    // left undefined and hydrateDriveImages() (now also per-slot aware)
    // re-fetches just that position.
    const rebuiltDriveBacked = remoteDriveIds.map((id) => {
      const li = localDriveIds.indexOf(id);
      return li > -1 ? localCaps[li] : undefined;
    });
    const pendingNew = localCaps.slice(localDriveIds.length);
    patched = { ...patched, screencaps: [...rebuiltDriveBacked, ...pendingNew] };
  }
  // Semi/uke/cover are single-image fields, so the same drive-id check just
  // means "only reuse the local cached bytes if they're still caching the
  // exact file remote currently points to" — otherwise a replaced (or
  // deleted, though that clears the TooLargeForSync flag itself) photo
  // could show this device's old cached copy instead of the current one.
  if (remote.ukePhotoTooLargeForSync && local.uke && local.uke.photo && remote.uke && local.uke.photoDriveId === remote.uke.photoDriveId) {
    patched = { ...patched, uke: { ...patched.uke, photo: local.uke.photo } };
  }
  if (remote.semiPhotoTooLargeForSync && local.semi && local.semi.photo && remote.semi && local.semi.photoDriveId === remote.semi.photoDriveId) {
    patched = { ...patched, semi: { ...patched.semi, photo: local.semi.photo } };
  }
  if (remote.coverTooLargeForSync && local.coverUrl && local.coverUrl.startsWith('data:') && local.coverDriveId === remote.coverDriveId) {
    patched = { ...patched, coverUrl: local.coverUrl };
  }
  return patched;
}

/* ---------------------------------------------------------------------- */
/* Google Drive image storage                                             */
/* Images now live as real files in a dedicated "Yaoi Journal Images"     */
/* folder in the signed-in Google account's own Drive, instead of being   */
/* embedded as base64 inside Firestore documents. Entries/reactions keep  */
/* a small Drive file id instead of the raw image data — Firestore docs   */
/* stay tiny no matter how many photos an entry has, and there's no more  */
/* per-document size ceiling to silently run into.                       */
/*                                                                        */
/* Local IndexedDB still caches the actual image bytes (as data: URLs)    */
/* for instant, offline-friendly display — Drive is purely the transport  */
/* used to get an image from the device that uploaded it to any other     */
/* device signed into the same account (see hydrateDriveImages below).    */
/* ---------------------------------------------------------------------- */

function driveTokenValid() {
  return !!DRIVE_ACCESS_TOKEN && Date.now() < DRIVE_TOKEN_EXPIRES_AT;
}

// Wraps every Drive REST call. On an expired/missing token this flips
// DRIVE_NEEDS_RECONNECT (which shows a one-click "Reconnect Google Drive"
// banner) instead of failing in a way that looks like another lost upload.
async function driveFetch(url, options) {
  if (!driveTokenValid()) {
    DRIVE_NEEDS_RECONNECT = true;
    throw new Error('No valid Google Drive access token — reconnect required.');
  }
  const resp = await fetch(url, {
    ...options,
    headers: { ...((options && options.headers) || {}), Authorization: `Bearer ${DRIVE_ACCESS_TOKEN}` }
  });
  if (resp.status === 401) {
    DRIVE_NEEDS_RECONNECT = true;
    throw new Error('Google Drive access expired — reconnect required.');
  }
  return resp;
}

function dataUrlToBlob(dataUrl) {
  const [meta, base64] = dataUrl.split(',');
  const mime = (meta.match(/data:(.*?);base64/) || [])[1] || 'image/jpeg';
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// Finds (or creates, the very first time) a named Drive folder, optionally
// nested under a parent folder id. Two layers of protection against ever
// creating duplicates:
//   1. An in-flight promise cache keyed by (parent, name) — if two uploads
//      fire close together (e.g. cover + semi + uke edited in quick
//      succession, or a multi-image attach), the second call reuses the
//      first call's in-progress search-or-create instead of starting its
//      own, which is what used to spawn a fresh duplicate folder on every
//      near-simultaneous upload (root cause of the ~11 duplicate "Yaoi
//      Journal Images" folders from before this fix).
//   2. Once resolved, the folder id is cached in IndexedDB (so future
//      sessions on this device skip the search entirely) AND mirrored to
//      the Firestore meta doc (so other devices adopt the same canonical
//      folder instead of each independently searching/creating their own).
const DRIVE_FOLDER_LOCKS = new Map();
async function findOrCreateDriveFolder(name, parentId) {
  const cacheKey = 'driveFolder:' + (parentId || 'root') + ':' + name;
  if (DRIVE_FOLDER_LOCKS.has(cacheKey)) return DRIVE_FOLDER_LOCKS.get(cacheKey);
  const p = (async () => {
    const cached = await idbGet(STORE_META, cacheKey);
    if (cached && cached.value) return cached.value;
    const parentClause = parentId ? ` and '${parentId}' in parents` : '';
    const q = encodeURIComponent(`name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`);
    const searchResp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,createdTime)&orderBy=createdTime`);
    const searchData = await searchResp.json();
    let id;
    if (searchData.files && searchData.files.length) {
      id = searchData.files[0].id;
    } else {
      const metadata = { name, mimeType: 'application/vnd.google-apps.folder' };
      if (parentId) metadata.parents = [parentId];
      const createResp = await driveFetch('https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(metadata)
      });
      const createData = await createResp.json();
      if (!createData.id) throw new Error(`Could not create Drive folder "${name}": ` + JSON.stringify(createData));
      id = createData.id;
    }
    await idbPut(STORE_META, { key: cacheKey, value: id });
    pushMetaField(cacheKey, id);
    return id;
  })();
  DRIVE_FOLDER_LOCKS.set(cacheKey, p);
  try {
    return await p;
  } finally {
    DRIVE_FOLDER_LOCKS.delete(cacheKey);
  }
}
async function ensureDriveRootFolder() {
  return findOrCreateDriveFolder(DRIVE_ROOT_FOLDER_NAME, null);
}
async function ensureDriveImagesFolder() {
  const root = await ensureDriveRootFolder();
  const id = await findOrCreateDriveFolder(DRIVE_IMAGES_SUBFOLDER_NAME, root);
  DRIVE_FOLDER_ID = id; // keep legacy var in sync for any code still reading it directly
  return id;
}
async function ensureDriveReactionsFolder() {
  const root = await ensureDriveRootFolder();
  return findOrCreateDriveFolder(DRIVE_REACTIONS_SUBFOLDER_NAME, root);
}
async function ensureDriveHFolder() {
  const root = await ensureDriveRootFolder();
  return findOrCreateDriveFolder(DRIVE_H_SUBFOLDER_NAME, root);
}
// Legacy name, kept because a few call sites still reference it — resolves
// to the new "Yaoi Journal/Images" subfolder.
async function ensureDriveFolder() {
  return ensureDriveImagesFolder();
}

// Uploads a base64 data: URL image into the app's Drive folder (simple
// multipart upload) and returns the new file's id. `kind` picks which
// subfolder it lands in: 'reaction' -> Yaoi Journal/Reactions, 'h' -> Yaoi
// Journal/H, anything else -> Yaoi Journal/Images.
async function uploadToDrive(dataUrl, filename, kind) {
  const folderId = kind === 'reaction' ? await ensureDriveReactionsFolder()
    : kind === 'h' ? await ensureDriveHFolder()
    : await ensureDriveImagesFolder();
  const blob = dataUrlToBlob(dataUrl);
  const metadata = { name: filename, parents: [folderId] };
  const boundary = 'yaoi_journal_' + Math.random().toString(36).slice(2);
  const encoder = new TextEncoder();
  const preamble = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${blob.type}\r\n\r\n`
  );
  const closing = encoder.encode(`\r\n--${boundary}--`);
  const arrayBuf = await blob.arrayBuffer();
  const body = new Blob([preamble, arrayBuf, closing]);
  const resp = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  const data = await resp.json();
  if (!data.id) throw new Error('Drive upload did not return a file id: ' + JSON.stringify(data));
  return data.id;
}

// Fetches an image's bytes back from Drive as a data: URL — same format
// every existing render function already expects for images.
async function downloadFromDrive(fileId) {
  const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
  // fetch() only rejects on a network failure, not on a 4xx/5xx response —
  // without this check, a "file not found" (e.g. an orphaned reference from
  // before the account migration) would let the JSON error body through as
  // if it were the actual image, get base64-encoded, and get saved as a
  // permanently "successful" dataUrl full of garbage — exactly what
  // happened to 21 NSFW uploads (see repairCorruptedHDataUrls()). Throwing
  // here instead lets every caller's existing try/catch treat it as the
  // failed download it actually is.
  if (!resp.ok) throw new Error(`Drive download failed (${resp.status}) for file ${fileId}`);
  const blob = await resp.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function deleteFromDrive(fileId) {
  if (!fileId) return;
  driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, { method: 'DELETE' }).catch((err) => console.error('Drive delete failed:', err));
}

/* ---------------------------------------------------------------------- */
/* One-time Drive folder consolidation                                    */
/* Before the folder-race fix above, ensureDriveFolder() could spawn a new */
/* "Yaoi Journal Images" folder every time two uploads landed close        */
/* together, leaving a dozen-plus near-identical folders in her Drive with */
/* the images scattered across them (which is also why different devices   */
/* could see slightly different image counts — they weren't all reading    */
/* from the same folder). This walks every folder with that legacy name,   */
/* moves its files into the new Yaoi Journal/Images or Yaoi Journal/       */
/* Reactions subfolder (routed by filename prefix), then deletes the now-  */
/* empty duplicate. File IDs never change when a file is moved, so nothing */
/* in Firestore/IndexedDB needs to be touched — existing coverDriveId/     */
/* driveId references keep working exactly as before.                     */
/* ---------------------------------------------------------------------- */
let DRIVE_CONSOLIDATE = { running: false, summary: null };

async function findAllFoldersNamed(name, parentId) {
  const parentClause = parentId ? ` and '${parentId}' in parents` : '';
  const q = encodeURIComponent(`name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`);
  const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,createdTime)&orderBy=createdTime&pageSize=1000`);
  const data = await resp.json();
  return data.files || [];
}

async function listFilesInFolder(folderId) {
  let files = [];
  let pageToken = null;
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=nextPageToken,files(id,name,mimeType)&pageSize=1000${pageToken ? '&pageToken=' + pageToken : ''}`;
    const resp = await driveFetch(url);
    const data = await resp.json();
    files = files.concat(data.files || []);
    pageToken = data.nextPageToken || null;
  } while (pageToken);
  return files;
}

async function moveDriveFile(fileId, newParentId, oldParentId) {
  return driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?addParents=${newParentId}&removeParents=${oldParentId}&fields=id,parents`, { method: 'PATCH' });
}

async function deleteDriveFolder(folderId) {
  return driveFetch(`https://www.googleapis.com/drive/v3/files/${folderId}`, { method: 'DELETE' });
}

async function consolidateDriveFolders() {
  if (DRIVE_CONSOLIDATE.running) return;
  if (!driveTokenValid()) { showToast('Reconnect Google Drive first, then try this again.'); return; }
  DRIVE_CONSOLIDATE.running = true;
  DRIVE_CONSOLIDATE.summary = null;
  if (STATE.view === 'database') render();
  let movedImages = 0, movedReactions = 0, foldersRemoved = 0, failures = 0;
  try {
    const imagesFolderId = await ensureDriveImagesFolder();
    const reactionsFolderId = await ensureDriveReactionsFolder();
    const root = await ensureDriveRootFolder();

    // Legacy flat "Yaoi Journal Images" folders from before the hierarchy existed.
    const legacyFolders = await findAllFoldersNamed(DRIVE_FOLDER_NAME, null);
    // Any duplicate copies of the new subfolders themselves (e.g. created on
    // another device before this fix reached it).
    const dupImageFolders = (await findAllFoldersNamed(DRIVE_IMAGES_SUBFOLDER_NAME, root)).filter((f) => f.id !== imagesFolderId);
    const dupReactionFolders = (await findAllFoldersNamed(DRIVE_REACTIONS_SUBFOLDER_NAME, root)).filter((f) => f.id !== reactionsFolderId);

    const jobs = [
      ...legacyFolders.map((f) => ({ folder: f, defaultDest: 'auto' })),
      ...dupImageFolders.map((f) => ({ folder: f, defaultDest: 'images' })),
      ...dupReactionFolders.map((f) => ({ folder: f, defaultDest: 'reactions' })),
    ];

    for (const job of jobs) {
      const files = await listFilesInFolder(job.folder.id);
      for (const f of files) {
        if (f.mimeType === 'application/vnd.google-apps.folder') continue;
        const isReaction = job.defaultDest === 'reactions' || (job.defaultDest === 'auto' && /^reaction-/.test(f.name));
        const dest = isReaction ? reactionsFolderId : imagesFolderId;
        try {
          await moveDriveFile(f.id, dest, job.folder.id);
          if (isReaction) movedReactions++; else movedImages++;
        } catch (err) {
          console.error('Failed to move file during Drive consolidation:', f.name, err);
          failures++;
        }
      }
      try {
        await deleteDriveFolder(job.folder.id);
        foldersRemoved++;
      } catch (err) {
        console.error('Failed to delete empty duplicate Drive folder:', job.folder.id, err);
      }
    }
    DRIVE_CONSOLIDATE.summary = { movedImages, movedReactions, foldersRemoved, failures, scanned: jobs.length };
    showToast(jobs.length
      ? `Consolidated ${foldersRemoved} duplicate folder(s) — moved ${movedImages} image${movedImages === 1 ? '' : 's'} and ${movedReactions} reaction${movedReactions === 1 ? '' : 's'} into Yaoi Journal/Images and Yaoi Journal/Reactions.${failures ? ` (${failures} file(s) failed to move — safe to run again.)` : ''}`
      : 'No duplicate folders found — your Drive is already consolidated.');
  } catch (err) {
    console.error('Drive folder consolidation failed:', err);
    showToast('Consolidation failed: ' + (err && err.message || 'unknown error') + ' — safe to try again.');
  } finally {
    DRIVE_CONSOLIDATE.running = false;
    if (STATE.view === 'database') render();
  }
}

// Best-effort wrapper for upload call sites: the image is already cached
// locally and displaying fine regardless of whether this succeeds, so a
// Drive failure here should never block or fail the save — it just means
// this particular image stays local-only until the next successful upload
// or reconnect, same as the existing "too large to sync" case.
async function tryUploadImageToDrive(dataUrl, filename, kind) {
  try {
    return await uploadToDrive(dataUrl, filename, kind);
  } catch (err) {
    console.error('Drive image upload failed:', err);
    if (DRIVE_NEEDS_RECONNECT) showToast('Google Drive needs reconnecting — this image is saved on this device only for now.');
    return null;
  }
}

// Called whenever a remote-sourced entry is accepted (boot sync or the live
// listener) — if it references Drive files this device doesn't have a local
// copy of yet (e.g. uploaded from her phone, this is the desktop seeing it
// for the first time), fetch them from Drive and patch the LOCAL copy only.
// Every existing render path already expects e.coverUrl/screencaps/photo to
// just be data: URLs, so this is the only place that needs to know Drive
// exists — nothing else has to change.
async function hydrateDriveImages(entry) {
  if (!entry) return;
  // #445: every other Drive-hydration loop in this file (hydrateMissingEntryImages,
  // the reactions/H-image hydrators, etc.) checks driveTokenValid() before doing
  // any work -- but THIS function, which is the one called directly on every
  // single render() of a detail page (and on sync/patch), never did. Once the
  // Drive token goes stale, this was reattempting the cover + semi + uke photo +
  // every missing screencap for the open entry, sequentially, on every re-render
  // -- which is exactly what was flooding the console with repeated "No valid
  // Google Drive access token" errors and causing the "lag when clicking on a
  // different menu item" (each click re-renders, each re-render re-ran this
  // whole doomed-to-fail loop). Bailing out immediately once the token's already
  // known bad -- same guard the other hydrators use -- stops the storm; it
  // starts hydrating again on its own the moment she reconnects Drive, since
  // driveTokenValid() goes back to true then.
  if (!driveTokenValid()) { DRIVE_NEEDS_RECONNECT = true; return; }
  const jobs = [];
  if (entry.coverDriveId && !entry.coverUrl) {
    jobs.push(downloadFromDrive(entry.coverDriveId).then((url) => { entry.coverUrl = url; }).catch((err) => console.error('Cover hydrate failed:', err)));
  }
  if (entry.semi && entry.semi.photoDriveId && !entry.semi.photo) {
    jobs.push(downloadFromDrive(entry.semi.photoDriveId).then((url) => { entry.semi.photo = url; }).catch((err) => console.error('Semi photo hydrate failed:', err)));
  }
  if (entry.uke && entry.uke.photoDriveId && !entry.uke.photo) {
    jobs.push(downloadFromDrive(entry.uke.photoDriveId).then((url) => { entry.uke.photo = url; }).catch((err) => console.error('Uke photo hydrate failed:', err)));
  }
  // #329 fix: gate on per-slot validity (not just array length) and
  // re-fetch only the missing slots, writing results back to the SAME
  // index instead of pushing into a separate array -- the old version
  // discarded good images on partial failure and could misalign a
  // download failure into the wrong slot.
  const screencapsNeedWork = entry.screencapDriveIds && entry.screencapDriveIds.length &&
    (!entry.screencaps || entry.screencaps.length < entry.screencapDriveIds.length ||
     entry.screencapDriveIds.some((_, i) => !entry.screencaps[i]));
  if (screencapsNeedWork) {
    jobs.push((async () => {
      const caps = entry.screencaps ? entry.screencaps.slice() : [];
      for (let i = 0; i < entry.screencapDriveIds.length; i++) {
        if (caps[i]) continue;
        try { caps[i] = await downloadFromDrive(entry.screencapDriveIds[i]); } catch (err) { console.error('Screencap hydrate failed:', err); }
      }
      entry.screencaps = caps;
    })());
  }
  if (!jobs.length) return;
  await Promise.all(jobs);
  await idbPut(STORE_ENTRIES, entry);
  const idx = ALL_ENTRIES.findIndex((e) => e.id === entry.id);
  if (idx > -1) ALL_ENTRIES[idx] = entry;
  if (STATE.view === 'detail' && STATE.entryId === entry.id) render();
}

// hydrateDriveImages() above only ever ran for ONE entry at a time — the one
// you happened to open on the detail page, or whichever the live Firestore
// listener just touched. A device that's mostly used for browsing (e.g. a
// phone that never has every single entry individually opened) could go
// indefinitely without ever hydrating most images locally — and since
// allAppImages() used to only count images with a dataUrl already present,
// that showed up as "why does my phone only have 127 images when desktop has
// 190" (root cause: it's not that the images don't exist on the phone's
// account, it's that most were never downloaded to that device yet, and
// nothing was proactively fetching them). This walks every entry still
// missing a cover/semi/uke/screencap image it has a Drive id for and
// hydrates it, same retry-on-tab-open/reconnect pattern as
// hydrateMissingReactions()/hydrateMissingHImages().
let ENTRY_IMAGE_HYDRATE_BUSY = false;
function entryNeedsImageHydration(e) {
  return !!(
    (e.coverDriveId && !e.coverUrl) ||
    (e.semi && e.semi.photoDriveId && !e.semi.photo) ||
    (e.uke && e.uke.photoDriveId && !e.uke.photo) ||
    // #329 fix: length-only comparison used to miss the case where
    // screencaps is the RIGHT length but contains empty/null slots (e.g.
    // from a screencapDriveIds/screencaps population race during
    // upload/sync) -- those entries never got flagged as needing
    // hydration, so the placeholders stuck around forever.
    (e.screencapDriveIds && e.screencapDriveIds.length && (!e.screencaps || e.screencaps.length < e.screencapDriveIds.length || e.screencapDriveIds.some((_, i) => !e.screencaps[i])))
  );
}
async function hydrateMissingEntryImages() {
  if (ENTRY_IMAGE_HYDRATE_BUSY) return;
  const missing = ALL_ENTRIES.filter(entryNeedsImageHydration);
  if (!missing.length) return;
  // There's real work waiting but no valid token to fetch it with — surface
  // the reconnect banner instead of bailing silently. Previously this guard
  // returned before ever setting DRIVE_NEEDS_RECONNECT, so a placeholder
  // could sit stuck with no visible explanation of why.
  if (!driveTokenValid()) { DRIVE_NEEDS_RECONNECT = true; return; }
  ENTRY_IMAGE_HYDRATE_BUSY = true;
  let lastRender = 0;
  for (const e of missing) {
    if (!driveTokenValid()) break; // token expired mid-run — stop rather than fail through the rest one by one
    try {
      await hydrateDriveImages(e);
    } catch (err) {
      console.error('Entry image hydrate failed:', err);
    }
    // #326: this used to only re-render on the reactions view, but this
    // function hydrates ENTRY images (screencaps/cover/semi/uke) -- the ones
    // shown in the Images gallery and on individual detail pages, not
    // reactions. That meant a hydrated image would download and save to
    // IndexedDB correctly, but the Images tab kept showing its stale
    // hourglass placeholder indefinitely since nothing ever told it to
    // redraw. Re-render on every screen that can actually show these images.
    if (['images', 'reactions', 'h', 'detail'].includes(STATE.view) && Date.now() - lastRender > 400) {
      renderOrDefer();
      lastRender = Date.now();
    }
  }
  if (['images', 'reactions', 'h', 'detail'].includes(STATE.view)) renderOrDefer();
  ENTRY_IMAGE_HYDRATE_BUSY = false;
}

// Same idea as hydrateDriveImages, for the standalone reactions/meme library.
async function hydrateDriveReaction(reaction) {
  if (!reaction || !reaction.driveId || reaction.dataUrl) return;
  try {
    reaction.dataUrl = await downloadFromDrive(reaction.driveId);
    await idbPut(STORE_REACTIONS, reaction);
    const idx = ALL_REACTIONS.findIndex((r) => r.id === reaction.id);
    if (idx > -1) ALL_REACTIONS[idx] = reaction;
    if (['reactions', 'meme'].includes(STATE.view)) render();
  } catch (err) {
    console.error('Reaction hydrate failed:', err);
  }
}

// hydrateDriveReaction() above only ever used to get called once, during
// syncReactionsWithFirestore()'s boot-time merge, for reactions that were
// brand new to this device that boot. If the Drive token wasn't valid yet at
// that exact moment (e.g. a fresh sign-in on a device that hasn't tapped
// Reconnect yet — very much the normal state right after the mobile
// sign-in fix), every one of those downloads failed silently and, unlike
// entries (which get a retry via the live Firestore listener AND every
// future boot's merge), reactions had no other path that would ever try
// again — once a reaction was in local IndexedDB with dataUrl still null,
// it stayed a permanently-broken "?" thumbnail. This is the actual retry
// path: scans for anything still missing its image and Drive is reachable,
// and is called from navigate() whenever the Reactions tab is opened, and
// right after a successful Reconnect, instead of only once at boot.
let REACTION_HYDRATE_BUSY = false;
async function hydrateMissingReactions() {
  if (REACTION_HYDRATE_BUSY) return;
  const missing = ALL_REACTIONS.filter((r) => r.driveId && !r.dataUrl);
  if (!missing.length) return;
  if (!driveTokenValid()) { DRIVE_NEEDS_RECONNECT = true; return; }
  REACTION_HYDRATE_BUSY = true;
  let lastRender = 0;
  for (const r of missing) {
    if (!driveTokenValid()) break; // token expired mid-run — stop rather than fail through the rest one by one
    try {
      r.dataUrl = await downloadFromDrive(r.driveId);
      await idbPut(STORE_REACTIONS, r);
      const idx = ALL_REACTIONS.findIndex((x) => x.id === r.id);
      if (idx > -1) ALL_REACTIONS[idx] = r;
    } catch (err) {
      console.error('Reaction hydrate failed:', err);
    }
    if (STATE.view === 'meme' && Date.now() - lastRender > 400) {
      renderMemeLibraryInPlace();
      lastRender = Date.now();
    }
  }
  if (STATE.view === 'meme') renderMemeLibraryInPlace();
  REACTION_HYDRATE_BUSY = false;
}

// Runs once right after sign-in. If this account has never synced before
// (no entries in Firestore yet), push everything currently on this device
// up as the starting point. Otherwise merge: newest updatedAt wins per
// entry, id-by-id, and any local-only or remote-only entries get copied
// over so nothing is ever silently dropped.
async function syncWithFirestore(user) {
  const col = fbStore.collection('users').doc(user.uid).collection('entries');
  // Force a real server read here, not Firestore's own (multi-tab) local
  // cache. This runs once at boot and its result decides which side "wins"
  // per entry — if it silently served a stale cached snapshot instead of
  // what the server actually has, a genuinely newer edit from another
  // device/tab could look older than it is and get skipped, which is
  // exactly the kind of "sometimes it remembers, sometimes it doesn't"
  // behavior that's been reported. Falls back to the default (cache-or-
  // server) read if the device is genuinely offline.
  const snap = await col.get({ source: 'server' }).catch(() => col.get());

  if (snap.empty) {
    if (ALL_ENTRIES.length) await firestoreBulkWrite(col, ALL_ENTRIES);
    return;
  }

  const remoteEntries = snap.docs.map((d) => normalizeEntry(d.data()));
  const localById = new Map(ALL_ENTRIES.map((e) => [e.id, e]));
  const merged = [];
  const toLocal = [];
  const toRemote = [];

  remoteEntries.forEach((re) => {
    const le = localById.get(re.id);
    if (!le) {
      if (DELETED_ENTRY_IDS.has(re.id)) {
        // Deleted locally (e.g. duplicate merge) but the Firestore delete
        // never actually landed — retry it instead of resurrecting the entry.
        deleteEntryFromFirestore(re.id);
        return;
      }
      merged.push(re);
      toLocal.push(re);
    } else {
      const rt = new Date(re.updatedAt || 0).getTime();
      const lt = new Date(le.updatedAt || 0).getTime();
      if (rt > lt) {
        const patched = restoreLocallyKeptImages(re, le);
        merged.push(patched); toLocal.push(patched);
      }
      else { merged.push(le); if (lt > rt) toRemote.push(le); }
    }
    localById.delete(re.id);
  });
  // Anything left in localById exists only on this device (not present in
  // the remote snapshot at all) — normally that means it's new local data
  // to push up. BUT it can also mean this device just has a stale cached
  // copy of something that was deleted elsewhere (e.g. merged away as a
  // duplicate on another device before this one ever synced back). Without
  // this check, that stale local copy gets silently resurrected in
  // Firestore with its old pre-merge data — this was the actual cause of
  // "merged" duplicates reappearing with old notes on a second device.
  const toDeleteLocally = [];
  localById.forEach((le) => {
    if (DELETED_ENTRY_IDS.has(le.id)) { toDeleteLocally.push(le.id); return; }
    merged.push(le);
    toRemote.push(le);
  });

  if (toLocal.length) await idbBulkPut(STORE_ENTRIES, toLocal);
  if (toRemote.length) await firestoreBulkWrite(col, toRemote);
  if (toDeleteLocally.length) {
    await Promise.all(toDeleteLocally.map((id) => idbDelete(STORE_ENTRIES, id).catch(() => {})));
  }
  ALL_ENTRIES = merged;
  // Fire-and-forget: pull actual image bytes down from Drive for anything
  // that arrived from another device with a Drive id but no local copy yet.
  // Not awaited so a big first sync doesn't block the whole app on however
  // many images need fetching — each one patches itself in and re-renders
  // if it's the entry currently on screen.
  toLocal.forEach((e) => { hydrateDriveImages(e).catch(() => {}); });
}

async function firestoreBulkWrite(col, entries) {
  const CHUNK = 400; // stay under Firestore's 500-writes-per-batch limit
  for (let i = 0; i < entries.length; i += CHUNK) {
    const batch = fbStore.batch();
    entries.slice(i, i + CHUNK).forEach((e) => {
      const { safe } = firestoreSafeEntry(e);
      if (safe) batch.set(col.doc(e.id), safe);
    });
    await batch.commit();
  }
}

// Live cross-device updates: if she edits on her phone while the desktop
// tab is open, this picks up the change without a manual refresh. The
// very first snapshot right after subscribing just echoes what
// syncWithFirestore() already merged, so it's skipped to avoid redundant
// work and a spurious re-render.
function startFirestoreListener(user) {
  if (FIRESTORE_UNSUB) { FIRESTORE_UNSUB(); FIRESTORE_UNSUB = null; }
  const col = fbStore.collection('users').doc(user.uid).collection('entries');
  let skippedFirst = false;
  FIRESTORE_UNSUB = col.onSnapshot((snap) => {
    if (!skippedFirst) { skippedFirst = true; return; }
    let changed = false;
    snap.docChanges().forEach((change) => {
      const data = normalizeEntry(change.doc.data());
      if (change.type === 'removed') {
        if (ALL_ENTRIES.some((e) => e.id === data.id)) {
          // #329: only honor this as a real deletion if THIS device already
          // knows it was deleted on purpose (DELETED_ENTRY_IDS is written by
          // deleteEntry() before it ever touches Firestore, see
          // recordDeletedEntryId). Every real in-app delete path goes
          // through deleteEntry(), so a 'removed' event with no matching
          // tombstone means the Firestore doc vanished some other way (a
          // script touching the database directly, a bug elsewhere, bad
          // manual cleanup) -- not something the user did here. Blindly
          // mirroring that removal would silently wipe the last surviving
          // copy of the entry on every open device. Instead, treat it as
          // suspicious and push the local copy straight back up so the two
          // stay in sync rather than losing data.
          if (DELETED_ENTRY_IDS.has(data.id)) {
            ALL_ENTRIES = ALL_ENTRIES.filter((e) => e.id !== data.id);
            idbDelete(STORE_ENTRIES, data.id).catch(() => {});
            changed = true;
          } else {
            const local = ALL_ENTRIES.find((e) => e.id === data.id);
            console.warn('Entry removed from Firestore with no matching local tombstone -- restoring from local copy:', data.id, local && local.title);
            if (local) pushEntryToFirestore(local);
          }
        }
        return;
      }
      const idx = ALL_ENTRIES.findIndex((e) => e.id === data.id);
      const local = idx > -1 ? ALL_ENTRIES[idx] : null;
      const rt = new Date(data.updatedAt || 0).getTime();
      const lt = local ? new Date(local.updatedAt || 0).getTime() : -1;
      if (rt >= lt) {
        // Patch back in any images this device already has that the
        // incoming doc is only missing because it got trimmed for size —
        // otherwise this listener firing on the echo of this device's OWN
        // upload (rt === lt, since it's the same save) would immediately
        // blank the image right back out of local storage.
        const patched = restoreLocallyKeptImages(data, local);
        if (idx > -1) ALL_ENTRIES[idx] = patched; else ALL_ENTRIES.push(patched);
        idbPut(STORE_ENTRIES, patched).catch(() => {});
        hydrateDriveImages(patched).catch(() => {});
        changed = true;
      }
    });
    if (changed && ['home', 'detail', 'tagEntries', 'tags', 'database'].includes(STATE.view)) { if (shouldDeferBackgroundRender()) RENDER_DEFERRED = true; else render(); }
  }, (err) => console.error('Firestore listener error:', err));
}

// Reactions used to only ever sync at boot (syncReactionsWithFirestore()),
// with no live listener at all — unlike entries, which get updates from
// another device without needing a reload. That's exactly why a reaction
// added on the phone never showed up on the already-open desktop tab: there
// was nothing telling desktop anything had changed until its next full
// reload. This mirrors startFirestoreListener() above for the reactions
// collection so new/edited/deleted reactions show up live everywhere.
function startReactionsFirestoreListener(user) {
  if (REACTIONS_FIRESTORE_UNSUB) { REACTIONS_FIRESTORE_UNSUB(); REACTIONS_FIRESTORE_UNSUB = null; }
  const col = fbStore.collection('users').doc(user.uid).collection('reactions');
  let skippedFirst = false;
  REACTIONS_FIRESTORE_UNSUB = col.onSnapshot((snap) => {
    if (!skippedFirst) { skippedFirst = true; return; }
    let changed = false;
    snap.docChanges().forEach((change) => {
      const data = change.doc.data();
      if (change.type === 'removed') {
        if (ALL_REACTIONS.some((r) => r.id === data.id)) {
          ALL_REACTIONS = ALL_REACTIONS.filter((r) => r.id !== data.id);
          idbDelete(STORE_REACTIONS, data.id).catch(() => {});
          changed = true;
        }
        return;
      }
      const idx = ALL_REACTIONS.findIndex((r) => r.id === data.id);
      const local = idx > -1 ? ALL_REACTIONS[idx] : null;
      const rt = new Date(data.updatedAt || data.createdAt || 0).getTime();
      const lt = local ? new Date(local.updatedAt || local.createdAt || 0).getTime() : -1;
      if (rt >= lt) {
        // Same reasoning as restoreLocallyKeptImages() for entries: the
        // incoming doc has dataUrl stripped once a driveId exists (see
        // reactionSafeForFirestore()), so keep this device's own copy of the
        // image bytes instead of blanking it back to "still downloading".
        const patched = { ...data };
        if (!patched.dataUrl && local && local.dataUrl) patched.dataUrl = local.dataUrl;
        if (idx > -1) ALL_REACTIONS[idx] = patched; else ALL_REACTIONS.push(patched);
        idbPut(STORE_REACTIONS, patched).catch(() => {});
        hydrateDriveReaction(patched).catch(() => {});
        changed = true;
      }
    });
    if (changed && ['reactions', 'meme'].includes(STATE.view)) render();
  }, (err) => console.error('Reactions listener error:', err));
}

/* ---------------------------------------------------------------------- */
/* Utilities                                                              */
/* ---------------------------------------------------------------------- */

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// The Notes field on the detail page used to be a plain <textarea> that
// auto-inserted a "› " bullet on every Enter press, with no way to turn
// that off or add real bold/italic/underline formatting. It's now a
// contenteditable rich-text box (bold/italic/underline/bullet-list toolbar,
// plain line breaks on Enter) — which means e.notes now stores HTML instead
// of plain text going forward. These two helpers keep everything reading
// that field working across BOTH eras of data: the ~1000+ existing entries
// whose notes are still plain text with literal "\n" line breaks, and any
// newly-edited entry whose notes are now real HTML.
// #413: strips the old "› " / "💦 " line-start bullet markers that the
// pre-rich-text-editor notes box used to auto-insert -- that method is
// obsolete now that there's a real bullet-list button in the notes
// toolbar, so this cleans up any still-baked-in markers wherever a line
// happens to start (right after the very beginning of the string, or
// right after a <br>/<div> line break), without touching the emoji if it
// shows up mid-sentence as part of what she actually typed.
function stripLegacyNoteBullets(html) {
  return html.replace(/(^|<br\s*\/?>|<div>)[ \t]*[💦›][ \t]*/giu, '$1');
}
function notesToEditorHtml(raw) {
  const s = raw || '';
  if (!s) return '';
  // Already rich-text HTML (has a formatting tag anywhere) — trust it as-is.
  // (.notes-editor has white-space:pre-wrap, so any stray literal "\n"
  // mixed in — e.g. from a merge separator — still renders as a line break
  // even though this branch skips the escape+<br> conversion below.)
  if (/<(b|strong|i|em|u|ul|ol|li|br|div)[\s>]/i.test(s)) return stripLegacyNoteBullets(s);
  // Legacy plain text — escape it and turn real line breaks into <br> so it
  // displays exactly as it used to, the first time it's opened in the new
  // editor.
  return stripLegacyNoteBullets(escapeHtml(s).replace(/\n/g, '<br>'));
}

// Plain-text rendering of notes (for the Possible-Duplicates comparison
// table and CSV export, where raw HTML tags would just be visual noise).
function notesToPlainText(raw) {
  const s = raw || '';
  if (!/<[a-z][\s\S]*>/i.test(s)) return s; // already plain text, nothing to strip
  const div = document.createElement('div');
  div.innerHTML = s.replace(/<\/(div|p)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<li>/gi, '• ');
  return (div.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

// #413: the old per-character semi/uke notes <textarea> (which used to
// auto-insert a "› "/💦 bullet on every Enter press) and its
// attachBulletTextarea() wiring are gone -- the single combined Notes
// rich-text box (#user-notes) replaced them, with a real bullet-list
// toolbar button instead of an auto-inserted glyph. See
// migrateCharNotesToCombined() above for the one-time data migration.

// Some author/artist fields came in as comma-joined names with no space
// after the comma (e.g. "Paengyibuhseot,Solanine") — a data artifact from
// the original import. This just fixes the display spacing; stored data is
// untouched.
function formatNames(s) {
  return String(s == null ? '' : s).replace(/,(?!\s)/g, ', ');
}

// Toasts used to auto-vanish after 2.2s with no way to dismiss them early or
// keep them up longer — too quick to actually read, per direct feedback.
// Now: stays up until the user taps OK (or 8s passes, as a safety net in
// case a toast fires while nothing's focused to click it, e.g. a background
// sync completing).
function showToast(msg) {
  const requiresClick = /error|fail|invalid|please|must not|must be|must have|cannot|can.t\b|couldn.t\b|unable|reconnect|too (big|large)|not found|not available|missing|warning|try again|network|blocked|hidden on purpose/i.test(msg);
  // Routine success confirmations (Deleted, Merged and deleted, Got it —
  // won't flag these again, tag/mood updates, etc.) are silent now -- she
  // asked to get rid of these since they interrupt fast, repetitive
  // workflows like bulk duplicate cleanup. Genuine errors/warnings still
  // show and still require a click to dismiss (see requiresClick above).
  // #327: "Attached" is brought back on request -- unlike Deleted/Merged/tag
  // updates (which just restate something already visible on screen), this
  // is the only signal she has that an attach actually stuck, since the
  // Images gallery doesn't otherwise change in an obvious way.
  const alwaysShow = /^Attached /i.test(msg);
  if (!requiresClick && !alwaysShow) return;
  const t = document.getElementById('toast');
  const msgEl = document.getElementById('toast-msg');
  if (msgEl) msgEl.textContent = msg; else t.textContent = msg;
  t.style.display = 'flex';
  clearTimeout(showToast._t);
}
function hideToast() {
  document.getElementById('toast').style.display = 'none';
  clearTimeout(showToast._t);
}
function confirmModal(msg, okLabel, cancelLabel) {
  return new Promise((resolve) => {
    const m = document.getElementById('confirm-modal');
    const msgEl = document.getElementById('confirm-msg');
    const okBtn = document.getElementById('confirm-ok');
    const cancelBtn = document.getElementById('confirm-cancel');
    msgEl.textContent = msg;
    okBtn.textContent = okLabel || 'OK';
    cancelBtn.textContent = cancelLabel || 'CANCEL';
    m.style.display = 'flex';
    const cleanup = (val) => {
      m.style.display = 'none';
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(val);
    };
    okBtn.onclick = () => cleanup(true);
    cancelBtn.onclick = () => cleanup(false);
  });
}

function uid(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function closeModal() {
  THEME_PICKER_BLOCKING = false;
  document.getElementById('overlay').classList.remove('open');
  document.getElementById('modal-sheet').innerHTML = '';
  if (window.__imgGalleryDirty) {
    window.__imgGalleryDirty = false;
    setTimeout(() => {
      const ov = document.getElementById('overlay');
      if (ov && ov.classList.contains('open')) return;
      if (STATE.view === 'reactions' || STATE.view === 'meme') render();
    }, 40);
  }
}

/* ---------------------------------------------------------------------- */
/* SFW/NSFW theme picker modal                                            */
/* Three ways this opens: (1) auto-forced once for a brand-new account —   */
/* no close button, backdrop click does nothing, has to pick one; (2) the  */
/* one-time "Choose your theme" button an existing pre-feature account     */
/* sees under Database > Synced Account — same picker, but closeable       */
/* since the button just stays there to try again; (3) the admin-only      */
/* read-only preview link — same picker again, but confirming never saves */
/* anything, it just closes so noondaeyoja can see exactly what a new      */
/* user sees without touching her own already-set theme.                  */
/* ---------------------------------------------------------------------- */
function themePickerModalHtml(opts) {
  const preview = !!(opts && opts.preview);
  const autoForced = !!(opts && opts.autoForced);
  return `
    <div class="modal-close-corner-wrap">
      ${!autoForced ? `<button class="modal-close-x" data-close-modal="1" title="Close">✕</button>` : ''}
      <h3>Choose your Theme</h3>
      <p style="font-size:12.5px;color:var(--text-dim);margin:0 0 14px;">${preview
        ? "Preview only — this is exactly what a new user sees. It won't change your own theme."
        : "This is a one-time choice for your account — it can't be changed later, so take a look at both before picking."}</p>
      <div class="theme-pick-card" data-theme-pick="sfw" id="theme-pick-sfw" style="border:2px solid transparent;border-radius:10px;padding:12px;cursor:pointer;background:rgba(255,255,255,0.03);margin-bottom:10px;">
        <div style="font-size:26px;">💕</div>
        <div style="font-weight:600;margin:6px 0 2px;">SFW Version</div>
        <div style="font-size:12px;color:var(--text-dim);">The clean version — no explicit content, no 18+ gallery. Just reading/watching tracking, ratings, and reactions.</div>
      </div>
      <div class="theme-pick-card" data-theme-pick="nsfw" id="theme-pick-nsfw" style="border:2px solid transparent;border-radius:10px;padding:12px;cursor:pointer;background:rgba(255,255,255,0.03);">
        <div style="font-size:26px;">💦</div>
        <div style="font-weight:600;margin:6px 0 2px;">NSFW Version</div>
        <div style="font-size:12px;color:var(--text-dim);">Everything unlocked — explicit tagging, the NSFW gallery, and every rating option.</div>
        <label style="display:flex;align-items:flex-start;gap:6px;margin-top:8px;font-size:12px;color:var(--text-dim);cursor:pointer;">
          <input type="checkbox" id="theme-age-confirm" style="margin-top:2px;">
          <span>I confirm I am 18 years of age or older.</span>
        </label>
      </div>
      <p style="font-size:10.5px;color:var(--text-dim);margin:12px 0 0;">This is a personal media-tracking tool — you're responsible for anything you upload to it.</p>
      <div class="modal-actions" style="margin-top:14px;">
        ${preview ? `<button class="btn-ghost" data-close-modal="1">Close preview</button>` : ''}
        <button class="btn-primary" id="theme-confirm-btn" disabled>Confirm</button>
      </div>
    </div>
  `;
}
function openThemePickerModal(opts) {
  opts = opts || {};
  THEME_PICKER_BLOCKING = !!opts.autoForced;
  openModal(themePickerModalHtml(opts), { centered: true });
  wireThemePickerModal(opts);
}
function wireThemePickerModal(opts) {
  opts = opts || {};
  let selected = null;
  const sfwCard = document.getElementById('theme-pick-sfw');
  const nsfwCard = document.getElementById('theme-pick-nsfw');
  const ageBox = document.getElementById('theme-age-confirm');
  const confirmBtn = document.getElementById('theme-confirm-btn');
  function refresh() {
    if (sfwCard) sfwCard.style.borderColor = selected === 'sfw' ? '#ff4fc3' : 'transparent';
    if (nsfwCard) nsfwCard.style.borderColor = selected === 'nsfw' ? '#ff4fc3' : 'transparent';
    const valid = selected === 'sfw' || (selected === 'nsfw' && ageBox && ageBox.checked);
    if (confirmBtn) confirmBtn.disabled = !valid;
  }
  if (sfwCard) sfwCard.onclick = () => { selected = 'sfw'; refresh(); };
  if (nsfwCard) nsfwCard.onclick = (ev) => { if (ev.target === ageBox) return; selected = 'nsfw'; refresh(); };
  if (ageBox) ageBox.onclick = (ev) => { ev.stopPropagation(); selected = 'nsfw'; refresh(); };
  if (confirmBtn) confirmBtn.onclick = async () => {
    if (!selected) return;
    if (opts.preview) { closeModal(); return; }
    await saveThemeMode(selected);
    closeModal();
    showToast(selected === 'sfw' ? '💕 SFW theme set' : '💦 NSFW theme set');
    render();
  };
}

// Admin-only static preview of the cyan/yellow cross-reference-style modal
// (see openCrossRefModal), so she can sanity-check the popup styling without
// needing an entry that's actually mid-review.
function previewCrossRefModalStyle() {
  openModal(`
    <div class="crossref-modal-title">Cross-Reference</div>
    <div class="crossref-modal-body">
      <div style="font-weight:800;margin-bottom:8px;">ENTER LINK</div>
      <input type="text" style="width:100%;box-sizing:border-box;padding:9px;border:2px solid var(--border);margin-bottom:16px;font-size:13px;" placeholder="https://..." readonly>
      <div style="text-align:center;">
        <button class="btn-primary" data-close-modal="1">OK</button>
      </div>
    </div>
  `);
}
function openModal(html, opts) {
  document.getElementById('modal-sheet').innerHTML = html;
  // Individual Images/Reactions/H file modals always want to open dead
  // center on screen (per her "core app setting" spec) rather than the
  // usual bottom-anchored sheet every other modal in the app uses — that
  // toggle lives on the overlay itself so it never leaks onto whatever
  // opens next.
  document.getElementById('overlay').classList.toggle('overlay-centered', !!(opts && opts.centered));
  document.getElementById('overlay').classList.add('open');
}

// Prev/next arrows for the individual Images/Reactions/H item modals — lets
// her step through the same set of items she was just browsing in the grid
// without closing the modal and tapping back in. `list` is the exact order
// the gallery grid was last rendered in (see IMAGES_NAV_LIST/MEME_NAV_LIST/
// H_NAV_LIST); `current` is this item's own id/dataUrl. Wraps around at
// either end so swiping/tapping never dead-ends. Returns nulls (no arrows)
// when there's nothing to step through — a single item, or a list this item
// isn't even part of (e.g. opened from the Possible Duplicates tab, which
// doesn't populate a nav list at all).
function mediaModalNavNeighbors(list, current) {
  if (!list || list.length < 2) return { prev: null, next: null };
  const idx = list.indexOf(current);
  if (idx === -1) return { prev: null, next: null };
  return {
    prev: list[(idx - 1 + list.length) % list.length],
    next: list[(idx + 1) % list.length],
  };
}
// #375: prev/next through whatever filtered/searched list the user was
// looking at on the homepage before opening this entry -- mirrors the exact
// "is a filter active" check renderHome() uses to decide between its
// sectioned view and the flat filtered grid, so the arrows only appear when
// there's an actual flat list to step through (not the default homepage).
// #447: this used to call filteredEntries() fresh on every single render,
// which re-ran the live filter against this entry's CURRENT data every
// time -- so changing something the active filter cares about (most
// commonly the shelf/status, when she's browsing a shelf-filtered list)
// made this entry fail its own filter the instant she saved, dropping it
// out of `list` and killing both arrows mid-browse. The list she's
// stepping through should be the snapshot from when she opened this entry
// off the homepage, not a live re-filter -- same idea as DETAIL_NAV_LIST
// above for the Missing Cover/Summary page. navigate() clears
// DETAIL_BROWSE_SNAPSHOT the moment she leaves the detail view, so the
// very next entry she opens from the homepage still gets a fresh list for
// whatever filter is active then.
let DETAIL_BROWSE_SNAPSHOT = null;
function detailBrowseNeighbors(id) {
  const activeFilter = STATE.shelf !== 'ALL' || STATE.tagFilters.length || STATE.search
    || STATE.smutFilter || STATE.qualityFilter || STATE.lolFilter || STATE.cryFilter
    || STATE.flagFilter || STATE.linkFilter || STATE.noLinkFilter || STATE.storyStatusFilter
    // #424: Favorites/On HD/NSFW/Artwork no longer have their own STATE
    // booleans -- they're playlistFilter picks now, already covered below.
    || STATE.playlistFilter
    // #434: Main Character/Main Lead filter boxes.
    || STATE.mcFlagFilter || STATE.mcPositionFilter || STATE.mcDynamicFilter || STATE.mcBodyTypeFilter
    || STATE.mlFlagFilter || STATE.mlPositionFilter || STATE.mlDynamicFilter || STATE.mlBodyTypeFilter;
  if (!activeFilter) return { prev: null, next: null };
  if (!DETAIL_BROWSE_SNAPSHOT) DETAIL_BROWSE_SNAPSHOT = filteredEntries().map((x) => x.id);
  return mediaModalNavNeighbors(DETAIL_BROWSE_SNAPSHOT, id);
}
// Builds the actual prev/next chevron buttons, keyed to whichever gallery's
// data-*-nav-prev/next attribute the global click handler listens for.
function mediaModalNavArrowsHtml(attrPrefix, prev, next) {
  return `
    ${prev ? `<button class="modal-nav-arrow modal-nav-prev" data-${attrPrefix}-nav-prev="${escapeHtml(prev)}" title="Previous">‹</button>` : ''}
    ${next ? `<button class="modal-nav-arrow modal-nav-next" data-${attrPrefix}-nav-next="${escapeHtml(next)}" title="Next">›</button>` : ''}
  `;
}
// Swipe-to-navigate on mobile, on top of the tap-target chevrons above —
// wired onto the media wrapper right after the modal's HTML lands in the
// DOM. A horizontal drag that's clearly more horizontal than vertical (so it
// doesn't fight a vertical scroll inside the modal) triggers prev/next.
function wireModalSwipeNav(onPrev, onNext) {
  const wrap = document.getElementById('modal-media-nav');
  if (!wrap) return;
  let startX = null, startY = null;
  wrap.addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1) { startX = null; return; }
    startX = ev.touches[0].clientX; startY = ev.touches[0].clientY;
  }, { passive: true });
  wrap.addEventListener('touchend', (ev) => {
    if (startX === null) return;
    const t = ev.changedTouches && ev.changedTouches[0];
    const dx = t ? t.clientX - startX : 0;
    const dy = t ? t.clientY - startY : 0;
    startX = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0 && onNext) onNext(); else if (dx > 0 && onPrev) onPrev();
    }
  });
}

// Images/Reactions/H all accept short video clips now, not just stills — this
// is the one check every thumbnail/modal render site uses to decide between
// an <img> and a <video> tag for a given dataUrl.
function isVideoUrl(dataUrl) {
  return typeof dataUrl === 'string' && dataUrl.startsWith('data:video/');
}

// The Crop button used to hide for every GIF/WebP unconditionally — the
// worry being that flattening an animated file down to a single cropped
// frame via canvas would silently kill the animation. But WebP in
// particular is a completely normal general-purpose *static* image format
// now (most "Save Image" downloads from modern sites come out as WebP,
// animated or not), so that blanket rule was blocking Crop on plain,
// non-animated pictures too — this is what she was hitting. This actually
// peeks at the file bytes to tell real animated files apart from static
// ones saved with a gif/webp extension, so Crop only stays hidden for
// files that would truly lose something.
function isAnimatedImageDataUrl(dataUrl) {
  try {
    const comma = dataUrl.indexOf(',');
    const bin = atob(dataUrl.slice(comma + 1));
    if (dataUrl.startsWith('data:image/gif')) {
      // Animated GIFs carry one Graphic Control Extension block (0x21 0xF9)
      // per frame; a static GIF has at most one.
      let count = 0;
      for (let i = 0; i < bin.length - 1; i++) {
        if (bin.charCodeAt(i) === 0x21 && bin.charCodeAt(i + 1) === 0xF9) {
          count++;
          if (count > 1) return true;
        }
      }
      return false;
    }
    // Animated WebP files are the only ones that contain an 'ANIM'/'ANMF'
    // RIFF chunk — plain VP8/VP8L/VP8X stills never do.
    return bin.includes('ANIM');
  } catch (err) {
    // Anything that fails to parse falls back to the old conservative
    // behavior (treat as animated) rather than risk flattening a real one.
    return true;
  }
}
// Shared gate the Crop button uses everywhere: hide it for videos, and for
// gif/webp files that are actually animated (see isAnimatedImageDataUrl).
function isCroppableDataUrl(dataUrl) {
  return !!dataUrl && !isVideoUrl(dataUrl) && !(/^data:image\/(gif|webp)/.test(dataUrl) && isAnimatedImageDataUrl(dataUrl));
}

// Lets her save an image/video straight from the individual gallery view to
// her phone's library — she wants the Images/Reactions/NSFW galleries to
// work as an actual browsable photo library on mobile, not just something
// she can look at inside the app. A plain <a download> click is the most
// reliable cross-browser way to do this from a data: URL: on Android Chrome
// it saves straight to Downloads; on iOS Safari it hands the file to the
// share sheet / Files app, from which "Save Image" / long-press works same
// as any other downloaded photo.
function downloadDataUrl(dataUrl, filename) {
  if (!dataUrl) return;
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename || 'yaoi-journal-image';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
// "data:image/jpeg;base64,..." -> "jpeg" — used to give downloaded files a
// real extension instead of a bare "yaoi-journal-image" with none.
function dataUrlExt(dataUrl) {
  const m = /^data:(?:image|video)\/([a-z0-9]+)/i.exec(String(dataUrl || ''));
  return m ? m[1].replace('jpeg', 'jpg') : 'jpg';
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Downscale an uploaded image before storing, so IndexedDB doesn't balloon.
function fileToCompressedDataUrl(file, maxDim = 900, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = reject;
    img.onload = () => {
      let { width, height } = img;
      if (width > height && width > maxDim) { height = Math.round(height * maxDim / width); width = maxDim; }
      else if (height > maxDim) { width = Math.round(width * maxDim / height); height = maxDim; }
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Same downscale as fileToCompressedDataUrl above, but starting from an
// already-stored data: URL instead of a fresh File — used by the Failed
// Uploads "Compress & Retry" flow to shrink a photo that was too big for
// Drive/Firestore the first time, without asking the user to re-pick the
// file from disk. Static images only; GIF/WebP/video call sites skip this
// entirely (see isVideoUrl/animated checks at each call site) since canvas
// re-encoding would flatten any animation.
function compressDataUrlHarder(dataUrl, maxDim = 800, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > height && width > maxDim) { height = Math.round(height * maxDim / width); width = maxDim; }
      else if (height > maxDim) { width = Math.round(width * maxDim / height); height = maxDim; }
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

// Shared by both the tap-to-pick file inputs AND the drag-and-drop zones
// below, so cover/semi/uke photo uploads only have one code path to keep in
// sync (compress → save locally → Drive upload in the background).
async function applyCoverFile(file) {
  if (!file) return;
  let dataUrl;
  try {
    dataUrl = await fileToCompressedDataUrl(file, 700);
  } catch (err) {
    showToast(`Couldn't read "${file.name}" — try saving it as a JPG or PNG and uploading again.`);
    return;
  }
  const e = getEntry(STATE.entryId);
  if (!e) return;
  e.coverUrl = dataUrl;
  // Once she's uploaded her own cover, it's hers to keep — a reference-site
  // match/re-match should never silently overwrite it again. This flag is
  // the only thing that gates the cover-overwrite in applySuggestedMatch(),
  // confirmReference(), and the bulk review queue below.
  e.coverIsUserUploaded = true;
  await saveEntry(e);
  showToast('Cover updated!');
  render();
  tryUploadImageToDrive(dataUrl, `${e.id}-cover.jpg`).then((fileId) => {
    if (!fileId) return;
    const fresh = getEntry(e.id);
    if (!fresh) return;
    fresh.coverDriveId = fileId;
    saveEntry(fresh);
  });
}
async function applyCharPhotoFile(who, file) {
  if (!file) return;
  let dataUrl;
  try {
    dataUrl = await fileToCompressedDataUrl(file, 500);
  } catch (err) {
    showToast(`Couldn't read "${file.name}" — try saving it as a JPG or PNG and uploading again.`);
    return;
  }
  const e = getEntry(STATE.entryId);
  if (!e) return;
  const prevPhoto = e[who].photo;
  const prevPhotoDriveId = e[who].photoDriveId;
  if (prevPhoto && prevPhoto !== dataUrl) {
    // Replacing a semi/uke photo used to just discard the old one outright.
    // Per her spec: (1) it should keep counting under Semi-only/Uke-only —
    // photoHistory tracks every photo ever uploaded to this box, checked
    // alongside the current one in allAppImages() — and (2) it should land
    // in this entry's own Images container instead of vanishing.
    e[who].photoHistory = e[who].photoHistory || [];
    if (!e[who].photoHistory.includes(prevPhoto)) e[who].photoHistory.push(prevPhoto);
    e.screencaps = e.screencaps || [];
    e.screencapDriveIds = e.screencapDriveIds || [];
    if (!e.screencaps.includes(prevPhoto)) {
      e.screencaps.push(prevPhoto);
      e.screencapDriveIds.push(prevPhotoDriveId || null);
    }
  }
  e[who].photo = dataUrl;
  e[who].photoDriveId = null;
  await saveEntry(e);
  render();
  tryUploadImageToDrive(dataUrl, `${e.id}-${who}-photo.jpg`).then((fileId) => {
    if (!fileId) return;
    const fresh = getEntry(e.id);
    if (!fresh) return;
    fresh[who].photoDriveId = fileId;
    saveEntry(fresh);
  });
}
// Adds one or more files to the current entry's Images container —
// shared by both the "Add photo(s)" file input and the whole-container
// drag-and-drop zone (see wireImageDropZone() below), so dropping files
// behaves identically to picking them from the file dialog.
async function applyScreencapFiles(fileList) {
  const e = getEntry(STATE.entryId);
  if (!e || !fileList || !fileList.length) return;
  e.screencaps = e.screencaps || [];
  e.screencapDriveIds = e.screencapDriveIds || [];
  const newDataUrls = [];
  const failedFiles298 = [];
  for (const file of fileList) {
    let dataUrl;
    try {
      dataUrl = await fileToCompressedDataUrl(file, 900);
    } catch (err) {
      failedFiles298.push(file.name);
      continue;
    }
    e.screencaps.push(dataUrl);
    newDataUrls.push(dataUrl);
  }
  if (failedFiles298.length) showToast(`Couldn't read ${failedFiles298.join(', ')} — try saving as JPG or PNG and re-uploading.`);
  if (!newDataUrls.length) return;
  await saveEntry(e);
  render();
  // Upload each new screencap to Drive in the background and append its id
  // once it resolves — order isn't guaranteed against further edits in the
  // meantime, so re-fetch the entry fresh before each append.
  newDataUrls.forEach((dataUrl, i) => {
    tryUploadImageToDrive(dataUrl, `${e.id}-screencap-${Date.now()}-${i}.jpg`).then((fileId) => {
      if (!fileId) return;
      const fresh = getEntry(e.id);
      if (!fresh) return;
      fresh.screencapDriveIds = fresh.screencapDriveIds || [];
      fresh.screencapDriveIds.push(fileId);
      saveEntry(fresh);
    });
  });
}
// Makes any element a drag-and-drop target for a single image file, with a
// `.drag-over` class toggled for visual feedback while a file is dragged
// over it. Previously the cover/semi/uke photo slots only accepted a tap
// that opened the native file picker — drag-and-drop is desktop-only by
// nature (there's no equivalent gesture on a touchscreen), so this is purely
// additive on top of the picker, not a replacement for it.
function wireImageDropZone(el, onFile) {
  let depth = 0;
  el.addEventListener('dragenter', (ev) => {
    ev.preventDefault();
    depth++;
    el.classList.add('drag-over');
  });
  el.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  });
  el.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) el.classList.remove('drag-over');
  });
  el.addEventListener('drop', (ev) => {
    ev.preventDefault();
    depth = 0;
    el.classList.remove('drag-over');
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (file && file.type.startsWith('image/')) onFile(file);
  });
}

// Same drag-over/drop plumbing as wireImageDropZone above, but accepts
// multiple files at once and both images and video (that dropzone is
// single-file/image-only, used for cover/char-photo slots where only one
// picture makes sense) — this is what the Images/Reactions/H gallery main
// areas use so a whole batch of dragged files uploads in one drop.
function wireMultiFileDropZone(el, onFiles) {
  let depth = 0;
  el.addEventListener('dragenter', (ev) => {
    ev.preventDefault();
    depth++;
    el.classList.add('drag-over');
  });
  el.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  });
  el.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) el.classList.remove('drag-over');
  });
  el.addEventListener('drop', (ev) => {
    ev.preventDefault();
    depth = 0;
    el.classList.remove('drag-over');
    const files = Array.from((ev.dataTransfer && ev.dataTransfer.files) || [])
      .filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/'));
    if (files.length) onFiles(files);
  });
}

function getProxyUrl() {
  return localStorage.getItem('yj_proxy_url') || '';
}
// Also mirrors to the Firestore meta doc so setting this once on desktop
// means mobile has it too, instead of asking for the same Apps Script URL
// on every device separately.
function setProxyUrl(url) {
  const trimmed = url.trim();
  localStorage.setItem('yj_proxy_url', trimmed);
  pushMetaField('proxyUrl', trimmed);
}

/* ---------------------------------------------------------------------- */
/* Router                                                                 */
/* ---------------------------------------------------------------------- */

// A real back-stack, not a hardcoded "Back always goes to X" per screen.
// Every navigate() call (except a back navigation itself) pushes whatever
// screen we're LEAVING onto this stack, so the "← Back" button can pop it
// and return to wherever the user actually came from — previously every
// back button had a fixed target view baked into its markup (e.g. detail's
// was always data-nav="home"), which looked "random" any time an entry was
// opened from somewhere other than the home grid (Tag Entries, Database's
// Review/Duplicates tools, etc.) since it always dumped you at Home instead.
let NAV_HISTORY = [];
// The stack lives in a plain JS variable, which is wiped by ANY full reload —
// including ones the user never asked for: the auto-updating service worker
// below forces window.location.reload() the instant a new deploy takes over
// (so pushes show up without manual steps), and iOS routinely kills/reloads
// a backgrounded PWA's whole JS context on its own. Either one mid-session
// used to dump the user back at Home with an empty stack, which looked like
// "the back button randomly goes to the homepage" even though the button
// itself was working fine — the state it depended on just hadn't survived.
// Persisting to sessionStorage on every navigation and rehydrating at boot
// means a reload resumes on the same screen with history intact.
const NAV_STATE_KEY = 'yj_nav_state_v1';
function persistNavState() {
  try {
    sessionStorage.setItem(NAV_STATE_KEY, JSON.stringify({ view: STATE.view, entryId: STATE.entryId, history: NAV_HISTORY }));
  } catch (err) { /* private-browsing or storage-full — non-fatal, just won't survive that one reload */ }
}
function restoreNavState() {
  try {
    const raw = sessionStorage.getItem(NAV_STATE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && typeof saved.view === 'string') {
      STATE.view = saved.view;
      STATE.entryId = saved.entryId || null;
    }
    if (saved && Array.isArray(saved.history)) NAV_HISTORY = saved.history;
  } catch (err) { /* corrupt/missing — just boots to Home like before */ }
}
function navigate(view, entryId, opts) {
  if (view === 'meme') view = 'reactions'; // Reactions merged into the Images gallery
  RENDER_DEFERRED = false;
  const isBack = !!(opts && opts.isBack);
  // A modal (e.g. the Suggested Match Review carousel) is a separate overlay
  // layer that sits on top of #view-root and was never being closed on
  // navigation — so switching views (or just typing in the search box, which
  // routes through here too) while a modal was open left it stuck on screen,
  // invisibly blocking every tap on whatever loaded underneath it. Closing
  // it here guarantees a fresh navigation never has a stale modal in the way.
  closeModal();
  if (!isBack && STATE.view !== view) {
    NAV_HISTORY.push({ view: STATE.view, entryId: STATE.entryId });
    if (NAV_HISTORY.length > 30) NAV_HISTORY.shift();
  }
  STATE.view = view;
  STATE.entryId = entryId || null;
  if (view === 'reactions') IMAGES_TAB = 'gallery'; // Images menu always opens on the Gallery tab
  DETAIL_EDIT_MODE = false;
  TAG_EDIT_MODE = false;
  OPEN_DROPDOWN_ID = null;
  TAG_ADD_AUTOFOCUS = false;
  // #472: landing on the Tags page should drop her straight into its
  // filter box, same as every other tag search bar.
  TAG_MGR_AUTOFOCUS = view === 'tags';
  // The side-arrow list only survives while moving between the Missing
  // cover/summary page and reads opened from it.
  if (view !== 'detail' && view !== 'missingInfo') DETAIL_NAV_LIST = null;
  // #447: leaving the detail view entirely drops the homepage-filter browse
  // snapshot too, so the next entry she opens from the homepage picks up
  // whatever filter is active THEN -- see detailBrowseNeighbors()'s comment.
  if (view !== 'detail') DETAIL_BROWSE_SNAPSHOT = null;
  window.scrollTo(0, 0);
  persistNavState();
  if (!(opts && opts.fromPop) && !isBack) {
    try {
      const st = history.state;
      const ns = { yj: 1, view: view, entryId: entryId || null };
      if (st && st.yj && st.view === ns.view && st.entryId === ns.entryId) history.replaceState(ns, '');
      else history.pushState(ns, '');
    } catch (err) {}
  }
  render();
  // Best-effort retries for Drive-backed images that may have missed their
  // only previous hydration attempt (e.g. this device's Drive token wasn't
  // valid yet the first time this entry/reaction synced down) — opening the
  // relevant screen is a natural, low-cost moment to try again.
  if (view === 'detail' && entryId) hydrateDriveImages(getEntry(entryId)).catch(() => {});
  if (view === 'meme') hydrateMissingReactions().catch(() => {});
  if (view === 'h') hydrateMissingHImages().catch(() => {});
  if (view === 'reactions') hydrateMissingEntryImages().catch(() => {});
}
// What every "← Back" button now calls, instead of a hardcoded data-nav
// target — pops the real previous screen off the stack. Falls back to Home
// if the stack is somehow empty (e.g. this screen was reached by a direct
// link/reload rather than by navigating within the app).
function navigateBack() {
  const prev = NAV_HISTORY.pop();
  if (prev) navigate(prev.view, prev.entryId, { isBack: true });
  else navigate('home');
}
// Browser/OS swipe back & forward: every in-app navigation pushes a history entry
// (see navigate()), so the native back/forward gesture walks the same screens.
try { history.replaceState({ yj: 1, view: STATE.view, entryId: STATE.entryId || null }, ''); } catch (err) {}
window.addEventListener('popstate', (ev) => {
  const s = ev.state;
  if (s && s.yj) navigate(s.view, s.entryId, { isBack: true, fromPop: true });
});

/* ---------------------------------------------------------------------- */
/* Auth screen — gates the whole app behind a signed-in Firebase account  */
/* so the same journal follows her across phone and desktop.              */
/* ---------------------------------------------------------------------- */

function renderAuthScreen() {
  return `
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-title">💜 Yaoi Journal</div>
        <div class="auth-sub">Sign in with Google to keep your journal — and your images, stored in your own Google Drive — in sync between your phone and desktop.</div>
        ${AUTH_ERROR ? `<div class="auth-error">${escapeHtml(AUTH_ERROR)}</div>` : ''}
        ${AUTH_BUSY ? `<button class="btn-primary auth-submit-btn" disabled>Please wait…</button>` : `
          <div id="gsi-button-container" style="display:flex;justify-content:center;margin-top:6px;min-height:44px;"></div>
          <div style="text-align:center;">
            <span data-google-signin-fallback="1" style="font-size:11.5px;color:var(--text-dim);text-decoration:underline;cursor:pointer;">Button not showing? Tap here</span>
          </div>
        `}
        <p style="font-size:11px;color:var(--text-dim);text-align:center;margin-top:12px;line-height:1.5;">
          You'll be asked to grant access to a private app folder in your Drive — this app can only see files it creates itself, nothing else in your Drive.
        </p>
      </div>
    </div>`;
}

function attachAuthHandlers() {
  const root = document.getElementById('view-root');
  const fallback = root.querySelector('[data-google-signin-fallback]');
  if (fallback) fallback.onclick = signInWithGoogle;
  if (!AUTH_BUSY) mountGisSignInButton();
}

// Renders Google's own "Sign in with Google" widget into #gsi-button-container.
// This is the fix for mobile/standalone-PWA sign-in stalling: it does NOT go
// through Firebase's signInWithPopup/signInWithRedirect at all (see the big
// comment above isStandalonePWA()/GOOGLE_OAUTH_CLIENT_ID for the underlying
// cross-origin-relay bug those depend on). Instead Google's own script talks
// directly to accounts.google.com and hands back an ID token via
// handleGisIdentityCredential(), which we exchange for a Firebase credential
// with signInWithCredential() — no popup window, no redirect navigation, no
// authDomain relay, so it isn't exposed to that failure mode on a standalone
// home-screen PWA the way signInWithRedirect was.
let GIS_IDENTITY_INITIALIZED = false;
function mountGisSignInButton(attempt) {
  attempt = attempt || 0;
  const container = document.getElementById('gsi-button-container');
  if (!container) return; // auth screen isn't mounted (e.g. already signed in)
  if (!window.google || !google.accounts || !google.accounts.id) {
    // GIS's script tag is `async defer`, so on a cold load it may not be
    // ready yet the first time the auth screen renders. Poll briefly rather
    // than giving up — the "Tap here" fallback link covers the case where it
    // never loads at all (e.g. blocked by a content blocker).
    if (attempt < 20) setTimeout(() => mountGisSignInButton(attempt + 1), 250);
    return;
  }
  if (!GIS_IDENTITY_INITIALIZED) {
    google.accounts.id.initialize({
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      callback: handleGisIdentityCredential,
      auto_select: false,
    });
    GIS_IDENTITY_INITIALIZED = true;
  }
  container.innerHTML = '';
  google.accounts.id.renderButton(container, {
    type: 'standard', theme: 'filled_blue', size: 'large', shape: 'pill',
    text: 'continue_with', logo_alignment: 'center', width: 280,
  });
}

async function handleGisIdentityCredential(response) {
  AUTH_BUSY = true; AUTH_ERROR = ''; render();
  try {
    const cred = firebase.auth.GoogleAuthProvider.credential(response.credential);
    await fbAuth.signInWithCredential(cred);
    // onAuthStateChanged (boot()) takes it from here and swaps off the auth
    // screen. While we're still close to this click/tap gesture, also try to
    // grab a Drive token — best effort, the Reconnect banner covers failure.
    try {
      const resp = await requestDriveToken(true);
      DRIVE_ACCESS_TOKEN = resp.access_token;
      DRIVE_TOKEN_EXPIRES_AT = Date.now() + (Number(resp.expires_in || 3300) * 1000) - 60000;
      DRIVE_NEEDS_RECONNECT = false;
    } catch (driveErr) {
      console.error('Initial Drive token request failed:', driveErr);
    }
  } catch (err) {
    AUTH_ERROR = authErrorMessage(err);
  } finally {
    AUTH_BUSY = false;
    render();
  }
}

// Installed/home-screen PWAs (especially iOS Safari "Add to Home Screen" and
// most Android WebAPK installs) frequently can't open or return a real
// signInWithPopup() window — there's no separate browser chrome to host it,
// so the popup silently fails to appear.
function isStandalonePWA() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true;
}

// Drive's OAuth access token is now minted via Google Identity Services
// (accounts.google.com/gsi/client, loaded in index.html) instead of through
// Firebase's signInWithPopup/signInWithRedirect + credentialFromResult().
// Confirmed live (both on desktop and matching the reported mobile stall):
// this app's origin (noondaeyoja.github.io) differs from Firebase's
// authDomain (yaoi-journal.firebaseapp.com), and Firebase's redirect/popup
// result relies on a cross-origin iframe relay between those two origins to
// hand back the credential. Modern browsers' third-party storage
// restrictions can silently break that relay — the sign-in with Google
// itself completes fine, but the promise on our side never resolves or
// rejects, so nothing happens and nothing errors. GIS's token client talks
// directly to Google with no such intermediate relay, so it isn't exposed
// to that failure mode. Firebase Auth itself (CURRENT_USER / Firestore
// identity) is untouched by this — it never depended on reading a
// credential back, only on onAuthStateChanged, which is unaffected.
const GOOGLE_OAUTH_CLIENT_ID = '831194325870-hi0rg7a86n5tbqrk75hfdq90f5lkucrp.apps.googleusercontent.com';
let GIS_TOKEN_CLIENT = null;
function getGisTokenClient() {
  if (!window.google || !google.accounts || !google.accounts.oauth2) return null;
  if (!GIS_TOKEN_CLIENT) {
    GIS_TOKEN_CLIENT = google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      scope: DRIVE_SCOPE,
      callback: () => {} // overridden per-call below
    });
  }
  return GIS_TOKEN_CLIENT;
}
// promptConsent: true forces Google's consent screen (used the first time,
// and for manual reconnects, so we're guaranteed a fresh token back rather
// than a silent no-op). Must be called from directly within a user gesture
// (a click handler) — GIS's popup has the same "needs a real click" rule as
// any other popup, it just doesn't share Firebase's cross-origin relay bug.
function requestDriveToken(promptConsent) {
  return new Promise((resolve, reject) => {
    const client = getGisTokenClient();
    if (!client) { reject(new Error('Google sign-in library not loaded yet — try again in a moment.')); return; }
    client.callback = (resp) => {
      if (resp && resp.access_token) resolve(resp);
      else reject(new Error((resp && resp.error) || 'No access token returned'));
    };
    client.error_callback = (err) => reject(new Error((err && err.type) || 'Google sign-in popup failed'));
    client.requestAccessToken({ prompt: promptConsent ? 'consent' : '' });
  });
}

// Fallback path only — the primary sign-in control is Google's own rendered
// button (mountGisSignInButton()/handleGisIdentityCredential() above), wired
// up because it was confirmed to actually work in a standalone/home-screen
// PWA where signInWithRedirect() previously stalled (same cross-origin
// authDomain relay bug as the old Drive-reconnect failure — see the comment
// above GOOGLE_OAUTH_CLIENT_ID). This function is now only reached via the
// small "Button not showing? Tap here" link, for the rare case GIS's script
// itself fails to load (e.g. blocked by a content/ad blocker).
async function signInWithGoogle() {
  AUTH_BUSY = true; AUTH_ERROR = ''; render();
  const provider = new firebase.auth.GoogleAuthProvider();
  if (isStandalonePWA()) {
    try {
      await fbAuth.signInWithRedirect(provider);
      return;
    } catch (err) {
      AUTH_ERROR = authErrorMessage(err);
      AUTH_BUSY = false;
      render();
      return;
    }
  }
  try {
    await fbAuth.signInWithPopup(provider);
    // onAuthStateChanged (wired in boot()) picks up the signed-in user from
    // here. Immediately follow up with the Drive consent popup — still
    // inside this same click-triggered async function, so it's close
    // enough to the original gesture for the browser to allow it.
    try {
      const resp = await requestDriveToken(true);
      DRIVE_ACCESS_TOKEN = resp.access_token;
      DRIVE_TOKEN_EXPIRES_AT = Date.now() + (Number(resp.expires_in || 3300) * 1000) - 60000;
      DRIVE_NEEDS_RECONNECT = false;
    } catch (driveErr) {
      // Not fatal — she's signed in either way, and the reconnect banner
      // will offer another explicit shot at granting Drive access.
      console.error('Initial Drive token request failed:', driveErr);
    }
  } catch (err) {
    if (err && err.code === 'auth/popup-closed-by-user') {
      AUTH_BUSY = false; render(); return;
    }
    if (err && (err.code === 'auth/popup-blocked' || err.code === 'auth/operation-not-supported-in-this-environment' || err.code === 'auth/cancelled-popup-request')) {
      try {
        await fbAuth.signInWithRedirect(provider);
        return;
      } catch (err2) {
        AUTH_ERROR = authErrorMessage(err2);
        AUTH_BUSY = false;
        render();
        return;
      }
    }
    AUTH_ERROR = authErrorMessage(err);
    AUTH_BUSY = false;
    render();
  }
}

// Mints a fresh Drive access token — used by the "Reconnect Google Drive"
// banner that shows up once the ~1hr token expires or a Drive call comes
// back 401. Goes straight through GIS (see comment above); no Firebase
// popup/redirect involved at all anymore.
async function reconnectGoogleDrive() {
  // Immediate feedback the instant the click registers, so a totally silent
  // failure (an exception thrown before any network call even starts) is
  // still visibly distinguishable from the button not being wired up at all.
  showToast('Connecting to Google Drive…');
  try {
    const resp = await requestDriveToken(true);
    DRIVE_ACCESS_TOKEN = resp.access_token;
    DRIVE_TOKEN_EXPIRES_AT = Date.now() + (Number(resp.expires_in || 3300) * 1000) - 60000;
    DRIVE_NEEDS_RECONNECT = false;
    showToast('Reconnected to Google Drive.');
    render();
    // The moment the token becomes valid is exactly when anything that
    // previously failed to hydrate (reactions with no retry path of their
    // own, or the entry currently open) should get another shot.
    hydrateMissingReactions().catch(() => {});
    hydrateMissingHImages().catch(() => {});
    hydrateMissingEntryImages().catch(() => {});
    if (STATE.view === 'detail' && STATE.entryId) hydrateDriveImages(getEntry(STATE.entryId)).catch(() => {});
    return true;
  } catch (err) {
    console.error('Drive reconnect failed:', err);
    showToast('Reconnect failed: ' + (err && err.message || 'unknown error'));
  }
  return false;
}

function authErrorMessage(err) {
  const code = err && err.code || '';
  if (code === 'auth/popup-blocked') return 'Your browser blocked the sign-in popup — allow popups for this site and try again.';
  if (code === 'auth/cancelled-popup-request' || code === 'auth/popup-closed-by-user') return '';
  if (code === 'auth/too-many-requests') return 'Too many attempts — wait a bit and try again.';
  if (code === 'auth/network-request-failed') return 'Network error — check your connection and try again.';
  return (err && err.message) || 'Something went wrong. Try again.';
}

async function signOutOfAccount() {
  if (FIRESTORE_UNSUB) { FIRESTORE_UNSUB(); FIRESTORE_UNSUB = null; }
  if (REACTIONS_FIRESTORE_UNSUB) { REACTIONS_FIRESTORE_UNSUB(); REACTIONS_FIRESTORE_UNSUB = null; }
  if (H_FIRESTORE_UNSUB) { H_FIRESTORE_UNSUB(); H_FIRESTORE_UNSUB = null; }
  DRIVE_ACCESS_TOKEN = null;
  DRIVE_TOKEN_EXPIRES_AT = 0;
  DRIVE_FOLDER_ID = null;
  NAV_HISTORY = [];
  try { sessionStorage.removeItem(NAV_STATE_KEY); } catch (err) {}
  await fbAuth.signOut();
}

/* ---------------------------------------------------------------------- */
/* Render: root switch                                                    */
/* ---------------------------------------------------------------------- */

function renderGlobalHeader() {
  const needsReconnect = DRIVE_NEEDS_RECONNECT || (CURRENT_USER && !driveTokenValid());
  return `
    <div class="global-header">
      <span class="global-header-brand" data-header-home="1">
        <span class="global-header-logo">${themeIcon()}</span><span class="global-header-title">${isSFW() ? 'BL Journal' : 'Yaoi Journal'}</span>
      </span>
      <div class="global-search-bar">
        <span>🔍</span>
        <input type="search" id="search-input" placeholder="Search all reads &amp; anime..." value="${escapeHtml(STATE.search)}">
      </div>
      <button class="header-add-btn" data-add-entry="1" title="Add new entry">+</button>
    </div>
    ${needsReconnect ? `
      <div class="drive-reconnect-banner">
        <span>🔌 Google Drive needs reconnecting to sync images.</span>
        <button data-reconnect-drive="1">Reconnect</button>
      </div>` : ''}`;
}

function render() {
  // #340: background re-renders (Drive image hydration completing, remote
  // sync echoes, etc.) rebuild the whole page from scratch, which resets
  // scroll to the top by default -- making it impossible to keep scrolling
  // through a long Images panel while its later images are still hydrating
  // in the background. navigate() already does its own window.scrollTo(0,0)
  // BEFORE calling render() for real navigations, so capturing/restoring
  // scroll position here is safe for both cases: a real navigation has
  // already been reset to 0 by the time this runs, and a same-page
  // background render just keeps wherever the user currently is.
  const __preRenderScrollY = window.scrollY || document.documentElement.scrollTop || 0;
  // #402: same idea as __preRenderScrollY above, but for the Tags container's
  // own scrollable tag-pool box -- root.innerHTML below recreates that div
  // from scratch, which would otherwise always reset ITS scroll to the top
  // even though the outer page scroll is restored just fine.
  // #474: her catch -- this only ever covered #detail-tag-pool (the Notes
  // container's "+ Add Tag" box), not the per-lead Personality dropdowns
  // (#personality-pool-uke/-semi), which rebuild the exact same way on every
  // background render (a pill toggle, autosave, a remote sync echo, ...) and
  // so kept snapping back to the top of the list mid-scroll -- while the
  // Notes one, covered here all along, never did. Generalized to a list of
  // pool ids so any scrollable tag-pool box added later just needs adding
  // to this array, not its own copy of this whole mechanism.
  const __scrollPreservedPoolIds = ['detail-tag-pool', 'personality-pool-uke', 'personality-pool-semi'];
  const __preRenderPoolScrolls = __scrollPreservedPoolIds.map((id) => {
    const el = document.getElementById(id);
    return [id, el ? el.scrollTop : 0];
  });
document.body.dataset.bg = BG_MODE;
  const root = document.getElementById('view-root');
  if (!CURRENT_USER) {
    root.innerHTML = renderAuthScreen();
    attachAuthHandlers();
    return;
  }
  // Defensive only — the nav button to get here is already hidden for SFW
  // accounts, but a restored nav-history state from before switching (or any
  // other stray path into STATE.view === 'h') shouldn't be able to reach the
  // NSFW gallery either.
  if (STATE.view === 'h' && isSFW()) STATE.view = 'home';
  let body = '';
  if (STATE.view === 'home') body = renderHome();
  else if (STATE.view === 'detail') body = renderDetail(getEntry(STATE.entryId));
  else if (STATE.view === 'tags') body = renderTagManager();
  else if (STATE.view === 'tagEntries') body = renderTagEntries();
  else if (STATE.view === 'reactions') body = renderReactionsLibrary();
  else if (STATE.view === 'meme') body = renderReactionsLibrary();
  else if (STATE.view === 'h') body = renderHLibrary();
  else if (STATE.view === 'database') body = renderDatabase();
  else if (STATE.view === 'review') body = renderReviewQueue();
  else if (STATE.view === 'duplicates') body = renderDuplicates();
  else if (STATE.view === 'collection') body = renderCollectionPage();
  else if (STATE.view === 'history') body = renderHistoryFullPage();
  else if (STATE.view === 'missingInfo') body = renderMissingInfoPage();
  if (STATE.view === 'detail') body += detailNavArrowsHtml();
  root.innerHTML = renderGlobalHeader() + body;
  attachRootHandlers();
  attachCollectionHandlers(root);
  attachDetailNavHandlers(root);
  resetHeaderScrollHide();
  if (__preRenderScrollY > 0) window.scrollTo(0, __preRenderScrollY);
  __preRenderPoolScrolls.forEach(([id, scroll]) => {
    if (scroll <= 0) return;
    const el = document.getElementById(id);
    if (el) el.scrollTop = scroll;
  });
  // #403: fit the Notes container's button-row labels every render (cheap --
  // only runs when .flag-picker-h rows actually exist, i.e. the detail page).
  fitFlagButtonRows(root);
  // Re-fit on resize/rotate too (available width per button changes), bound
  // once ever rather than re-bound on every render.
  if (!window.__flagFitResizeBound) {
    window.__flagFitResizeBound = true;
    let __flagFitResizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(__flagFitResizeTimer);
      __flagFitResizeTimer = setTimeout(() => fitFlagButtonRows(document.getElementById('view-root')), 150);
    });
  }
}

/* #296: hide the page's sub-header (.app-header on most screens, or
   .detail-header on the read/watch detail page) while scrolling down, and
   bring it back as soon as the user scrolls up even a little. The
   always-visible .global-header (logo/search) is left alone on purpose --
   it stays reachable even while a list's own header is tucked away. */
let SCROLL_HIDE_LAST_Y = 0;
let SCROLL_HIDE_ACCUM = 0;
let SCROLL_HIDE_ON = false;
function setHeaderScrollCollapsed(header, collapsed) {
  if (!header) return;
  // #311: forcing header.scrollHeight below triggers a synchronous layout;
  // if a .filters-collapsible inside the header (Mood Tags box) has its own
  // max-height transition in flight at that exact moment, the forced layout
  // can leave it stuck mid-transition forever (browser quirk: the CSS
  // transition's timeline stops ticking, freezing the box at its
  // pre-transition size no matter what class it ends up with). Cancel first
  // so there's nothing for the reflow to interrupt.
  header.querySelectorAll('.filters-collapsible').forEach((el) => {
    el.getAnimations().forEach((a) => a.cancel());
  });
  // #311 (cont'd): the header itself is just as susceptible -- its own
  // max-height/opacity/padding transition (this function) gets called on
  // every scroll-direction change, and a scroll gesture that reverses
  // quickly can call this again before the previous transition finished.
  // That's what showed up as the header visibly stuck mid-fade, overlapping
  // the content underneath it. Cancel any leftover transition on the header
  // before starting a new one so each call always begins from a clean,
  // settled state.
  header.getAnimations().forEach((a) => a.cancel());
  // Watchdog: if the transition we're about to start doesn't actually
  // progress (same stuck-timeline quirk as above), force-cancel it once
  // it's had time to finish, so the header snaps to its correct resting
  // state instead of staying frozen mid-transition forever.
  const watchdog = () => {
    setTimeout(() => {
      const stuck = header.getAnimations().some((a) => a.effect && a.effect.getComputedTiming().progress === 0);
      if (stuck) header.getAnimations().forEach((a) => a.cancel());
    }, 320);
  };
  if (collapsed) {
    header.style.maxHeight = header.scrollHeight + 'px';
    void header.offsetHeight;
    requestAnimationFrame(() => {
      header.style.maxHeight = '0px';
      header.style.opacity = '0';
      header.style.paddingTop = '0px';
      header.style.paddingBottom = '0px';
      header.style.borderBottomWidth = '0px';
      watchdog();
    });
  } else {
    header.style.paddingTop = '';
    header.style.paddingBottom = '';
    header.style.borderBottomWidth = '';
    header.style.opacity = '1';
    header.style.maxHeight = header.scrollHeight + 'px';
    clearTimeout(header._scrollHideT);
    header._scrollHideT = setTimeout(() => {
      if (header.style.opacity !== '0') header.style.maxHeight = '';
    }, 280);
    watchdog();
  }
}
// Accumulates scroll distance in the current direction (instead of just
// comparing to the previous event's Y) so slow/smooth scrolling -- which
// fires many tiny-delta scroll events -- still adds up to a hide/reveal
// instead of getting reset away by each small step.
function handleHeaderScrollHide() {
  // #311/#317: app-header/detail-header are static now, not sticky, per
  // user request -- the sticky scroll-hide transition kept getting stuck
  // no matter what fix was tried, so the whole mechanism is retired. This
  // early-return keeps the function (and its scroll-listener registration)
  // harmless without having to touch every call site.
  return;
  const header = document.querySelector('.app-header, .detail-header');
  if (!header) return;
  const y = window.scrollY || document.documentElement.scrollTop || 0;
  const diff = y - SCROLL_HIDE_LAST_Y;
  SCROLL_HIDE_LAST_Y = y;
  if (y < 30) {
    if (SCROLL_HIDE_ON) { setHeaderScrollCollapsed(header, false); SCROLL_HIDE_ON = false; }
    SCROLL_HIDE_ACCUM = 0;
    return;
  }
  if ((diff > 0) !== (SCROLL_HIDE_ACCUM > 0)) SCROLL_HIDE_ACCUM = 0;
  SCROLL_HIDE_ACCUM += diff;
  if (SCROLL_HIDE_ACCUM > 40 && !SCROLL_HIDE_ON) {
    setHeaderScrollCollapsed(header, true);
    SCROLL_HIDE_ON = true;
    SCROLL_HIDE_ACCUM = 0;
  } else if (SCROLL_HIDE_ACCUM < -24 && SCROLL_HIDE_ON) {
    setHeaderScrollCollapsed(header, false);
    SCROLL_HIDE_ON = false;
    SCROLL_HIDE_ACCUM = 0;
  }
}
let SCROLL_HIDE_TICKING = false;
window.addEventListener('scroll', () => {
  if (SCROLL_HIDE_TICKING) return;
  SCROLL_HIDE_TICKING = true;
  requestAnimationFrame(() => { handleHeaderScrollHide(); SCROLL_HIDE_TICKING = false; });
}, { passive: true });
function resetHeaderScrollHide() {
  SCROLL_HIDE_LAST_Y = window.scrollY || document.documentElement.scrollTop || 0;
  SCROLL_HIDE_ACCUM = 0;
  SCROLL_HIDE_ON = false;
}

/* ---------------------------------------------------------------------- */
/* HOME VIEW                                                              */
/* ---------------------------------------------------------------------- */

// #356: plain substring search was punctuation-sensitive -- "Autumn: at the
// Cemetery" and "Autumn at the Cemetery" looked like different strings to
// .includes() because of the colon, even though a person typing the title
// from memory would reasonably drop it. Collapsing every run of
// non-alphanumeric characters (punctuation, symbols) down to a single space
// on BOTH sides before comparing makes those equivalent, while still
// keeping word order/boundaries intact (so it doesn't start matching
// across unrelated words the way stripping spaces entirely would).
function normalizeSearchText(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function filteredEntries() {
  const q = normalizeSearchText(STATE.search);
  // Playlist filter: precompute the matching collection's member ids ONCE
  // here (collectionMembers() does its own full ALL_ENTRIES pass), not
  // inside the per-entry filter below, so a single dropdown pick doesn't
  // re-scan every entry per entry. (#419: Awards merged into Playlists.)
  const playlistColl = STATE.playlistFilter ? COLLECTIONS[STATE.playlistFilter] : null;
  const playlistIds = playlistColl ? new Set(collectionMembers(playlistColl).map((e) => e.id)) : null;
  return ALL_ENTRIES.filter((e) => {
    // #424: Favorites/On HD/NSFW/Artwork used to be their own STATE booleans
    // here, checked instead of (not alongside) the format toggle. Now that
    // they're just system playlists like any other, they go through the
    // same playlistIds AND-filter every other playlist uses below -- which
    // means, unlike before, picking one of these four now DOES still respect
    // the Reading/Watching format toggle rather than overriding it. That's
    // the one real behavior change from unifying them; everything else about
    // this filter works exactly as it did.
    if (STATE.format && e.format !== STATE.format) {
      // STATE.format is null when both the book and TV icons are off — that
      // means no format filter at all, so Reading and Watching entries show
      // mixed together instead of the usual either/or split.
      return false;
    }
    if (STATE.shelf !== 'ALL' && e.shelf !== STATE.shelf) return false;
    if (STATE.storyStatusFilter && e.status !== STATE.storyStatusFilter) return false;
    if (STATE.mediaFormatFilter && e.mediaFormat !== STATE.mediaFormatFilter) return false;
    if (STATE.tagFilters.length) {
      const allTags = [...(e.tags || []), ...(e.customTags || [])];
      if (!STATE.tagFilters.some((t) => allTags.includes(t))) return false;
    }
    if (STATE.smutFilter && (e.smutRating || 0) < STATE.smutFilter) return false;
    if (STATE.qualityFilter && (e.qualityRating || 0) < STATE.qualityFilter) return false;
    if (STATE.lolFilter && (e.lolRating || 0) < STATE.lolFilter) return false;
    if (STATE.cryFilter && (e.cryRating || 0) < STATE.cryFilter) return false;
    if (STATE.wtfFilter && (e.wtfRating || 0) < STATE.wtfFilter) return false;
    if (STATE.darknessFilter && (e.darknessRating || 0) < STATE.darknessFilter) return false;
    if (STATE.flagFilter) {
      const hasFlag = (e.semi && e.semi.flag === STATE.flagFilter) || (e.uke && e.uke.flag === STATE.flagFilter);
      if (!hasFlag) return false;
    }
    if (STATE.linkFilter && !e.readingLink) return false;
    if (STATE.noLinkFilter && e.readingLink) return false;
    // #434: Main Character (e.uke) / Main Lead (e.semi) filter boxes --
    // each is independent of the other, so a read has to match ALL of the
    // ones she's actually picked, same AND logic as every other filter here.
    if (STATE.mcFlagFilter && (!e.uke || e.uke.flag !== STATE.mcFlagFilter)) return false;
    if (STATE.mcPositionFilter && (!e.uke || e.uke.position !== STATE.mcPositionFilter)) return false;
    if (STATE.mcDynamicFilter && (!e.uke || e.uke.dynamic !== STATE.mcDynamicFilter)) return false;
    if (STATE.mcBodyTypeFilter && (!e.uke || e.uke.bodyType !== STATE.mcBodyTypeFilter)) return false;
    if (STATE.mlFlagFilter && (!e.semi || e.semi.flag !== STATE.mlFlagFilter)) return false;
    if (STATE.mlPositionFilter && (!e.semi || e.semi.position !== STATE.mlPositionFilter)) return false;
    if (STATE.mlDynamicFilter && (!e.semi || e.semi.dynamic !== STATE.mlDynamicFilter)) return false;
    if (STATE.mlBodyTypeFilter && (!e.semi || e.semi.bodyType !== STATE.mlBodyTypeFilter)) return false;
    if (playlistIds && !playlistIds.has(e.id)) return false;
    if (q) {
      const hay = normalizeSearchText([e.title, e.altTitle, e.author, e.artist, e.notes, ...(e.tags || []), ...(e.customTags || [])]
        .filter(Boolean).join(' '));
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// "BL", "Yaoi", "Manhwa", "Webtoon(s)" and "Favorite(s)" are redundant or
// migrated-away-from tags — redundant because the whole app is BL/yaoi
// manhwa/webtoons already, and "Favorite" because it's now the entry.favorite
// flag instead of a plain tag (see the one-time migration in boot()). They're
// blocked from ever being (re-)created and hidden from every tag display —
// cloud, homepage dropdown, database table — without needing to touch
// already-stored data (though the favorite migration does clean that up too).
const HIDDEN_TAG_KEYS = new Set(['bl', 'yaoi', 'manhwa', 'webtoon', 'webtoons', 'favorite', 'favorites'].map((t) => t.toLowerCase()));
// Tags the user has explicitly deleted via the Tag Manager. Persisted in
// IndexedDB (and synced via Firestore) so a deleted tag can't resurface from
// a future HD-drive scan, cross-reference pull, or other import.
let DELETED_TAG_KEYS = new Set();
// Whether the Tag Manager's "Show hidden tags" toggle is currently on —
// reveals the list of tags you've deleted before, each with a Restore button.
let SHOW_HIDDEN_TAGS = false;
// Tags soft-hidden via the per-tag toggle in Tag Manager — unlike
// DELETED_TAG_KEYS, the underlying entry data is untouched; the tag just
// stays off the homepage filter dropdown/tag displays until switched back on.
let USER_HIDDEN_TAG_KEYS = new Set();
// #367: per-tag overrides that move a tag into a different Tags-container
// section than its default in TAG_SECTIONS (user drag-and-drop in the Tag
// Manager's Manage tab). Keyed by normalizeTagKey(tag) -> section name.
// Persisted (idb + Firestore meta) the same way as USER_HIDDEN_TAG_KEYS.
let TAG_SECTION_OVERRIDES = {};
// User-created Manage Sections buckets (e.g. "Non Human", "Romance") on top
// of the 6 built-in ones in TAG_SECTION_ORDER. Persisted (idb + Firestore
// meta) the same way as TAG_SECTION_OVERRIDES. Use tagSectionOrder() (not
// TAG_SECTION_ORDER directly) anywhere the full, current list of sections is
// needed, so custom sections show up everywhere the built-ins do.
let CUSTOM_TAG_SECTIONS = [];
// #456: her request -- the Personality bucket in Manage Sections can have
// its own named "inner sections" (e.g. "Occupation", "Relationship
// Dynamics") that only exist within Personality, not as full top-level
// Manage Sections buckets. PERSONALITY_SUBSECTIONS is the list of her
// inner-section names (parallel to CUSTOM_TAG_SECTIONS); PERSONALITY_TAG_SUBSECTION
// maps a tag's normalized key to the inner-section name it's been dragged
// into -- a Personality tag not in this map just sits in that bucket's own
// "Unassigned" pile, same idea as a never-before-seen tag in Manage Sections
// generally.
let PERSONALITY_SUBSECTIONS = [];
let PERSONALITY_TAG_SUBSECTION = {};
async function createPersonalitySubsection(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return false;
  if (PERSONALITY_SUBSECTIONS.some((s) => s.toLowerCase() === trimmed.toLowerCase())) return false;
  PERSONALITY_SUBSECTIONS.push(trimmed);
  await idbPut(STORE_META, { key: 'personalitySubsections', value: PERSONALITY_SUBSECTIONS });
  pushMetaField('personalitySubsections', PERSONALITY_SUBSECTIONS);
  return true;
}
async function setPersonalityTagSubsection(name, subsection) {
  const key = normalizeTagKey(name);
  if (subsection) PERSONALITY_TAG_SUBSECTION[key] = subsection;
  else delete PERSONALITY_TAG_SUBSECTION[key];
  await idbPut(STORE_META, { key: 'personalityTagSubsection', value: PERSONALITY_TAG_SUBSECTION });
  pushMetaField('personalityTagSubsection', PERSONALITY_TAG_SUBSECTION);
}
// #459: her request -- same up/down reordering the top-level Manage Sections
// buckets already have (moveTagSection above), just scoped to the
// Personality bucket's own inner sections instead of PERSONALITY_SUBSECTIONS
// creation order always being the display order.
async function movePersonalitySubsection(name, dir) {
  const order = PERSONALITY_SUBSECTIONS.slice();
  const idx = order.indexOf(name);
  if (idx < 0) return;
  const newIdx = idx + dir;
  if (newIdx < 0 || newIdx >= order.length) return;
  [order[idx], order[newIdx]] = [order[newIdx], order[idx]];
  PERSONALITY_SUBSECTIONS = order;
  await idbPut(STORE_META, { key: 'personalitySubsections', value: PERSONALITY_SUBSECTIONS });
  pushMetaField('personalitySubsections', PERSONALITY_SUBSECTIONS);
}
// #462: her request -- a Personality inner section can be deleted too. Every
// tag filed into it (PERSONALITY_TAG_SUBSECTION pointing at it) drops back
// into that inner "Unassigned" row instead of disappearing.
async function deletePersonalitySubsection(name) {
  if (!PERSONALITY_SUBSECTIONS.some((s) => s === name)) return false;
  PERSONALITY_SUBSECTIONS = PERSONALITY_SUBSECTIONS.filter((s) => s !== name);
  await idbPut(STORE_META, { key: 'personalitySubsections', value: PERSONALITY_SUBSECTIONS });
  pushMetaField('personalitySubsections', PERSONALITY_SUBSECTIONS);
  let changed = false;
  Object.keys(PERSONALITY_TAG_SUBSECTION).forEach((key) => {
    if (PERSONALITY_TAG_SUBSECTION[key] === name) { delete PERSONALITY_TAG_SUBSECTION[key]; changed = true; }
  });
  if (changed) {
    await idbPut(STORE_META, { key: 'personalityTagSubsection', value: PERSONALITY_TAG_SUBSECTION });
    pushMetaField('personalityTagSubsection', PERSONALITY_TAG_SUBSECTION);
  }
  return true;
}
// Her own drag-free reordering of the Manage Sections buckets (built-in +
// custom), via the up/down arrows on each section header. null/empty means
// "use the default order" (built-ins in their original order, then any
// custom sections in creation order). Persisted (idb + Firestore meta) the
// same way as TAG_SECTION_OVERRIDES/CUSTOM_TAG_SECTIONS. Always read the
// current order through tagSectionOrder(), never this directly -- it may be
// stale/incomplete (missing a section created on another device, etc.) and
// tagSectionOrder() reconciles that.
let TAG_SECTION_CUSTOM_ORDER = [];
// Which Tag Manager tab is showing: 'active', 'hidden', or 'manage'.
let TAG_MGR_TAB = 'active';
// Which content type the Tags page's Active/Hidden/Manage row operates on:
// 'tags' (default) or 'playlist'. (#419: 'award' retired -- Awards merged
// into Playlists, redundant kinds.) Playlists reuse the exact same
// Active/Hidden/Manage tabs as tags rather than getting their own separate
// page -- "Manage" just means reorder/rename/delete for them instead of the
// section-bucket drag-and-drop tags get, since they aren't categorized the
// same way.
let TAG_MGR_KIND = 'tags';
// Search text to restore + re-apply after an auto tab-switch triggered by the Tag Manager search box.
let TAG_MGR_SEARCH_PENDING = '';
// #472: her request -- every tag search bar should drop her straight into
// typing when it opens, same as the entry-detail "+ Add Tag" box (#451)
// already does. One-shot flag, set true in navigate() the moment she lands
// on the Tags page, consumed (and reset) the first time it renders.
let TAG_MGR_AUTOFOCUS = false;
// Tags page sort order: 'alpha' (default, A-Z), 'count' (most-used first),
// or 'recent' (tag used on the newest entry sorts first -- see
// tagLatestAddedMap(), since tags don't carry their own timestamp). Not
// persisted -- resets to A-Z each session, same as TAG_MGR_TAB/KIND.
let TAG_MGR_SORT = 'alpha';
// Signatures of hide/merge suggestions the user has dismissed ("not now"),
// so the same suggestion doesn't keep reappearing every time Tag Manager opens.
let IGNORED_TAG_SUGGESTIONS = new Set();
// Whether the "💡 Suggestions" panel in Tag Manager is collapsed. Persisted
// (idb + Firestore meta) so the choice sticks across sessions/devices instead
// of resetting to always-expanded every time Tag Manager is opened.
let TAG_SUGGESTIONS_COLLAPSED = false;
async function setSuggestionsCollapsed(collapsed) {
  TAG_SUGGESTIONS_COLLAPSED = collapsed;
  await idbPut(STORE_META, { key: 'tagSuggestionsCollapsed', value: collapsed });
  pushMetaField('tagSuggestionsCollapsed', collapsed);
}
// #475: her request -- "pull up similar tags/duplicate tags to keep my tag
// list tight." The auto "💡 Suggestions" panel already existed but always
// capped itself at 6 pairs; this flag lets her reveal every detected pair
// instead (not persisted -- resets to collapsed each session, same as
// TAG_MGR_SORT/TAB).
let TAG_MGR_SUGGESTIONS_EXPANDED = false;
// #477: her follow-up -- she wants "Check a Tag for Duplicates" to scan the
// WHOLE active tag list on demand and list every possible duplicate pair,
// not just check one tag she types in (replacing the original #475 typed
// single-tag lookup entirely, per her explicit choice). null = hasn't been
// run yet this page visit; an array (possibly empty) once she's clicked
// "Scan Active Tags for Duplicates". Deliberately ignores IGNORED_TAG_
// SUGGESTIONS -- unlike the auto "💡 Suggestions" panel above, the whole
// point of this one is to show her EVERY possible duplicate, including ones
// she's dismissed from that panel before.
let TAG_MGR_DUPSCAN_RESULTS = null;
// Homepage shelf rows (Currently Reading, Completed, etc. — see homeSectionHtml())
// each remember their own collapsed/expanded state here, keyed by row id, so
// a section she's collapsed stays collapsed across visits/devices instead of
// resetting open every time the homepage re-renders.
let HOME_COLLAPSED_SECTIONS = new Set();
let HOME_EXPANDED_SECTIONS = new Set();
const HOME_SECTION_CAP = 12;
// #471: Recents is now the only homepage section still paged with a
// carousel (side arrows, one batch of 6 at a time) -- its current index per
// row, not persisted, resets on reload same as HOME_EXPANDED_SECTIONS
// expansion state always has. Every other section went back to
// HOME_EXPANDED_SECTIONS + the capped grid below (see homeCappedGridHtml).
let HOME_CAROUSEL_INDEX = {};
document.addEventListener('click', (ev) => {
  const b = ev.target && ev.target.closest && ev.target.closest('[data-home-show-all]');
  if (!b) return;
  ev.preventDefault();
  HOME_EXPANDED_SECTIONS.add(b.getAttribute('data-home-show-all'));
  if (STATE.view === 'home') renderHomeInPlace();
});
document.addEventListener('click', (ev) => {
  const prevBtn = ev.target && ev.target.closest && ev.target.closest('[data-carousel-home-prev]');
  const nextBtn = ev.target && ev.target.closest && ev.target.closest('[data-carousel-home-next]');
  const b = prevBtn || nextBtn;
  if (!b) return;
  ev.preventDefault();
  const rowId = b.getAttribute(prevBtn ? 'data-carousel-home-prev' : 'data-carousel-home-next');
  const cur = HOME_CAROUSEL_INDEX[rowId] || 0;
  HOME_CAROUSEL_INDEX[rowId] = cur + (prevBtn ? -1 : 1);
  if (STATE.view === 'home') renderHomeInPlace();
});
async function toggleHomeSectionCollapsed(rowId) {
  if (HOME_COLLAPSED_SECTIONS.has(rowId)) HOME_COLLAPSED_SECTIONS.delete(rowId); else HOME_COLLAPSED_SECTIONS.add(rowId);
  const arr = Array.from(HOME_COLLAPSED_SECTIONS);
  await idbPut(STORE_META, { key: 'homeCollapsedSections', value: arr });
  pushMetaField('homeCollapsedSections', arr);
}
function isHiddenTag(t) {
  const norm = normalizeTagKey(t);
  return HIDDEN_TAG_KEYS.has(norm) || DELETED_TAG_KEYS.has(norm) || USER_HIDDEN_TAG_KEYS.has(norm);
}
// Per-tag timestamp of the last hide/unhide so an unhide can't be undone by
// another device's stale "hidden" list being merged back in.
let TAG_HIDE_TS = {};
async function setTagSoftHidden(name, hidden) {
  const key = normalizeTagKey(name);
  if (hidden) USER_HIDDEN_TAG_KEYS.add(key); else USER_HIDDEN_TAG_KEYS.delete(key);
  TAG_HIDE_TS[key] = Date.now();
  const arr = Array.from(USER_HIDDEN_TAG_KEYS);
  await idbPut(STORE_META, { key: 'userHiddenTagKeys', value: arr });
  await idbPut(STORE_META, { key: 'tagHideTs', value: TAG_HIDE_TS });
  pushMetaFields({ userHiddenTagKeys: arr, tagHideTs: TAG_HIDE_TS });
}
// #367: user drag-and-drop in Tag Manager's Manage tab reassigns a tag to a
// different section bucket than its TAG_SECTIONS default.
async function setTagSectionOverride(name, section) {
  const key = normalizeTagKey(name);
  TAG_SECTION_OVERRIDES[key] = section;
  await idbPut(STORE_META, { key: 'tagSectionOverrides', value: TAG_SECTION_OVERRIDES });
  pushMetaField('tagSectionOverrides', TAG_SECTION_OVERRIDES);
  // #473: her catch -- Manage Sections and the per-lead Personality dropdown
  // weren't agreeing on what counted as a Personality tag. Manage Sections'
  // bucket is driven straight off sectionForTag() (so dragging any tag onto
  // Personality here, or pinning a brand-new tag there via the "+ Add Tag"
  // box's section-context auto-pin a few lines below this function's other
  // caller, immediately puts it in that bucket) -- but the per-lead picker
  // only ever offers words out of CUSTOM_PERSONALITY_WORDS, which this never
  // touched. A tag could end up correctly filed under Personality on the
  // Manage Sections side while staying invisible as a pickable option on
  // every entry's Main Character/Main Lead. Keeping CUSTOM_PERSONALITY_WORDS
  // in sync right here -- the one place a tag's section actually becomes
  // Personality by hand -- means every path that lands a tag there (drag-
  // and-drop, or a fresh tag typed straight into Personality's own section)
  // makes it pickable too, not just filed. addCustomPersonalityWord() already
  // no-ops on a case-insensitive dupe and clears the word's delete-tombstone
  // if it had one, same as deliberately re-adding it any other way.
  if (section === 'Personality') await addCustomPersonalityWord(name);
}
// #452: when each tag was first added, so the new per-section dropdown
// (renderDetailTagPool) can list tags in the order she added them instead
// of alphabetically. Nothing tracked this before now, so existing tags are
// backfilled once at startup (backfillTagFirstSeen()) using the oldest read
// that already carries each one -- the closest available stand-in for "when
// I first added this tag." A brand-new tag typed from here on gets stamped
// the moment it's created instead (markTagFirstSeen(), called from the
// new-tag-input-inline Enter handler and the legacy TAG_EDIT_MODE one).
// Persisted (idb + Firestore meta) the same dual-write pattern as every
// other piece of tag meta; merged on sync by keeping whichever timestamp is
// EARLIER per tag (see the merge block near TAG_SECTION_OVERRIDES' own),
// since "first seen" should only ever get earlier, never later.
let TAG_FIRST_SEEN = {};
async function persistTagFirstSeen() {
  await idbPut(STORE_META, { key: 'tagFirstSeen', value: TAG_FIRST_SEEN });
  pushMetaField('tagFirstSeen', TAG_FIRST_SEEN);
}
function markTagFirstSeen(name) {
  const key = normalizeTagKey(name);
  if (!(key in TAG_FIRST_SEEN)) {
    TAG_FIRST_SEEN[key] = Date.now();
    persistTagFirstSeen();
  }
}
function backfillTagFirstSeen() {
  const earliest = {};
  ALL_ENTRIES.forEach((e) => {
    const ts = e.createdAt ? new Date(e.createdAt).getTime() : Date.now();
    [...(e.tags || []), ...(e.customTags || [])].forEach((t) => {
      const key = normalizeTagKey(t);
      if (!(key in earliest) || ts < earliest[key]) earliest[key] = ts;
    });
  });
  let changed = false;
  Object.keys(earliest).forEach((key) => {
    if (!(key in TAG_FIRST_SEEN)) { TAG_FIRST_SEEN[key] = earliest[key]; changed = true; }
  });
  if (changed) persistTagFirstSeen();
}
// Sort key for "order added" -- a tag with no known first-seen time (just
// typed, not yet saved, or a stray edge case) sorts last within its section
// rather than crashing the comparator.
function tagAddedOrder(t) {
  const key = normalizeTagKey(t);
  return key in TAG_FIRST_SEEN ? TAG_FIRST_SEEN[key] : Infinity;
}
// #425: adds a brand-new word to the shared Personality pool (persisted +
// synced across devices, same dual-write pattern as every other piece of
// meta state here). Case-insensitive dedupe against what's already there --
// callers are expected to have already checked the three hardcoded preset
// lists themselves (see the personality-input Enter handler).
// #427: persists + pushes both the word pool and the tombstone set in one
// go -- every mutator below ends with this instead of repeating the same
// four lines, so it's not possible to update one without the other.
async function persistPersonalityWordState() {
  await idbPut(STORE_META, { key: 'customPersonalityWords', value: Array.from(CUSTOM_PERSONALITY_WORDS) });
  await idbPut(STORE_META, { key: 'deletedPersonalityWordKeys', value: Array.from(DELETED_PERSONALITY_WORD_KEYS) });
  // #444: persist/push the per-key tombstone timestamps alongside the sets
  // themselves -- see DELETED_PERSONALITY_WORD_TS's declaration.
  await idbPut(STORE_META, { key: 'deletedPersonalityWordTs', value: DELETED_PERSONALITY_WORD_TS });
  pushMetaField('customPersonalityWords', Array.from(CUSTOM_PERSONALITY_WORDS));
  pushMetaField('deletedPersonalityWordKeys', Array.from(DELETED_PERSONALITY_WORD_KEYS));
  pushMetaField('deletedPersonalityWordTs', DELETED_PERSONALITY_WORD_TS);
}
async function addCustomPersonalityWord(word) {
  const w = word.trim();
  if (!w) return;
  if (Array.from(CUSTOM_PERSONALITY_WORDS).some((x) => x.toLowerCase() === w.toLowerCase())) return;
  CUSTOM_PERSONALITY_WORDS.add(w);
  // #427: deliberately re-adding a word that was previously deleted (on
  // this device or any other) should actually bring it back, not have the
  // tombstone immediately filter it right back out again.
  // #444: bump this key's timestamp to now EVERY time its tombstone state
  // changes, delete or undelete -- this is what lets a merge recognize this
  // undelete as newer than some other device's (or this device's own
  // lagging) stale copy of the old tombstone, instead of that stale copy
  // silently winning and wiping the word back out again.
  DELETED_PERSONALITY_WORD_KEYS.delete(normalizeTagKey(w));
  DELETED_PERSONALITY_WORD_TS[normalizeTagKey(w)] = Date.now();
  await persistPersonalityWordState();
}
// #426: renames (Manage Tags-style) or permanently removes one Personality
// word from the shared pool. The per-lead picks on existing reads are
// updated separately by tagRenameFlow/tagDeleteFlow (which call these) --
// this function only ever owns the shared word-pool state itself.
async function renameCustomPersonalityWord(oldWord, newWord) {
  const w = newWord.trim();
  if (!w) return;
  CUSTOM_PERSONALITY_WORDS.delete(oldWord);
  CUSTOM_PERSONALITY_WORDS.add(w);
  // #427: tombstone the old name so it can't resurrect from a device that
  // hasn't made this rename yet, and clear any stale tombstone on the new
  // name in case it happens to match a word deleted elsewhere previously.
  const now = Date.now(); // #444
  DELETED_PERSONALITY_WORD_KEYS.add(normalizeTagKey(oldWord));
  DELETED_PERSONALITY_WORD_TS[normalizeTagKey(oldWord)] = now;
  DELETED_PERSONALITY_WORD_KEYS.delete(normalizeTagKey(w));
  DELETED_PERSONALITY_WORD_TS[normalizeTagKey(w)] = now;
  await persistPersonalityWordState();
}
async function deleteCustomPersonalityWord(word) {
  CUSTOM_PERSONALITY_WORDS.delete(word);
  DELETED_PERSONALITY_WORD_KEYS.add(normalizeTagKey(word));
  DELETED_PERSONALITY_WORD_TS[normalizeTagKey(word)] = Date.now(); // #444
  await persistPersonalityWordState();
}
// #453: a custom Personality word that's no longer picked by ANY entry
// shouldn't keep sitting in the pool as a ghost option forever -- regular
// tags already get this for free (Manage Tags and the add-tag pool are both
// computed live from allTagCounts(), so an untagged regular tag just
// vanishes on its own), but CUSTOM_PERSONALITY_WORDS is its own separate,
// explicitly-added list that nothing ever pruned, which is exactly how
// "gang" ended up sitting there forever, picked by nobody, invisible to
// Manage Tags and only discoverable by scrolling the Personality dropdown.
// Called after anything that can drop a custom word's usage to zero:
// toggling it off a lead (see the custompers-pick handler) or deleting an
// entry that had it picked. Deliberately NOT the same as
// deleteCustomPersonalityWord() above -- this is a quiet removal, not a
// tombstoned delete, so a word that drops to zero and gets typed back in
// later just works, instead of looking "blocked/deleted before" the way a
// deliberate Manage Tags delete should. Scans every entry rather than
// tracking counts incrementally -- simplest to keep correct, and cheap
// enough (a few thousand entries x well under a hundred words) to run on
// every personality edit. Never touches the fixed Temperament/Archetype/
// Energy presets -- those aren't in this pool and always exist regardless
// of usage.
async function pruneUnusedCustomPersonalityWords() {
  if (!CUSTOM_PERSONALITY_WORDS.size) return;
  const used = new Set();
  ALL_ENTRIES.forEach((e) => {
    ['uke', 'semi'].forEach((who) => {
      if (!e[who]) return;
      toPickArray(e[who].customPersonality).forEach((v) => used.add(normalizeTagKey(v)));
    });
  });
  const orphans = Array.from(CUSTOM_PERSONALITY_WORDS).filter((w) => !used.has(normalizeTagKey(w)));
  if (!orphans.length) return;
  orphans.forEach((w) => CUSTOM_PERSONALITY_WORDS.delete(w));
  await persistPersonalityWordState();
}
// #425: every word she can currently pick from in a Personality dropdown --
// the fixed Temperament/Archetype/Energy presets plus whatever she's typed
// in on the fly -- all flattened to lowercase label text, for cheaply
// checking "is this tag actually a personality word" in syncPersonalityTags.
function allKnownPersonalityWords() {
  const presetLabels = [...LEAD_TEMPERAMENTS, ...LEAD_ARCHETYPES]
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .concat(LEAD_ENERGY.map((o) => o.label));
  return new Set([...presetLabels, ...Array.from(CUSTOM_PERSONALITY_WORDS)].map((w) => w.toLowerCase()));
}
// #426: normalizeTagKey-keyed version of the above, for sectionForTag's
// bucket classification -- allKnownPersonalityWords() only lowercases (it's
// compared against other lowercased tag strings in syncPersonalityTags),
// but TAG_SECTIONS/TAG_SECTION_OVERRIDES keys strip spaces/punctuation too,
// so a multi-word preset like "Black Cat Energy" needs the same stripping
// here or it'll never match and fall through to General.
function isPersonalityTagKey(key) {
  // #468: her catch -- Top/Bottom/Alpha/Omega/Muscle/Twink (and the combo
  // crosses) kept vanishing from Manage Tags again even right after being
  // converted into regular CUSTOM_PERSONALITY_WORDS, because this check
  // depended entirely on that synced Set -- and it's reset at a rough edge
  // by the Firestore meta listener on every load (a stale remote snapshot
  // can land after the local write and clobber the in-memory copy without
  // that always costing a mis-write back to IndexedDB, so the two can drift
  // apart from each other, device to device, load to load). These two
  // universes are fixed, local constants, not user-removable or synced data,
  // so checking them directly here means classification no longer depends on
  // that fragile sync timing at all.
  if ([...STANDALONE_ATTR_TAG_UNIVERSE, ...COMBO_TAG_UNIVERSE].some((w) => normalizeTagKey(w) === key)) return true;
  return Array.from(allKnownPersonalityWords()).some((w) => normalizeTagKey(w) === key);
}
// Every Personality word currently picked for either lead on this entry,
// as display-ready labels (not raw stored values -- LEAD_ENERGY stores a
// short value like 'blackcat' but the filterable tag should read "Black Cat
// Energy").
function entryPersonalityWords(e) {
  const labelFor = (val, list) => {
    const found = list.find((o) => (typeof o === 'string' ? o : o.value) === val);
    if (!found) return val;
    return typeof found === 'string' ? (found.charAt(0).toUpperCase() + found.slice(1)) : found.label;
  };
  const words = new Set();
  ['semi', 'uke'].forEach((who) => {
    const who_ = e[who] || {};
    toPickArray(who_.temperament).forEach((v) => words.add(labelFor(v, LEAD_TEMPERAMENTS)));
    toPickArray(who_.archetype).forEach((v) => words.add(labelFor(v, LEAD_ARCHETYPES)));
    toPickArray(who_.energy).forEach((v) => words.add(labelFor(v, LEAD_ENERGY)));
    toPickArray(who_.customPersonality).forEach((v) => words.add(v));
  });
  return words;
}
// #424/#425: item 4 wants Personality words selectable/filterable from the
// homepage's existing all-together Tags dropdown, rather than adding new
// filter UI. One-way sync, same shape as flagTagName's field->tag pattern:
// whenever a Personality pick changes for either lead, make e.customTags
// match exactly which personality words are currently picked (removing any
// personality-word tag that's no longer picked, adding any that newly is),
// without touching any other tag she's added by hand.
function syncPersonalityTags(e) {
  const current = entryPersonalityWords(e);
  const known = allKnownPersonalityWords();
  e.customTags = (e.customTags || []).filter((t) => {
    if (!known.has(t.toLowerCase())) return true;
    return Array.from(current).some((w) => w.toLowerCase() === t.toLowerCase());
  });
  current.forEach((w) => {
    if (!e.customTags.some((t) => t.toLowerCase() === w.toLowerCase())) e.customTags.push(w);
  });
}
// #438: her "combo tag" rule for the Main Lead/Main Character Position,
// Body Type, Dynamic, and Flag pickers -- same one-way field(s)->tag sync
// flagTagName()/syncPersonalityTags() above already do, just across pairs
// of fields instead of one. Body Type's "buff" always renders as "Muscle"
// in these tags (her choice, matching her existing "Muscle Top"/"Muscle
// Bottom" tags); "twink" stays as-is. Four combo shapes, requested
// explicitly: Position x Body Type ("Muscle Top"), Position x Dynamic
// ("Omega Top"), Position x Flag ("Green Top"), and Body Type x Dynamic
// ("Muscle Omega"). Tags are never lead-qualified -- a combo is added to
// the entry if EITHER lead currently has it, same as how a plain tag
// doesn't say which lead it's about.
function comboBodyTypeLabel(v) { return v === 'buff' ? 'Muscle' : 'Twink'; }
function comboPositionLabel(v) { return v === 'top' ? 'Top' : 'Bottom'; }
function comboDynamicLabel(v) { return v === 'alpha' ? 'Alpha' : 'Omega'; }
function comboFlagLabel(v) { return v.charAt(0).toUpperCase() + v.slice(1); }
// The fixed set of every combo string this feature can ever produce --
// used to tell "a tag this feature manages" apart from any other tag
// (including the many similarly-shaped tags she already has by hand, like
// "Psycho Top" or "Yandere Top", which this must never touch) when
// reconciling on every change.
const COMBO_TAG_UNIVERSE = (() => {
  const out = [];
  LEAD_POSITIONS.forEach((pos) => {
    LEAD_BODY_TYPES.forEach((bt) => out.push(`${comboBodyTypeLabel(bt)} ${comboPositionLabel(pos)}`));
    LEAD_DYNAMICS.forEach((dyn) => out.push(`${comboDynamicLabel(dyn)} ${comboPositionLabel(pos)}`));
    FLAG_COLORS.forEach((flag) => out.push(`${comboFlagLabel(flag)} ${comboPositionLabel(pos)}`));
  });
  LEAD_BODY_TYPES.forEach((bt) => {
    LEAD_DYNAMICS.forEach((dyn) => out.push(`${comboBodyTypeLabel(bt)} ${comboDynamicLabel(dyn)}`));
  });
  return out;
})();
// #456: her "they should be like any other hyperlinked tag. they are now
// tags" correction -- Temperament/Archetype/Energy/custom words already
// sync as standalone tags (syncPersonalityTags above), but Position/Body
// Type/Dynamic previously only ever existed as CROSSED combo tags ("Muscle
// Top", never bare "Top"). For the Personality container's fixed pills to
// behave like every other hyperlinked tag -- including linking to "every
// entry with this tag" -- each bare value needs to be a real tag too, same
// shape as the combos just above.
const STANDALONE_ATTR_TAG_UNIVERSE = (() => {
  const out = [];
  LEAD_POSITIONS.forEach((v) => out.push(comboPositionLabel(v)));
  LEAD_BODY_TYPES.forEach((v) => out.push(comboBodyTypeLabel(v)));
  LEAD_DYNAMICS.forEach((v) => out.push(comboDynamicLabel(v)));
  return out;
})();
function leadStandaloneAttrTags(lead) {
  const out = new Set();
  if (!lead) return out;
  toPickArray(lead.position).forEach((v) => out.add(comboPositionLabel(v)));
  toPickArray(lead.bodyType).forEach((v) => out.add(comboBodyTypeLabel(v)));
  toPickArray(lead.dynamic).forEach((v) => out.add(comboDynamicLabel(v)));
  return out;
}
// Every combo tag ONE lead's current Position/Body Type/Dynamic/Flag picks
// imply. Position/bodyType/dynamic are multi-select arrays (#397/#398), so
// this is every value crossed against every other value currently picked --
// e.g. a lead marked both Top and Bottom, and both Buff and Twink, yields
// all four Position x Body Type combos, not just one.
function leadComboTags(lead) {
  const out = new Set();
  if (!lead) return out;
  const positions = toPickArray(lead.position);
  const bodyTypes = toPickArray(lead.bodyType);
  const dynamics = toPickArray(lead.dynamic);
  const flag = lead.flag;
  positions.forEach((pos) => {
    bodyTypes.forEach((bt) => out.add(`${comboBodyTypeLabel(bt)} ${comboPositionLabel(pos)}`));
    dynamics.forEach((dyn) => out.add(`${comboDynamicLabel(dyn)} ${comboPositionLabel(pos)}`));
    if (flag) out.add(`${comboFlagLabel(flag)} ${comboPositionLabel(pos)}`);
  });
  bodyTypes.forEach((bt) => {
    dynamics.forEach((dyn) => out.add(`${comboBodyTypeLabel(bt)} ${comboDynamicLabel(dyn)}`));
  });
  return out;
}
// Reconciles e.customTags against what Position/Body Type/Dynamic/Flag
// currently imply across BOTH leads -- drops any managed combo tag that no
// longer applies to either lead, adds any that now do. Call after any
// change to either lead's position/bodyType/dynamic/flag.
function syncComboTags(e) {
  const target = new Set([
    ...leadComboTags(e.semi), ...leadComboTags(e.uke),
    ...leadStandaloneAttrTags(e.semi), ...leadStandaloneAttrTags(e.uke),
  ]);
  const managedUniverse = [...COMBO_TAG_UNIVERSE, ...STANDALONE_ATTR_TAG_UNIVERSE];
  e.customTags = (e.customTags || []).filter((t) => {
    const isManaged = managedUniverse.some((u) => u.toLowerCase() === t.toLowerCase());
    if (!isManaged) return true;
    return Array.from(target).some((tn) => tn.toLowerCase() === t.toLowerCase());
  });
  target.forEach((tn) => {
    if (!e.customTags.some((t) => t.toLowerCase() === tn.toLowerCase())) e.customTags.push(tn);
  });
}
// #464: her correction -- "it seems like the personality tags on the read
// item are still not completely matching the personality breakdown in manage
// tags." Plain tags she'd filed under Personality through the regular Tags
// "add a tag" flow (tropes like "Orphans"/"Roommates", physical details like
// "Glasses"/"Tattooed", manually-typed compounds like "Crybaby Top") were
// never part of the lead-attribute/CUSTOM_PERSONALITY_WORDS system, so they
// could never appear in the per-lead picker no matter which inner section
// they were filed into there. Her answer: show everything there too.
// Promoting a tag into CUSTOM_PERSONALITY_WORDS makes syncPersonalityTags()
// start treating it as "managed" -- which means it gets stripped off any
// entry where neither lead's customPersonality array references it yet
// (since nothing ever picked it through this UI). To avoid silently wiping
// that tag off every entry that currently has it, newly-promoted words get
// backfilled onto BOTH leads' customPersonality arrays first, for every
// entry that currently has them -- preserving the tag exactly as it already
// behaved (entry-wide, not attributed to one lead) while making it
// independently re-pickable per lead from here on. Runs once per app load;
// cheap/harmless to re-run since it only ever touches tags that aren't
// already promoted (true no-op once nothing new needs it).
async function ensurePersonalityWordsPromoted() {
  const managedUniverse = new Set([...STANDALONE_ATTR_TAG_UNIVERSE, ...COMBO_TAG_UNIVERSE].map((t) => t.toLowerCase()));
  const known = allKnownPersonalityWords();
  const counts = allTagCounts();
  const toPromote = Object.keys(counts).filter((t) => {
    if (isHiddenTag(t)) return false;
    if (managedUniverse.has(t.toLowerCase())) return false;
    if (known.has(t.toLowerCase())) return false;
    return sectionForTag(t) === 'Personality';
  });
  if (!toPromote.length) return;
  toPromote.forEach((w) => CUSTOM_PERSONALITY_WORDS.add(w));
  await idbPut(STORE_META, { key: 'customPersonalityWords', value: Array.from(CUSTOM_PERSONALITY_WORDS) });
  pushMetaField('customPersonalityWords', Array.from(CUSTOM_PERSONALITY_WORDS));
  for (const e of ALL_ENTRIES) {
    const tagsLower = (e.customTags || []).map((t) => t.toLowerCase());
    let touched = false;
    toPromote.forEach((w) => {
      const wl = w.toLowerCase();
      if (!tagsLower.includes(wl)) return;
      if (!e.semi) e.semi = {};
      if (!e.uke) e.uke = {};
      const semiArr = toPickArray(e.semi.customPersonality);
      const ukeArr = toPickArray(e.uke.customPersonality);
      const hasSemi = semiArr.some((x) => x.toLowerCase() === wl);
      const hasUke = ukeArr.some((x) => x.toLowerCase() === wl);
      if (hasSemi && hasUke) return;
      if (!hasSemi) e.semi.customPersonality = [...semiArr, w];
      if (!hasUke) e.uke.customPersonality = [...ukeArr, w];
      touched = true;
    });
    if (touched) await saveEntry(e, { silent: true });
  }
}
// Lets her add her own Manage Sections buckets (e.g. "Non Human", "Romance")
// beyond the 6 built-in ones. Case-insensitive dedupe against both the
// built-ins and any custom sections already created. Returns true on
// success, false if the name is blank or already exists (caller shows the
// message).
async function createTagSection(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return false;
  const existing = [...TAG_SECTION_ORDER, ...CUSTOM_TAG_SECTIONS].map((s) => s.toLowerCase());
  if (existing.includes(trimmed.toLowerCase())) return false;
  CUSTOM_TAG_SECTIONS.push(trimmed);
  await idbPut(STORE_META, { key: 'customTagSections', value: CUSTOM_TAG_SECTIONS });
  pushMetaField('customTagSections', CUSTOM_TAG_SECTIONS);
  return true;
}
// #462: her request -- a custom section she created can be deleted again.
// Only ever a custom one (not one of the 5 built-ins in TAG_SECTION_ORDER,
// which the rest of the app assumes always exist); the caller is expected
// to only ever show the delete control for a section that's actually in
// CUSTOM_TAG_SECTIONS. Every tag that was explicitly filed into this
// section (TAG_SECTION_OVERRIDES pointing at it) drops back to Unassigned
// instead of disappearing -- same "never silently lose a tag" rule as
// every other Manage Sections action.
async function deleteTagSection(name) {
  if (!CUSTOM_TAG_SECTIONS.some((s) => s === name)) return false;
  CUSTOM_TAG_SECTIONS = CUSTOM_TAG_SECTIONS.filter((s) => s !== name);
  await idbPut(STORE_META, { key: 'customTagSections', value: CUSTOM_TAG_SECTIONS });
  pushMetaField('customTagSections', CUSTOM_TAG_SECTIONS);
  if (Array.isArray(TAG_SECTION_CUSTOM_ORDER) && TAG_SECTION_CUSTOM_ORDER.length) {
    TAG_SECTION_CUSTOM_ORDER = TAG_SECTION_CUSTOM_ORDER.filter((s) => s !== name);
    await idbPut(STORE_META, { key: 'tagSectionCustomOrder', value: TAG_SECTION_CUSTOM_ORDER });
    pushMetaField('tagSectionCustomOrder', TAG_SECTION_CUSTOM_ORDER);
  }
  let overridesChanged = false;
  Object.keys(TAG_SECTION_OVERRIDES).forEach((key) => {
    if (TAG_SECTION_OVERRIDES[key] === name) { delete TAG_SECTION_OVERRIDES[key]; overridesChanged = true; }
  });
  if (overridesChanged) {
    await idbPut(STORE_META, { key: 'tagSectionOverrides', value: TAG_SECTION_OVERRIDES });
    pushMetaField('tagSectionOverrides', TAG_SECTION_OVERRIDES);
  }
  return true;
}
// Full, current list of Manage Sections buckets: the 6 built-ins plus
// whatever she's created herself, in HER order if she's rearranged them via
// the up/down arrows (TAG_SECTION_CUSTOM_ORDER), otherwise built-ins first
// then custom sections in creation order. A section in TAG_SECTION_CUSTOM_ORDER
// that no longer exists is dropped; one that exists but isn't in it yet
// (e.g. created on another device after the order was last saved) is
// appended at the end -- so this never loses or hides a section. Always use
// this (not TAG_SECTION_ORDER directly) when rendering/resolving sections.
function tagSectionOrder() {
  const base = [...TAG_SECTION_ORDER, ...CUSTOM_TAG_SECTIONS];
  let ordered;
  if (!Array.isArray(TAG_SECTION_CUSTOM_ORDER) || !TAG_SECTION_CUSTOM_ORDER.length) {
    ordered = base;
  } else {
    const baseSet = new Set(base);
    ordered = TAG_SECTION_CUSTOM_ORDER.filter((s) => baseSet.has(s));
    base.forEach((s) => { if (!ordered.includes(s)) ordered.push(s); });
  }
  // #402 used to force "Non Human" to always sit directly under "Smut"
  // here, recomputed on every call -- but that fought her manual Manage
  // Sections reordering: any up/down move that touched the Smut/Non Human
  // pair (or anything that would land right after Smut) got silently
  // snapped back on the very next render, which is the "can't move the
  // sections like intended" bug she reported (#430). Removed so a manual
  // reorder actually sticks; TAG_SECTION_CUSTOM_ORDER is the only source
  // of truth for section order now.
  return ordered;
}
// Moves a section one slot earlier (-1) or later (+1) in the Manage
// Sections order and persists it. No-op if it's already at that end.
async function moveTagSection(name, dir) {
  const order = tagSectionOrder();
  const idx = order.indexOf(name);
  if (idx < 0) return;
  const newIdx = idx + dir;
  if (newIdx < 0 || newIdx >= order.length) return;
  [order[idx], order[newIdx]] = [order[newIdx], order[idx]];
  TAG_SECTION_CUSTOM_ORDER = order;
  await idbPut(STORE_META, { key: 'tagSectionCustomOrder', value: TAG_SECTION_CUSTOM_ORDER });
  pushMetaField('tagSectionCustomOrder', TAG_SECTION_CUSTOM_ORDER);
}
async function dismissTagSuggestion(sig) {
  IGNORED_TAG_SUGGESTIONS.add(sig);
  const arr = Array.from(IGNORED_TAG_SUGGESTIONS);
  await idbPut(STORE_META, { key: 'ignoredTagSuggestions', value: arr });
  pushMetaField('ignoredTagSuggestions', arr);
}
// Strips blocked/deleted tag names out of a list of incoming tags (from a
// cross-reference pull, suggested match, etc.) before merging them into an
// entry, so they're never (re-)imported in the first place.
//
// #472: her recurring-duplicate-tags report ("cute, idiot and idiot-dummy,
// stoic, etc") traced back to here. The manual "+ Add Tag" box (see the
// Enter-key handler's `canonical` lookup below) already reuses whatever
// casing/spacing she already has for a tag instead of letting a fresh-typed
// variant sit beside it -- but this cross-reference path never did the same
// check, so any tag pulled in from Anime-Planet/MangaGo/Dramadex/MyAnimeList
// that happened to use different casing than what she already had ("jealous"
// scraped vs. her own "Jealous") landed as a brand-new, separate tag string
// instead of folding into the existing one. Merging duplicates in Tag
// Manager only ever fixed the pair in front of her at that moment -- the
// next reference pull on a different entry could (and did) reintroduce the
// same mismatch, which is why it kept coming back even though she'd merged
// before. Now it reuses the existing spelling the same way the manual box
// does, so a pull never creates a second copy of a tag she already has.
function sanitizeIncomingTags(tags) {
  const allGlobalTags = Object.keys(allTagCounts());
  return (tags || [])
    .filter((t) => !isHiddenTag(t))
    .map((t) => allGlobalTags.find((g) => normalizeTagKey(g) === normalizeTagKey(t)) || t);
}
async function recordDeletedTag(name) {
  DELETED_TAG_KEYS.add(normalizeTagKey(name));
  const arr = Array.from(DELETED_TAG_KEYS);
  await idbPut(STORE_META, { key: 'deletedTagKeys', value: arr });
  pushMetaField('deletedTagKeys', arr);
}
async function restoreDeletedTag(key) {
  DELETED_TAG_KEYS.delete(key);
  const arr = Array.from(DELETED_TAG_KEYS);
  await idbPut(STORE_META, { key: 'deletedTagKeys', value: arr });
  pushMetaField('deletedTagKeys', arr);
}

// One-time cleanup, run once per device (idempotent either way): strips the
// now-blocked "Favorite"/"BL"/"Yaoi"/"Manhwa"/"Webtoon(s)" tags out of every
// entry's stored tags, and for "Favorite" specifically, carries that meaning
// over into the real entry.favorite flag first so nothing is lost.
async function runFavoriteTagMigrationOnce() {
  try {
    const done = await idbGet(STORE_META, 'favoriteTagMigrationDone');
    if (done && done.value) return;
    let touched = 0;
    for (const e of ALL_ENTRIES) {
      let changed = false;
      const wasFavoriteTagged = [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === 'favorite' || normalizeTagKey(t) === 'favorites');
      if (wasFavoriteTagged && !e.favorite) { e.favorite = true; changed = true; }
      const stripBlocked = (list) => (list || []).filter((t) => !HIDDEN_TAG_KEYS.has(normalizeTagKey(t)));
      const newTags = stripBlocked(e.tags);
      const newCustom = stripBlocked(e.customTags);
      if (newTags.length !== (e.tags || []).length) { e.tags = newTags; changed = true; }
      if (newCustom.length !== (e.customTags || []).length) { e.customTags = newCustom; changed = true; }
      if (changed) { await saveEntry(e, { silent: true }); touched++; }
    }
    await idbPut(STORE_META, { key: 'favoriteTagMigrationDone', value: true });
    if (touched) console.log(`Favorite/blocked-tag migration: updated ${touched} entries.`);
  } catch (err) {
    console.error('Favorite tag migration failed:', err);
  }
}

// #345: one-time backfill (idempotent, run once per device like the
// migration above) that adds the commensurate flag tag to every entry
// that already had a green/red/black flag set before this feature
// existed, so search works immediately across the whole library instead
// of only for flags clicked after today.
async function runFlagTagBackfillOnce() {
  try {
    const done = await idbGet(STORE_META, 'flagTagBackfillDone');
    if (done && done.value) return;
    let touched = 0;
    for (const e of ALL_ENTRIES) {
      let changed = false;
      e.customTags = e.customTags || [];
      ['semi', 'uke'].forEach((who) => {
        const flag = e[who] && e[who].flag;
        if (!flag) return;
        const tn = flagTagName(flag, who);
        if (!e.customTags.some((t) => t.toLowerCase() === tn.toLowerCase())) {
          e.customTags.push(tn);
          changed = true;
        }
      });
      if (changed) { await saveEntry(e, { silent: true }); touched++; }
    }
    await idbPut(STORE_META, { key: 'flagTagBackfillDone', value: true });
    if (touched) console.log('Flag tag backfill: updated ' + touched + ' entries.');
  } catch (err) {
    console.error('Flag tag backfill failed:', err);
  }
}

// #438: one-time backfill (idempotent, same pattern as the flag backfill
// above) that adds every combo tag already implied by Position/Body
// Type/Dynamic/Flag picks made before this feature existed, so searching
// for e.g. "Muscle Top" or "Buff Omega" (now "Muscle Omega" per her call)
// works across her whole library immediately instead of only for picks
// made after today.
async function runComboTagBackfillOnce() {
  try {
    const done = await idbGet(STORE_META, 'comboTagBackfillDone');
    if (done && done.value) return;
    let touched = 0;
    for (const e of ALL_ENTRIES) {
      const before = (e.customTags || []).slice();
      e.customTags = e.customTags || [];
      syncComboTags(e);
      const after = e.customTags;
      const changed = before.length !== after.length || before.some((t, i) => t !== after[i]);
      if (changed) { await saveEntry(e, { silent: true }); touched++; }
    }
    await idbPut(STORE_META, { key: 'comboTagBackfillDone', value: true });
    if (touched) console.log('Combo tag backfill: updated ' + touched + ' entries.');
  } catch (err) {
    console.error('Combo tag backfill failed:', err);
  }
}

// #467: her catch -- "still not fixed," and rightly frustrated, because this
// is the SAME shape of bug as #438 above, just a step later. syncComboTags()
// started also writing the bare standalone Position/Body Type/Dynamic tags
// ("Top", "Muscle", "Alpha"...) back in #456 -- but runComboTagBackfillOnce()
// above already finished and flipped its 'comboTagBackfillDone' flag months
// before that, back when syncComboTags() only produced crossed combo tags
// ("Muscle Top"). That flag being permanently true means the backfill above
// never ran again, so any lead whose Position/Body Type/Dynamic was picked
// before #456 -- and hasn't been re-toggled since -- still has no bare
// standalone tag sitting in e.customTags at all: the entry-page picker shows
// it as "active" purely from the lead's own field, with nothing underneath
// for Manage Tags to ever find. Needs its own one-time flag (not reusing
// 'comboTagBackfillDone') so it actually runs now instead of being skipped
// as "already done."
async function runStandaloneAttrTagBackfillOnce() {
  try {
    const done = await idbGet(STORE_META, 'standaloneAttrTagBackfillDone');
    if (done && done.value) return;
    let touched = 0;
    for (const e of ALL_ENTRIES) {
      const before = (e.customTags || []).slice();
      e.customTags = e.customTags || [];
      syncComboTags(e);
      const after = e.customTags;
      const changed = before.length !== after.length || before.some((t, i) => t !== after[i]);
      if (changed) { await saveEntry(e, { silent: true }); touched++; }
    }
    await idbPut(STORE_META, { key: 'standaloneAttrTagBackfillDone', value: true });
    if (touched) console.log('Standalone attribute tag backfill: updated ' + touched + ' entries.');
  } catch (err) {
    console.error('Standalone attribute tag backfill failed:', err);
  }
}

// #467: her call -- since there's no separate Position/Physique/Dynamic
// filter UI depending on the auto-generated combo/standalone tags anymore,
// drop that automation entirely (it was the whole source of the "entry page
// doesn't match Manage Tags" chase in this session): every combo tag
// (Muscle Top, Black Bottom, ...) and bare attribute tag (Top, Alpha,
// Muscle, ...) currently sitting on any entry gets converted, once, into a
// normal CUSTOM_PERSONALITY_WORDS word -- backed by a real per-lead
// customPersonality entry so it's freely manageable/removable from here on,
// exactly like any tag she'd typed in by hand -- instead of being silently
// added/removed by whatever she picks in the Position/Body Type/Dynamic/Flag
// pickers (that live sync is removed separately, see the two now-missing
// syncComboTags() calls in the click-wiring below and the flag-pick
// handler). Runs after the two backfills above, so anything implied by a
// lead's current fields but never yet materialized into a real tag gets
// swept in before being frozen as a regular one. A combo/attribute tag is
// attributed to whichever lead(s) its OWN fields currently imply it for; if
// neither lead's fields imply it anymore (already stale/desynced before this
// ran), it's kept on both rather than guessed away.
async function convertAutomatedAttrTagsToRegularOnce() {
  try {
    const done = await idbGet(STORE_META, 'automatedAttrTagsConverted');
    if (done && done.value) return;
    const managedUniverse = new Set([...COMBO_TAG_UNIVERSE, ...STANDALONE_ATTR_TAG_UNIVERSE].map((t) => t.toLowerCase()));
    let newWords = false;
    for (const e of ALL_ENTRIES) {
      const tags = e.customTags || [];
      const managedPresent = tags.filter((t) => managedUniverse.has(t.toLowerCase()));
      if (!managedPresent.length) continue;
      if (!e.semi) e.semi = {};
      if (!e.uke) e.uke = {};
      const semiImplied = new Set([...leadComboTags(e.semi), ...leadStandaloneAttrTags(e.semi)].map((t) => t.toLowerCase()));
      const ukeImplied = new Set([...leadComboTags(e.uke), ...leadStandaloneAttrTags(e.uke)].map((t) => t.toLowerCase()));
      let touched = false;
      managedPresent.forEach((w) => {
        if (!CUSTOM_PERSONALITY_WORDS.has(w)) { CUSTOM_PERSONALITY_WORDS.add(w); newWords = true; }
        const wl = w.toLowerCase();
        const impliedForSemi = semiImplied.has(wl);
        const impliedForUke = ukeImplied.has(wl);
        const neitherImplies = !impliedForSemi && !impliedForUke;
        const semiArr = toPickArray(e.semi.customPersonality);
        const ukeArr = toPickArray(e.uke.customPersonality);
        const hasSemi = semiArr.some((x) => x.toLowerCase() === wl);
        const hasUke = ukeArr.some((x) => x.toLowerCase() === wl);
        if ((impliedForSemi || neitherImplies) && !hasSemi) { e.semi.customPersonality = [...semiArr, w]; touched = true; }
        if ((impliedForUke || neitherImplies) && !hasUke) { e.uke.customPersonality = [...ukeArr, w]; touched = true; }
      });
      if (touched) await saveEntry(e, { silent: true });
    }
    if (newWords) {
      await idbPut(STORE_META, { key: 'customPersonalityWords', value: Array.from(CUSTOM_PERSONALITY_WORDS) });
      pushMetaField('customPersonalityWords', Array.from(CUSTOM_PERSONALITY_WORDS));
    }
    await idbPut(STORE_META, { key: 'automatedAttrTagsConverted', value: true });
  } catch (err) {
    console.error('Automated attribute tag conversion failed:', err);
  }
}
// #470: her catch -- "i dont see the basics tags in the manage tags page."
// Top/Bottom/Alpha/Omega/Muscle/Twink were correctly filed into the Basics
// inner section with a Personality override, but all six were still sitting
// in USER_HIDDEN_TAG_KEYS from back when they were only ever automated tags
// shown exclusively through the dedicated Position/Body Type/Dynamic
// pickers -- isHiddenTag() filters a tag out of Manage Tags before it's ever
// sorted into a section, so no amount of correct filing could make them
// show up. One-time unhide, guarded the same way as the other migrations.
async function unhideBasicsAttrTagsOnce() {
  try {
    const done = await idbGet(STORE_META, 'basicsAttrTagsUnhidden');
    if (done && done.value) return;
    const keys = STANDALONE_ATTR_TAG_UNIVERSE.map((w) => normalizeTagKey(w));
    let changed = false;
    keys.forEach((key) => {
      if (USER_HIDDEN_TAG_KEYS.has(key)) {
        USER_HIDDEN_TAG_KEYS.delete(key);
        TAG_HIDE_TS[key] = Date.now();
        changed = true;
      }
    });
    if (changed) {
      await idbPut(STORE_META, { key: 'userHiddenTagKeys', value: Array.from(USER_HIDDEN_TAG_KEYS) });
      await idbPut(STORE_META, { key: 'tagHideTs', value: TAG_HIDE_TS });
      pushMetaFields({ userHiddenTagKeys: Array.from(USER_HIDDEN_TAG_KEYS), tagHideTs: TAG_HIDE_TS });
    }
    await idbPut(STORE_META, { key: 'basicsAttrTagsUnhidden', value: true });
  } catch (err) {
    console.error('Basics attribute tag unhide failed:', err);
  }
}

// #472: one-time cleanup for the duplicate-tag casing/spacing bug (see
// sanitizeIncomingTags' comment for the root cause this is paired with --
// that fix stops NEW duplicates from forming; this collapses the ones
// already sitting in the library, like Cute/cute, Stoic/stoic, CEO/Ceo,
// Contract Marriage/Contract marriage, Roommates/room mates). For every
// group of tag strings that share a normalizeTagKey, picks whichever
// spelling is already used on the most entries (ties broken alphabetically,
// so it's deterministic) and rewrites every entry to use only that
// spelling -- same "pick a canonical form" idea as her own Suggestions-box
// merges, just covering the whole library in one idempotent pass instead of
// needing her to find and merge each pair by hand.
async function runTagCaseDedupeOnce() {
  try {
    const done = await idbGet(STORE_META, 'tagCaseDedupeDone');
    if (done && done.value) return;
    const counts = allTagCounts();
    const byKey = {};
    Object.keys(counts).forEach((name) => {
      const key = normalizeTagKey(name);
      (byKey[key] || (byKey[key] = [])).push(name);
    });
    const canonicalFor = {};
    Object.keys(byKey).forEach((key) => {
      const variants = byKey[key];
      if (variants.length < 2) return;
      variants.sort((a, b) => (counts[b] - counts[a]) || a.localeCompare(b));
      canonicalFor[key] = variants[0];
    });
    if (Object.keys(canonicalFor).length) {
      const fix = (list) => {
        if (!list || !list.length) return { list, changed: false };
        let changed = false;
        const out = [];
        list.forEach((t) => {
          const canon = canonicalFor[normalizeTagKey(t)];
          const val = canon || t;
          if (val !== t) changed = true;
          if (!out.includes(val)) out.push(val);
        });
        return { list: out, changed };
      };
      let touched = 0;
      for (const e of ALL_ENTRIES) {
        const tagsFix = fix(e.tags);
        const customFix = fix(e.customTags);
        if (tagsFix.changed || customFix.changed) {
          e.tags = tagsFix.list;
          e.customTags = customFix.list;
          await saveEntry(e, { silent: true });
          touched++;
        }
      }
      if (touched) console.log(`Tag case-dedupe: cleaned up ${touched} entries.`, canonicalFor);
    }
    await idbPut(STORE_META, { key: 'tagCaseDedupeDone', value: true });
  } catch (err) {
    console.error('Tag case-dedupe migration failed:', err);
  }
}

// #473: one-time backfill for her "Personality dropdown doesn't match Manage
// Sections" report. Root cause: Manage Sections' Personality bucket lists
// every tag sectionForTag() resolves to Personality (which includes ones she
// dragged there by hand, via setTagSectionOverride), but the per-lead
// Personality picker only ever offered words out of CUSTOM_PERSONALITY_WORDS
// -- a drag-and-drop move never touched that pool, so a tag could be
// correctly filed under Personality and still be invisible as something she
// could actually pick for a Main Character/Main Lead. setTagSectionOverride
// itself is fixed above to keep them in sync for every move from now on;
// this is the one-time catch-up for tags that were already filed there
// before that fix existed.
async function runPersonalitySectionSyncOnce() {
  try {
    const done = await idbGet(STORE_META, 'personalitySectionSyncDone');
    if (done && done.value) return;
    const counts = allTagCounts();
    const known = new Set(Array.from(CUSTOM_PERSONALITY_WORDS).map((w) => w.toLowerCase()));
    let added = 0;
    Object.keys(counts).forEach((name) => {
      if (isHiddenTag(name)) return;
      if (known.has(name.toLowerCase())) return;
      if (sectionForTag(name) !== 'Personality') return;
      CUSTOM_PERSONALITY_WORDS.add(name);
      known.add(name.toLowerCase());
      DELETED_PERSONALITY_WORD_KEYS.delete(normalizeTagKey(name));
      DELETED_PERSONALITY_WORD_TS[normalizeTagKey(name)] = Date.now();
      added++;
    });
    if (added) {
      await persistPersonalityWordState();
      console.log(`Personality section sync: added ${added} already-filed tag(s) to the picker's word pool.`);
    }
    await idbPut(STORE_META, { key: 'personalitySectionSyncDone', value: true });
  } catch (err) {
    console.error('Personality section sync migration failed:', err);
  }
}

// #476: her catch -- "jealous shows up 2x in the [Personality] dropdown but
// Manage Tags only shows it once." Root cause: the Firestore meta merge
// above (customPersonalityWords) used to be a plain, case-SENSITIVE Set
// union (fixed above, this turn), so "Jealous" and "jealous" -- picked on
// different entries, likely from different devices/sessions over time --
// both got stuck in CUSTOM_PERSONALITY_WORDS permanently. pruneUnusedCustom-
// PersonalityWords() couldn't catch this either: it checks usage by
// normalizeTagKey, which collapses "Jealous"/"jealous" to the same key, so
// as long as EITHER casing was picked anywhere it considered BOTH "in use"
// forever. One-time cleanup: for every case-duplicate group in the pool,
// if only one casing is actually a real, visible tag (allTagCounts() > 0)
// pick that one as canonical and fold the other's picks into it everywhere
// it's used. If MORE than one casing is independently real (e.g. she had
// "Facial Hair" on one entry and "facial hair" on another -- both genuinely
// hers, not a ghost), that's an actual merge decision, not a casing
// accident -- leave it alone rather than guess, and let her resolve it
// deliberately with the new "Check a Tag for Duplicates" panel or a tag's
// own 🔀 merge button.
async function runPersonalityCaseDedupeOnce() {
  try {
    const done = await idbGet(STORE_META, 'personalityCaseDedupeDone');
    if (done && done.value) return;
    const counts = allTagCounts();
    const byLower = {};
    Array.from(CUSTOM_PERSONALITY_WORDS).forEach((w) => {
      (byLower[w.toLowerCase()] = byLower[w.toLowerCase()] || []).push(w);
    });
    const ambiguous = [];
    let foldedGroups = 0;
    for (const variants of Object.values(byLower)) {
      if (variants.length < 2) continue;
      const ranked = variants.map((w) => ({ w, count: counts[w] || 0 })).sort((a, b) => b.count - a.count);
      if (ranked.filter((r) => r.count > 0).length > 1) { ambiguous.push(variants); continue; }
      const canonical = ranked[0].w;
      const staleWords = variants.filter((w) => w !== canonical);
      for (const staleWord of staleWords) {
        for (const e of ALL_ENTRIES) {
          let changed = false;
          ['uke', 'semi'].forEach((who) => {
            if (!e[who]) return;
            const arr = toPickArray(e[who].customPersonality);
            if (arr.includes(staleWord)) {
              e[who].customPersonality = Array.from(new Set(arr.map((x) => (x === staleWord ? canonical : x))));
              changed = true;
            }
          });
          if (changed) { syncPersonalityTags(e); await saveEntry(e); }
        }
        CUSTOM_PERSONALITY_WORDS.delete(staleWord);
      }
      foldedGroups++;
    }
    if (foldedGroups) {
      await persistPersonalityWordState();
      console.log(`Personality case-dedupe: folded ${foldedGroups} case-duplicate word(s) in the picker's pool.`);
    }
    if (ambiguous.length) {
      console.log('Personality case-dedupe: left these for manual merge (more than one casing has real tag data):', ambiguous);
    }
    await idbPut(STORE_META, { key: 'personalityCaseDedupeDone', value: true });
  } catch (err) {
    console.error('Personality case-dedupe migration failed:', err);
  }
}

// #481: one-time migration for the new Database > History list -- her "can
// you build this retroactively?" question. completedAt was only ever
// stamped going forward, the moment a read's shelf was actually CHANGED to
// Completed (or now Discontinued) through the app's own shelf picker --
// anything already sitting on one of those shelves before that stamping
// code existed, or that's never been touched since, has no completedAt on
// file at all, so it would be invisible to History despite plainly
// belonging there. saveEntry() already knows how to fill in a sensible
// fallback (updatedAt, else createdAt) for exactly this case -- this just
// forces that fallback to actually get written for every entry that
// qualifies and doesn't have it yet, instead of waiting for her to happen
// to re-save each one by hand. silent:true so this doesn't bump updatedAt
// itself or flood the homepage Recents row with hundreds of entries all
// "updated" in the same second.
async function runCompletedAtBackfillOnce() {
  try {
    const done = await idbGet(STORE_META, 'completedAtBackfillDone');
    if (done && done.value) return;
    let changed = 0;
    for (const e of ALL_ENTRIES) {
      if (FINISHED_SHELVES.includes(e.shelf) && !e.completedAt) {
        e.completedAt = e.updatedAt || e.createdAt || new Date().toISOString();
        await saveEntry(e, { silent: true });
        changed++;
      }
    }
    await idbPut(STORE_META, { key: 'completedAtBackfillDone', value: true });
    if (changed) console.log(`History backfill: stamped completedAt on ${changed} existing Completed/Discontinued read(s).`);
  } catch (err) {
    console.error('completedAt backfill migration failed:', err);
  }
}

// #419: one-time migration (idempotent, same pattern as the two above) that
// merges Awards into Playlists per her request -- she said the two were
// redundant and wanted to keep only Playlists. Collection membership
// (e.collections) is stored kind-agnostically by collection id, so this is
// just a `kind` field flip on the existing collection rows, not a rewrite of
// every entry: anything that was in an Award still shows up under Playlists
// afterward with zero membership changes. Runs in boot(), right after
// COLLECTIONS is loaded from idb, so it's done before the first render.
async function runAwardToPlaylistMigrationOnce() {
  try {
    const done = await idbGet(STORE_META, 'awardToPlaylistMigrationDone');
    if (done && done.value) return;
    const changedIds = [];
    Object.values(COLLECTIONS).forEach((c) => {
      if (c && c.kind === 'award') { c.kind = 'playlist'; changedIds.push(c.id); }
    });
    if (changedIds.length) await persistCollections(changedIds);
    await idbPut(STORE_META, { key: 'awardToPlaylistMigrationDone', value: true });
    if (changedIds.length) console.log(`Award/Playlist merge: converted ${changedIds.length} award(s) to playlists.`);
  } catch (err) {
    console.error('Award to playlist migration failed:', err);
  }
}

// #426: one-time migration for her "merge Couple tags into Personality"
// request. 'Couple' is dropped from TAG_SECTION_ORDER (see below) so the
// Tags container no longer shows that section header at all; every tag
// that already had a real reads on it and resolved to 'Couple' (the
// 150-ish-keyword TAG_SECTIONS map, plus any of her own
// TAG_SECTION_OVERRIDES pointing somewhere Couple-aliased) gets its exact
// stored spelling added to CUSTOM_PERSONALITY_WORDS as a new pickable
// Personality word, going forward. Per her explicit answer, this does NOT
// touch any entry's data at all: existing e.tags/e.customTags are left
// completely alone (so nothing is deleted off any read), and no read gets
// auto-checked for that word on either lead -- she's reassigning those by
// hand. Only ACTUALLY-USED tag text is migrated (via allTagCounts()), not
// every keyword in the static map, so the pool isn't flooded with words
// she's never once used. sectionForTag()'s own "resolve, else fall back to
// General" safety net means this is non-destructive even if something here
// goes wrong -- an entry's existing Couple-ish tags just render under
// General from now on, same as the old Themes merge did.
async function runCoupleToPersonalityMigrationOnce() {
  try {
    const done = await idbGet(STORE_META, 'coupleToPersonalityMigrationDone');
    if (done && done.value) return;
    const added = [];
    // Resolved inline against a SNAPSHOT of the old alias chain (not the
    // current TAG_SECTION_ALIASES, which now points Appearance/Tropes/
    // Occupation straight at General instead of at the now-gone Couple) and
    // not via sectionForTag() either, so this still correctly finds every
    // tag that USED TO mean 'Couple' -- directly, or via Appearance/Tropes/
    // Occupation having been folded into it earlier -- even though both
    // changes above land in this same deploy.
    const OLD_COUPLE_ALIASES = new Set(['Couple', 'Appearance', 'Tropes', 'Occupation']);
    Object.keys(allTagCounts()).forEach((t) => {
      const key = normalizeTagKey(t);
      const raw = TAG_SECTION_OVERRIDES[key] || TAG_SECTIONS[key] || 'General';
      if (!OLD_COUPLE_ALIASES.has(raw)) return;
      const label = capTag(t);
      if (Array.from(CUSTOM_PERSONALITY_WORDS).some((w) => w.toLowerCase() === label.toLowerCase())) return;
      CUSTOM_PERSONALITY_WORDS.add(label);
      added.push(label);
    });
    if (added.length) await persistPersonalityWordState();
    await idbPut(STORE_META, { key: 'coupleToPersonalityMigrationDone', value: true });
    if (added.length) console.log(`Couple/Personality merge: migrated ${added.length} tag(s) into the Personality word pool.`, added);
  } catch (err) {
    console.error('Couple to Personality migration failed:', err);
  }
}

// "On HD" is the tag the HD-match tool (and the HD-scan import) uses to mark
// a title as physically saved on the Yaoi Drive. Matched case/spacing-agnostic
// via normalizeTagKey so a rename like "on hd" or "On-HD" still counts.
const ON_DRIVE_TAG_KEY = 'onhd';
function isOnDrive(e) {
  return [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === ON_DRIVE_TAG_KEY);
}
const HENTAI_TAG_KEY = 'hentai';
function isHentai(e) {
  return [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === HENTAI_TAG_KEY);
}
const ARTWORK_TAG_KEY = 'artwork';
function isArtwork(e) {
  return [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === ARTWORK_TAG_KEY);
}
const FAVORITE_TAG_KEY = 'favorite';
const BW_STYLE_TAG_KEY = 'bwcoloring';
function isBWStyle(e) {
  return [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === BW_STYLE_TAG_KEY);
}
const COLOR_STYLE_TAG_KEY = 'color';
function isColorStyle(e) {
  return [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === COLOR_STYLE_TAG_KEY);
}

function topTags(entries) {
  const counts = {};
  entries.forEach((e) => (e.tags || []).concat(e.customTags || []).forEach((t) => {
    const v = String(t || '').trim();
    if (!v || v.toLowerCase() === 'nan' || v.toLowerCase() === 'none' || isHiddenTag(v)) return;
    counts[v] = (counts[v] || 0) + 1;
  }));
  // Show every real tag, alphabetically, so nothing is hidden behind a top-N cutoff.
  return Object.keys(counts).sort((a, b) => a.localeCompare(b));
}

function renderCoverCard(e, reviewMode) {
  const isSuggested = !e.coverUrl && e.suggestedMatch && e.suggestedMatch.coverUrl;
  const coverSrc = e.coverUrl || (e.suggestedMatch ? e.suggestedMatch.coverUrl : null);
  const cover = coverSrc
    ? `<img src="${escapeHtml(coverSrc)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" style="${isSuggested ? 'opacity:.55' : ''}" onerror="this.parentElement.innerHTML='<div class=\\'cover-placeholder\\'>${themeIcon()}</div>'">`
    : `<div class="cover-placeholder">${themeIcon()}</div>`;
  const flagColor = e.semi && e.semi.flag ? FLAG_HEX[e.semi.flag] : (e.uke && e.uke.flag ? FLAG_HEX[e.uke.flag] : null);
  // Cards in the Suggested Matches row open the quick-review carousel modal
  // instead of the full detail page — that's the whole point of the row.
  // Top-right badge stacks favorite + hentai together (instead of the old
  // reading/watching format icon, which wasn't very useful at a glance);
  // bottom-right now shows on-HD status instead.
  const topBadges = `${e.favorite ? '💜' : ''}${isHentai(e) ? '💦' : ''}`;
  return `
    <div class="cover-card" ${reviewMode ? `data-review-match="${e.id}"` : `data-open-entry="${e.id}"`}>
      <div class="cover-thumb">
        ${cover}
        ${topBadges ? `<div class="cover-fav-badge">${topBadges}</div>` : ''}
        ${isSuggested ? '<div class="cover-fav-badge" style="right:auto;left:5px;" title="Suggested match, unconfirmed">🔎</div>' : ''}
        ${isOnDrive(e) ? '<div class="cover-format-badge" title="On HD">💾</div>' : ''}
        ${flagColor ? `<div class="cover-flag-dot"><span style="color:${flagColor}">&#9873;</span></div>` : ''}
      </div>
      <div class="cover-title">${escapeHtml(e.title)}</div>
      ${e.author ? `<div class="cover-sub">${escapeHtml(formatNames(e.author))}</div>` : ''}
    </div>`;
}

// Homepage shelf/suggested-matches sections — the header is a toggle (tap
// to expand/collapse, state remembered per-row in HOME_COLLAPSED_SECTIONS,
// synced like every other UI toggle in the app), same idea as the "Hide
// Filters" toggle above the filter panel.
// #471: her catch -- the #455/#457 carousel (fixed 6-wide grid + side
// arrows, every homepage section) squeezed every cover down to fit beside
// the arrows, especially bad on mobile. Only Recents keeps the arrow
// carousel now (it's the one section she actually wants to page through);
// everything else (each Shelf row, Suggested Matches, Playlists) goes back
// to the plain capped grid + "Show all" button from before #455.
function homeSectionHtml(rowId, title, count, innerHtml) {
  const collapsed = HOME_COLLAPSED_SECTIONS.has(rowId);
  const body = !Array.isArray(innerHtml) ? `<div class='cover-grid'>${innerHtml}</div>`
    : rowId === 'row-recents' ? homeCarouselBodyHtml(rowId, innerHtml)
    : homeCappedGridHtml(rowId, innerHtml);
  return `
    <div class='panel home-section-panel'>
      <div class='panel-title-row home-section-title' data-toggle-home-section='${rowId}' style='cursor:pointer;'>
        <div class='panel-title'><span class='home-section-chevron'>${collapsed ? '▸' : '▾'}</span> ${escapeHtml(title)} <span style='opacity:.7;font-weight:600;'>(${count})</span></div>
      </div>
      <div class='home-section-body ${collapsed ? 'collapsed' : ''}' id='${rowId}'>
        ${body}
      </div>
    </div>`;
}
// #457 (then #471): Recents is the one homepage section that still pages
// through its contents one batch of 6 at a time with side arrows.
const HOME_CAROUSEL_PAGE_SIZE = 6;
function homeCarouselBodyHtml(rowId, items, extraHtml) {
  if (!items.length) return `<div class="home-carousel-row">${extraHtml || ''}</div>`;
  const pageCount = Math.ceil(items.length / HOME_CAROUSEL_PAGE_SIZE);
  let idx = HOME_CAROUSEL_INDEX[rowId] || 0;
  if (idx > pageCount - 1) idx = pageCount - 1;
  if (idx < 0) idx = 0;
  HOME_CAROUSEL_INDEX[rowId] = idx;
  const start = idx * HOME_CAROUSEL_PAGE_SIZE;
  const end = Math.min(start + HOME_CAROUSEL_PAGE_SIZE, items.length);
  const pageItems = items.slice(start, end).join('');
  return `
    <div class="home-carousel-wrap">
      <div class="home-carousel-row">
        ${extraHtml || ''}
        <button type="button" class="home-carousel-arrow" data-carousel-home-prev="${rowId}" ${idx <= 0 ? 'disabled' : ''}>‹</button>
        <div class="home-carousel-viewport home-carousel-grid">${pageItems}</div>
        <button type="button" class="home-carousel-arrow" data-carousel-home-next="${rowId}" ${idx >= pageCount - 1 ? 'disabled' : ''}>›</button>
      </div>
      ${pageCount > 1 ? `<div class="home-carousel-counter">${start + 1}–${end} / ${items.length}</div>` : ''}
    </div>`;
}
// #471: her request -- every homepage container except Recents goes back
// to the plain responsive card grid (same .cover-grid used on the Playlist
// detail page), capped at HOME_SECTION_CAP items with a "Show all" button
// to reveal the rest -- the actual pre-#455 design. HOME_SECTION_CAP/
// HOME_EXPANDED_SECTIONS and the [data-home-show-all] click handler were
// never removed when #455 replaced this with the carousel (just
// disconnected), so this just reconnects them. Covers already lazy-load
// (loading="lazy" in renderCoverCard), so this cap is about keeping the
// number of DOM nodes painted on first load small for a section that could
// genuinely run into the hundreds (Plan to Read, say) -- "Show all" only
// ever builds the rest once she actually taps it. (HOME_SECTION_CAP is
// declared up near HOME_EXPANDED_SECTIONS, where it's always been.)
function homeCappedGridHtml(rowId, items, extraHtml) {
  const expanded = HOME_EXPANDED_SECTIONS.has(rowId);
  const shown = expanded ? items : items.slice(0, HOME_SECTION_CAP);
  const showAllBtn = !expanded && items.length > HOME_SECTION_CAP
    ? `<button type="button" class="ref-btn home-show-all-btn" data-home-show-all="${rowId}">Show all ${items.length} ›</button>`
    : '';
  return `<div class='cover-grid'>${extraHtml || ''}${shown.join('')}</div>${showAllBtn}`;
}

// Permanent homepage section, sitting right below Suggested Matches and
// above the shelf rows — the 20 reads with the most recent updatedAt
// (any save bumps it: edits, new ratings, tags, attached photos, a fresh
// suggested match, etc.), so whatever she was just working on is one tap
// away instead of buried in the full shelf grid. Same collapsible-section
// treatment as every other homepage row.
const RECENTS_COUNT = 20;
function recentsSectionHtml(entries) {
  const recents = entries
    .slice()
    .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
    .slice(0, RECENTS_COUNT);
  if (!recents.length) return '';
  return homeSectionHtml('row-recents', '🕒 Recents', recents.length, recents.map((e) => renderCoverCard(e)));
}

/* ---------------------------------------------------------------------- */
/* PLAYLISTS (user-made "blue" collections)                                */
/* ---------------------------------------------------------------------- */
// #419: Awards used to be a second collection "kind" alongside Playlists --
// she said they were redundant and asked to merge them, keeping only
// Playlists. runAwardToPlaylistMigrationOnce() (below runFlagTagBackfillOnce)
// flips every existing kind:'award' row over to kind:'playlist' once, after
// which 'award' is retired everywhere (filters, dropdowns, the Tag Manager
// tab, icon/label branches) -- Playlists is the only collection kind left.
// Registry of every playlist: { [id]: { id, kind, name, order,            */
// deleted, system } }. Which reads are IN a collection is stored on the   */
// read itself (e.collections = [id, ...]) -- same idea as tags, so a read */
// can sit in any number of them and that membership syncs with the read's */
// normal per-entry Firestore doc. Ids (not names) are stored on reads so  */
// renaming a playlist never has to rewrite hundreds of entries.           */
//
// The registry syncs through the meta doc with PER-KEY timestamps
// (COLLECTIONS_TS), the same fix used for IMAGE_TAG_MAP: a whole-map
// "last write wins" would let one device creating playlist A silently
// wipe out playlist B that another device just created. Deletions are a
// `deleted: true` tombstone (not a removed key) for the same reason the
// entry deletions use tombstones -- otherwise a stale device would
// resurrect it.
//
// Three built-in "system" playlists (Favorites / Artwork / Funny) aren't
// stored membership lists at all: they're live views of the existing
// Favorite toggle, Artwork toggle and Funny tag, so marking a read
// Favorite anywhere in the app puts it in that row automatically. Adding
// or removing a read from one of them just flips that underlying tag.
let COLLECTIONS = {};
let COLLECTIONS_TS = {};
// #424: NSFW and On HD added as system playlists alongside Favorites/Artwork
// -- she pointed out these four ("flags") were really just playlists wearing
// a different hat: a dedicated homepage "Flag" dropdown AND, for two of the
// four (Favorites/Artwork), ALSO a Playlist entry, same underlying tag,
// shown in two different places. Giving NSFW/On HD the same system-playlist
// treatment as Favorites/Artwork/Funny means all four now live in exactly
// one place (the Playlist dropdown), and nothing about their own toggle
// buttons elsewhere (Stats Flags row, cover-card quick actions) changes --
// those still just flip the same tag, which this view picks up automatically.
const SYSTEM_COLLECTIONS = [
  { id: 'sys-favorites', name: 'Favorites', tagKey: 'favorite', tagName: 'Favorite' },
  { id: 'sys-artwork', name: 'Artwork', tagKey: 'artwork', tagName: 'Artwork' },
  { id: 'sys-funny', name: 'Funny', tagKey: 'funny', tagName: 'Funny' },
  { id: 'sys-onhd', name: 'On HD', tagKey: 'onhd', tagName: 'On HD' },
  { id: 'sys-hentai', name: 'NSFW', tagKey: 'hentai', tagName: 'Hentai', nsfwOnly: true },
];
// #410: COLL_ADD_KIND/NOTES_PICK_OPEN/STATS_FLAGS_OPEN all folded into
// OPEN_DROPDOWN_ID (declared up near the other top-level dropdown-state --
// see its comment there) -- keys 'coll:playlist'/'coll:award',
// 'lead:<who>:<field>', and 'stats-flags' respectively.
let COLL_EDIT_MODE = false; // playlist page: show the remove (x) buttons on covers

function ensureSystemCollections() {
  SYSTEM_COLLECTIONS.forEach((s, i) => {
    if (!COLLECTIONS[s.id]) COLLECTIONS[s.id] = { id: s.id, kind: 'playlist', name: s.name, order: i, deleted: false, system: true };
  });
}
function systemDef(id) { return SYSTEM_COLLECTIONS.find((s) => s.id === id) || null; }
function collectionsOfKind(kind) {
  ensureSystemCollections();
  return Object.values(COLLECTIONS)
    .filter((c) => c && !c.deleted && c.kind === kind)
    .sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name)));
}
// Hidden works the same as it does for tags: keeps a playlist/award out of
// the homepage rows and the entry-detail "add" picker, without touching its
// membership data. System collections (Favorites/Artwork/Funny/On HD/NSFW)
// can't be hidden -- they're just live views of an existing tag, not a real
// list. The NSFW system playlist additionally never shows at all while
// she's in SFW mode, same as every other NSFW-only control in the app.
function activeCollectionsOfKind(kind) {
  return collectionsOfKind(kind).filter((c) => {
    if (c.hidden) return false;
    const sys = systemDef(c.id);
    if (sys && sys.nsfwOnly && isSFW()) return false;
    return true;
  });
}
function hiddenCollectionsOfKind(kind) { return collectionsOfKind(kind).filter((c) => c.hidden); }
async function setCollectionHidden(c, hidden) {
  if (systemDef(c.id)) return;
  c.hidden = hidden;
  await persistCollections([c.id]);
}
// Shared by both the standalone collection page (Rename/Delete buttons) and
// the Awards/Playlists Manage tab, so there's one implementation instead of
// two copies that can drift apart.
// `onBeforeRender` is an optional callback (e.g. the tag manager's
// keepTagSearch) run right before the render() that follows a save -- lets
// callers preserve their own state across this modal's re-render without
// this shared helper needing to know what that state is.
function openRenameCollectionModal(c, onBeforeRender) {
  openModal(`
    <h3>Rename</h3>
    <div class="field-row"><input type="text" id="coll-rename-input" value="${escapeHtml(c.name)}" autocomplete="off"></div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button><button class="btn-primary" id="coll-rename-save">Save</button></div>`, { centered: true });
  const inp = document.getElementById('coll-rename-input');
  const save = async () => {
    const v = inp.value.trim();
    if (!v) return;
    c.name = v;
    await persistCollections([c.id]);
    closeModal();
    if (onBeforeRender) onBeforeRender();
    render();
  };
  document.getElementById('coll-rename-save').onclick = save;
  inp.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } };
  // #443: openModal() sets the modal's innerHTML synchronously, so the input
  // already exists the instant this line runs -- focusing it right here,
  // still inside the original tap's own handler, is what actually gets the
  // keyboard to pop up on her phone. The old setTimeout(...,50) pushed the
  // focus() call out past the tap's own call stack, which iOS Safari quietly
  // refuses to treat as "the result of a user gesture" -- it would set
  // document.activeElement but never raise the keyboard, which is exactly
  // the "cursor isn't actually in the text box" she kept running into.
  inp.focus();
}
async function deleteCollectionFlow(c) {
  if (!(await confirmModal('Delete "' + c.name + '"? The reads themselves stay in your journal.', 'DELETE'))) return false;
  c.deleted = true;
  await persistCollections([c.id]);
  showToast('Deleted');
  return true;
}
async function moveCollection(c, dir) {
  const sibs = collectionsOfKind(c.kind);
  const i = sibs.findIndex((x) => x.id === c.id);
  const j = i + dir;
  if (i === -1 || j < 0 || j >= sibs.length) return;
  [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
  sibs.forEach((x, k) => { x.order = k; });
  await persistCollections(sibs.map((x) => x.id));
}
function entryHasTagKey(e, key) {
  return [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === key);
}
function collectionMembers(c) {
  const sys = systemDef(c.id);
  if (sys) return ALL_ENTRIES.filter((e) => entryHasTagKey(e, sys.tagKey));
  return ALL_ENTRIES.filter((e) => (e.collections || []).includes(c.id));
}
function entryCollections(e, kind) {
  return collectionsOfKind(kind).filter((c) => {
    const sys = systemDef(c.id);
    return sys ? entryHasTagKey(e, sys.tagKey) : (e.collections || []).includes(c.id);
  });
}
async function persistCollections(changedIds) {
  const now = Date.now();
  (changedIds || []).forEach((id) => { COLLECTIONS_TS[id] = now; });
  await idbPut(STORE_META, { key: 'collections', value: COLLECTIONS });
  await idbPut(STORE_META, { key: 'collectionsTs', value: COLLECTIONS_TS });
  pushMetaFields({ collections: COLLECTIONS, collectionsTs: COLLECTIONS_TS });
}
async function createCollection(kind, name) {
  name = String(name || '').trim();
  if (!name) return null;
  const existing = collectionsOfKind(kind).find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  const id = uid('pl'); // #419: 'award' kind retired, always a playlist id now
  const maxOrder = collectionsOfKind(kind).reduce((m, c) => Math.max(m, c.order || 0), -1);
  COLLECTIONS[id] = { id, kind, name, order: maxOrder + 1, deleted: false };
  await persistCollections([id]);
  return COLLECTIONS[id];
}
async function addEntryToCollection(e, c) {
  const sys = systemDef(c.id);
  if (sys) {
    if (!entryHasTagKey(e, sys.tagKey)) e.customTags = [...(e.customTags || []), sys.tagName];
  } else {
    if (!(e.collections || []).includes(c.id)) e.collections = [...(e.collections || []), c.id];
  }
  await saveEntry(e);
}
async function removeEntryFromCollection(e, c) {
  const sys = systemDef(c.id);
  if (sys) {
    e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== sys.tagKey);
    e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== sys.tagKey);
  } else {
    e.collections = (e.collections || []).filter((id) => id !== c.id);
  }
  await saveEntry(e);
}

// Merge an incoming meta snapshot's registry key-by-key (newest ts wins).
async function mergeRemoteCollections(data) {
  if (!data || !data.collections || typeof data.collections !== 'object') return false;
  const ts = (data.collectionsTs && typeof data.collectionsTs === 'object') ? data.collectionsTs : {};
  let changed = false;
  Object.keys(data.collections).forEach((id) => {
    const rts = Number(ts[id]) || 0;
    if (!COLLECTIONS[id] || rts > (COLLECTIONS_TS[id] || 0)) {
      COLLECTIONS[id] = data.collections[id];
      COLLECTIONS_TS[id] = rts;
      changed = true;
    }
  });
  if (changed) {
    await idbPut(STORE_META, { key: 'collections', value: COLLECTIONS });
    await idbPut(STORE_META, { key: 'collectionsTs', value: COLLECTIONS_TS });
  }
  return changed;
}

/* Homepage: one blue row per playlist (incl. Favorites/Artwork/Funny),
   below the pink shelf rows. Each starts with a dashed portrait "+" tile
   for adding a read. (#419: Awards merged into Playlists -- no more
   separate award rows.) */
function collectionRowHtml(c) {
  const rowId = 'row-coll-' + c.id;
  const collapsed = HOME_COLLAPSED_SECTIONS.has(rowId);
  const members = collectionMembers(c);
  const icon = c.id === 'sys-favorites' ? '💜' : c.id === 'sys-artwork' ? '🎨' : c.id === 'sys-funny' ? '😂' : c.id === 'sys-onhd' ? '💾' : c.id === 'sys-hentai' ? '💦' : '📜';
  // #471: back to the plain capped grid like every other non-Recents
  // section -- the "+ Add a read" tile stays pinned first/always-visible
  // rather than counting toward the cap or getting hidden behind "Show all".
  const addTile = `<div class="cover-card coll-add-tile" data-coll-add-read="${escapeHtml(c.id)}" title="Add a read">
      <div class="cover-thumb coll-add-thumb"><span>＋</span></div>
      <div class="cover-title">Add a read</div>
    </div>`;
  return `
    <div class='panel home-section-panel coll-panel'>
      <div class='panel-title-row home-section-title' data-toggle-home-section='${rowId}' style='cursor:pointer;'>
        <div class='panel-title'><span class='home-section-chevron'>${collapsed ? '▸' : '▾'}</span> ${icon} ${escapeHtml(c.name)} <span style='opacity:.7;font-weight:600;'>(${members.length})</span></div>
        <button type='button' class='coll-open-btn' data-coll-open='${escapeHtml(c.id)}'>Open ›</button>
      </div>
      <div class='home-section-body ${collapsed ? 'collapsed' : ''}' id='${rowId}'>
        ${homeCappedGridHtml(rowId, members.map((e) => renderCoverCard(e)), addTile)}
      </div>
    </div>`;
}
function collAddTileHtml(c) {
  return `<div class="cover-card coll-add-tile" data-coll-add-read="${escapeHtml(c.id)}" title="Add a read">
      <div class="cover-thumb coll-add-thumb"><span>＋</span></div>
      <div class="cover-title">Add a read</div>
    </div>`;
}
function collectionsHomeHtml() {
  return activeCollectionsOfKind('playlist').map(collectionRowHtml).join('');
}

/* Full page for one playlist. */
function renderCollectionPage() {
  ensureSystemCollections();
  const c = COLLECTIONS[STATE.entryId];
  if (!c || c.deleted) {
    return `<div class="app-header"><div class="brand-row"><h1>Not found</h1></div></div><main><div class="empty-state">This playlist was deleted.</div></main>${renderBottomNav('home')}`;
  }
  const members = collectionMembers(c);
  const isSys = !!systemDef(c.id);
  const kindLabel = 'playlist';
  const siblings = collectionsOfKind(c.kind);
  const idx = siblings.findIndex((x) => x.id === c.id);
  const cards = members.map((e) => `
    <div class="coll-card-wrap">
      ${renderCoverCard(e)}
      ${COLL_EDIT_MODE ? `<button type="button" class="coll-remove-x" data-coll-remove="${escapeHtml(e.id)}" title="Remove from this ${kindLabel}">✕</button>` : ''}
    </div>`).join('');
  return `
    <div class="app-header">
      <div class="brand-row"><h1>📜 ${escapeHtml(c.name)}</h1></div>
      <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">${members.length} read${members.length === 1 ? '' : 's'} in this ${kindLabel}${isSys ? ' — fills in automatically from the ' + escapeHtml(systemDef(c.id).tagName) + ' ' + (c.id === 'sys-funny' ? 'tag' : 'button') : ''}</div>
      <div class="coll-toolbar">
        <button type="button" class="ref-btn ${COLL_EDIT_MODE ? 'active' : ''}" data-coll-edit-toggle="1">${COLL_EDIT_MODE ? 'Done' : 'Remove reads'}</button>
        <button type="button" class="ref-btn" data-coll-move="-1" ${idx <= 0 ? 'disabled' : ''}>▲ Move up</button>
        <button type="button" class="ref-btn" data-coll-move="1" ${idx >= siblings.length - 1 ? 'disabled' : ''}>▼ Move down</button>
        <!-- #433: Rename and Merge now work for built-in playlists too
             (On HD, Artwork, etc.), per her request -- renaming only
             changes c.name (display label), and merging moves members via
             the same tag-aware helpers as everywhere else, so neither one
             risks the underlying toggle logic. Delete stays regular-only:
             a built-in collection isn't a row that can go away, it's a
             permanent toggle (Flags/cover quick actions still reference it
             directly), so "deleting" it would only orphan it from this
             list while leaving the toggle itself live and confusing. -->
        <button type="button" class="ref-btn" data-coll-rename="1">Rename</button>
        <button type="button" class="ref-btn" data-coll-merge="1">🔀 Merge duplicate</button>
        ${isSys ? '' : `<button type="button" class="ref-btn" data-coll-delete="1">Delete</button>`}
      </div>
    </div>
    <main><div class="panel coll-panel"><div class="cover-grid">${collAddTileHtml(c)}${cards}</div></div></main>
    ${renderBottomNav('home')}`;
}

/* #410: her full follow-up redesign pass -- every dropdown in the app
   (Stats' Shelf/Story Status/Format/Style/Flags/Playlist/Award, the Notes
   container's lead-attribute pickers, the Tags container's add-tag panel,
   and the homepage's Tags/Flag filters) now shares this one renderer so
   they finally all look, align and behave identically instead of each
   being its own slightly-different one-off:
     - the toggle box text is always the same font-size/weight/case/
       alignment (plain .tag-ms-toggle/.cyan-ms-toggle styling);
     - the open panel is a `.dd-panel` positioned ABSOLUTELY under the
       toggle (see styles.css) so it floats as a popup over whatever's
       below it instead of pushing that content down -- opening/closing a
       dropdown (or picking something in it) never changes any surrounding
       layout height, which is what was causing the Notes container's
       leftover/fluctuating whitespace and the photo box "zoom" glitch
       (that was the photo's grid row being stretched by the panel's own
       inline height);
     - exactly one dropdown can be open anywhere in the app at a time
       (OPEN_DROPDOWN_ID is the single shared flag -- see its declaration
       up top) and clicking anywhere outside the open one closes it (see
       the document-level click handler near the bottom of this file);
     - once more than one item is picked, the picks show as chips INSIDE
       the toggle box itself (growing it taller as needed) instead of in
       a separate row underneath -- "I want them to show up in the blue
       dropdown box", not below it like the Tags container's own chips.
   `items` is [{value,label,icon?,dataAttr,on}] (dataAttr is a full
   `data-foo="bar"` attribute string, reusing whatever per-item click
   handler already exists for that field -- nothing about selection
   itself changes, only how it's presented). `closeOnPick` is true for
   strictly single-select pickers (Shelf/Status/Format/Style/Flag), which
   behave like a native <select> and dismiss themselves the instant
   something's chosen; it's false for multi-select ones (Position/2nd
   Gender/Physique/Personality/Flags/Playlist/Award), which stay open so
   she can keep picking before closing it herself. `blankWhenEmpty` shows
   nothing at all (rather than falling back to `title`) when nothing's
   picked -- her rule for the Stats container's own dropdowns only; the
   Notes container's lead-attribute pickers keep showing their category
   name as a placeholder instead. */
function renderDropdownToggle(key, title, items, { blankWhenEmpty = false, closeOnPick = false } = {}) {
  const isOpen = OPEN_DROPDOWN_ID === key;
  const selected = items.filter((i) => i.on);
  const chipHtml = (i) => `<span class="dd-chip">${i.icon ? i.icon + ' ' : ''}${escapeHtml(i.label)}</span>`;
  let inner;
  if (selected.length > 1) {
    inner = `<div class="dd-chip-wrap">${selected.map(chipHtml).join('')}</div>`;
  } else if (selected.length === 1) {
    inner = `<span class="dd-toggle-label">${selected[0].icon ? selected[0].icon + ' ' : ''}${escapeHtml(selected[0].label)}</span>`;
  } else {
    inner = blankWhenEmpty ? '' : `<span class="dd-toggle-label">${escapeHtml(title)}</span>`;
  }
  const toggleBtn = `<button type="button" class="tag-ms-toggle cyan-ms-toggle dd-toggle ${isOpen ? 'active' : ''}" data-dd-toggle="${escapeHtml(key)}" data-dd-close-on-pick="${closeOnPick ? '1' : ''}">${inner}<span class="chevron">${isOpen ? '▴' : '▾'}</span></button>`;
  let panel = '';
  if (isOpen) {
    const pool = items.map((i) => `<span class="tag-pool-chip ${i.on ? 'active' : ''}" ${i.dataAttr}>${i.icon ? i.icon + ' ' : ''}${escapeHtml(i.label)}</span>`).join('');
    panel = `<div class="dd-panel"><div class="tag-pool">${pool || '<div style="color:var(--text-dim);font-size:12px;padding:4px;">Nothing here yet.</div>'}</div></div>`;
  }
  return `<div class="dd-wrap">${toggleBtn}${panel}</div>`;
}

// #424/#425: same toggle-button-plus-pool shape as renderDropdownToggle
// above, but with a search box over the pool so a long list (Playlist,
// Personality) can be typed-to-filter instead of scrolled -- same UX as the
// Tags container's own "Type a tag and press Enter..." add panel, reused
// generically here rather than copy-pasted per picker. Filtering itself
// happens client-side (see wireSearchablePickPanel below), so `items` just
// needs to already be in the order the caller wants them listed.
// `searchInputId`/`poolId` must be unique elements on the page (two of
// these panels can't share ids, even if only one is ever open at once).
function renderSearchablePickDropdown(key, title, items, { blankWhenEmpty = false, closeOnPick = false, searchInputId, poolId, placeholder = 'Type to search…' } = {}) {
  const isOpen = OPEN_DROPDOWN_ID === key;
  const selected = items.filter((i) => i.on);
  const chipHtml = (i) => `<span class="dd-chip">${i.icon ? i.icon + ' ' : ''}${escapeHtml(i.label)}</span>`;
  let inner;
  if (selected.length > 1) {
    inner = `<div class="dd-chip-wrap">${selected.map(chipHtml).join('')}</div>`;
  } else if (selected.length === 1) {
    inner = `<span class="dd-toggle-label">${selected[0].icon ? selected[0].icon + ' ' : ''}${escapeHtml(selected[0].label)}</span>`;
  } else {
    inner = blankWhenEmpty ? '' : `<span class="dd-toggle-label">${escapeHtml(title)}</span>`;
  }
  const toggleBtn = `<button type="button" class="tag-ms-toggle cyan-ms-toggle dd-toggle ${isOpen ? 'active' : ''}" data-dd-toggle="${escapeHtml(key)}" data-dd-close-on-pick="${closeOnPick ? '1' : ''}">${inner}<span class="chevron">${isOpen ? '▴' : '▾'}</span></button>`;
  let panel = '';
  if (isOpen) {
    const pool = items.map((i) => `<span class="tag-pool-chip ${i.on ? 'active' : ''}" data-pick-label="${escapeHtml(i.label.toLowerCase())}" ${i.dataAttr}>${i.icon ? i.icon + ' ' : ''}${escapeHtml(i.label)}</span>`).join('');
    panel = `<div class="dd-panel">
      <div class="tag-picker-box"><input type="text" id="${escapeHtml(searchInputId)}" class="tag-picker-input" placeholder="${escapeHtml(placeholder)}" autocomplete="off"></div>
      <div class="tag-pool" id="${escapeHtml(poolId)}">${pool || '<div style="color:var(--text-dim);font-size:12px;padding:4px;">Nothing here yet.</div>'}</div>
    </div>`;
  }
  return `<div class="dd-wrap">${toggleBtn}${panel}</div>`;
}
// Wires the search box a renderSearchablePickDropdown panel rendered: as she
// types, hides/shows that panel's own pool chips client-side (no re-render,
// same as the Tags add-panel's own search box) by matching against each
// chip's data-pick-label. Call once per panel, after it's in the DOM, with
// the same searchInputId/poolId passed to render it.
function wireSearchablePickPanel(root, searchInputId, poolId) {
  const input = root.querySelector('#' + searchInputId);
  if (!input) return;
  input.oninput = () => {
    const q = input.value.toLowerCase();
    root.querySelectorAll('#' + poolId + ' .tag-pool-chip').forEach((chip) => {
      chip.style.display = (chip.getAttribute('data-pick-label') || '').includes(q) ? '' : 'none';
    });
  };
}

// #454: always-visible pill row -- replaces the old click-to-open
// dropdown look for Shelf/Format/Playlist per her aesthetic overhaul
// ("active/inactive" pill display instead of a dropdown). Filled = active,
// outline = inactive, same visual language as the new lead-attribute pills.
// Items keep whatever dataAttr they already used under renderDropdownToggle/
// renderSearchablePickDropdown, so existing click wiring (data-shelf-pick,
// data-format-pick, data-toggle-coll) needs no changes.
function renderPillRow(items, { extraHtml = '', fullWidth = false } = {}) {
  const pills = items.map((i) => `<span class="stats-pill ${i.on ? 'active' : ''}" ${i.dataAttr}>${i.icon ? i.icon + ' ' : ''}${escapeHtml(i.label)}</span>`).join('');
  return `<div class="stats-pill-row${fullWidth ? ' stats-pill-row-full' : ''}">${pills}${extraHtml}</div>`;
}

// #411: wraps a Stats-container row so BOTH the pink label and the blue
// dropdown box open/close it -- her follow-up ("make them also show the
// dropdown when clicking on the section header, vs right now it's got a
// dropdown carat in the blue box"), matching how the Tags container's own
// pink section headers already work as their dropdown's toggle.
function statsRowHtml(labelText, key, contentHtml, labelClass) {
  return `<div class="stats-row"><div class="stats-row-label ${labelClass || ''}" data-dd-toggle="${escapeHtml(key)}" style="cursor:pointer;">${escapeHtml(labelText)}</div><div class="stats-row-content coll-row-content">
      ${contentHtml}
    </div></div>`;
}
// #457: her feedback -- Shelf/Format/Playlist should look like a Manage Tags
// section (centered, underlined title at top; pills directly underneath).
// #472: her follow-up -- drop the bordered box itself (keep items within the
// same horizontal margin it used to mark) without touching the real Manage
// Tags page, which still uses its own bordered .tag-manage-section look. This
// used to literally reuse tag-manage-section/-header/-title/-tags, which is
// exactly why a naive border removal here would have also stripped borders
// off Manage Tags -- now on its own separate stats-section/-header/-title/
// -tags classes instead, so the two can never drift into each other again.
function statsPillRowHtml(labelText, contentHtml) {
  return `<div class="stats-section">
      <div class="stats-section-header"><div class="stats-section-title">${escapeHtml(labelText)}</div></div>
      <div class="stats-section-tags">${contentHtml}</div>
    </div>`;
}

/* Detail page -> Stats: "Playlist" and "Awards" rows -- see
   renderDropdownToggle's own comment above for the shared design this
   (and every other dropdown in the app) now follows. Picking a
   playlist/award keeps the panel open (closeOnPick: false) since a read
   can be in several at once; an empty one shows fully blank, same as
   Flags, rather than a "+ Add..." prompt -- her call, for full visual
   consistency with Flags over keeping that affordance text. */
function statsCollectionRowHtml(e, kind) {
  const label = kind === 'award' ? 'Awards' : 'Playlist';
  const mine = entryCollections(e, kind);
  // Offer every active (non-hidden) collection to add to, plus any hidden
  // one this read is already in (so it can still be removed from here) --
  // a hidden collection otherwise shouldn't show up as something new to
  // add, same as a hidden tag doesn't show in the tag picker pool.
  // #424: alphabetized + searchable, same as the homepage Playlist filter --
  // this is also where NSFW/On HD now show up as pickable playlists, since
  // they're system playlists like Favorites/Artwork.
  const poolColls = [...activeCollectionsOfKind(kind), ...mine.filter((c) => c.hidden)]
    .slice().sort((a, b) => a.name.localeCompare(b.name));
  const items = poolColls.map((c) => ({
    value: c.id, label: c.name, on: mine.some((m) => m.id === c.id),
    dataAttr: `data-toggle-coll="${escapeHtml(c.id)}"`,
  }));
  // #454: Playlist is now an always-visible pill row (her aesthetic
  // overhaul), with a "+ New" pill at the end to open the create-playlist
  // modal (data-create-playlist, already wired app-wide). Awards keeps its
  // existing searchable dropdown -- not part of this ask.
  if (kind === 'playlist') {
    return statsPillRowHtml(label, renderPillRow(items, {
      extraHtml: `<span class="stats-pill stats-pill-add" data-create-playlist="1">+ New</span>`,
    }));
  }
  return statsRowHtml(label, 'coll:' + kind, renderSearchablePickDropdown('coll:' + kind, label, items, {
    blankWhenEmpty: true, closeOnPick: false, searchInputId: 'coll-' + kind + '-search', poolId: 'coll-' + kind + '-pool', placeholder: 'Type to find a playlist…',
  }));
}

function openCreatePlaylistModal() {
  openModal(`
    <h3>Create playlist</h3>
    <div class="field-row"><label>Playlist title *</label><input type="text" id="new-playlist-title" autocomplete="off"></div>
    <div class="modal-actions">
      <button class="btn-ghost" data-close-modal="1">Cancel</button>
      <button class="btn-primary" id="new-playlist-create">Create</button>
    </div>`, { centered: true });
  const input = document.getElementById('new-playlist-title');
  const go = async () => {
    const name = input.value.trim();
    if (!name) { showToast('Give the playlist a title'); return; }
    const c = await createCollection('playlist', name);
    closeModal();
    showToast('Playlist created');
    navigate('collection', c.id);
  };
  document.getElementById('new-playlist-create').onclick = go;
  input.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } };
  // #443: see openRenameCollectionModal's comment -- a deferred setTimeout
  // focus() is what was leaving the cursor out of the box on her phone;
  // focusing synchronously, still inside the tap that opened this modal,
  // is what actually raises the keyboard.
  input.focus();
}

function openAddReadToCollectionModal(collId) {
  const c = COLLECTIONS[collId];
  if (!c) return;
  openModal(`
    <h3>Add a read to ${escapeHtml(c.name)}</h3>
    <div class="field-row"><input type="text" id="coll-read-search" placeholder="Search your reads..." autocomplete="off"></div>
    <div id="coll-read-results" class="coll-read-results"><div style="color:var(--text-dim);font-size:12px;padding:6px;">Start typing a title.</div></div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>`, { centered: true });
  const input = document.getElementById('coll-read-search');
  const out = document.getElementById('coll-read-results');
  const memberIds = new Set(collectionMembers(c).map((e) => e.id));
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { out.innerHTML = '<div style="color:var(--text-dim);font-size:12px;padding:6px;">Start typing a title.</div>'; return; }
    const hits = ALL_ENTRIES.filter((e) => !memberIds.has(e.id) && ((e.title || '').toLowerCase().includes(q) || String(e.altTitle || '').toLowerCase().includes(q))).slice(0, 40);
    out.innerHTML = hits.length
      ? hits.map((e) => `<button type="button" class="coll-read-hit" data-coll-pick="${escapeHtml(e.id)}">${e.coverUrl ? `<img src="${escapeHtml(e.coverUrl)}" alt="" referrerpolicy="no-referrer">` : '<span class="coll-read-noimg"></span>'}<span>${escapeHtml(e.title)}</span></button>`).join('')
      : '<div style="color:var(--text-dim);font-size:12px;padding:6px;">No matches (reads already in here are hidden).</div>';
    out.querySelectorAll('[data-coll-pick]').forEach((b) => {
      b.onclick = async () => {
        const e = getEntry(b.getAttribute('data-coll-pick'));
        await addEntryToCollection(e, c);
        closeModal();
        showToast('Added to ' + c.name);
        render();
      };
    });
  };
  // #443: same fix as openCreatePlaylistModal/openRenameCollectionModal --
  // this is specifically the "adding item to a playlist" box she flagged,
  // since this modal is what opens from the Playlist page's own add button.
  input.focus();
}

function attachCollectionHandlers(root) {
  const createBtn = root.querySelector('[data-create-playlist]');
  if (createBtn) createBtn.onclick = openCreatePlaylistModal;
  root.querySelectorAll('[data-coll-open]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); COLL_EDIT_MODE = false; navigate('collection', el.getAttribute('data-coll-open')); };
  });
  root.querySelectorAll('[data-coll-add-read]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); openAddReadToCollectionModal(el.getAttribute('data-coll-add-read')); };
  });
  // #410: the Playlist/Award/Flags dropdown open/close toggles are now
  // handled generically by the document-level [data-dd-toggle] delegation
  // near the bottom of this file, same as every other dropdown in the app.
  root.querySelectorAll('[data-toggle-coll]').forEach((el) => {
    el.onclick = async () => {
      const c = COLLECTIONS[el.getAttribute('data-toggle-coll')];
      const e = getEntry(STATE.entryId);
      if (!c || !e) return;
      const inIt = entryCollections(e, c.kind).some((x) => x.id === c.id);
      if (inIt) await removeEntryFromCollection(e, c); else await addEntryToCollection(e, c);
      showToast(inIt ? 'Removed from ' + c.name : 'Added to ' + c.name);
      render();
    };
  });
  const newCollInput = root.querySelector('#new-coll-input');
  if (newCollInput) {
    newCollInput.oninput = () => {
      const q = newCollInput.value.toLowerCase();
      root.querySelectorAll('#coll-pool .tag-pool-chip').forEach((chip) => {
        chip.style.display = chip.textContent.toLowerCase().includes(q) ? '' : 'none';
      });
    };
    newCollInput.onkeydown = async (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const name = newCollInput.value.trim();
      if (!name) return;
      const kind = newCollInput.getAttribute('data-coll-kind');
      const c = await createCollection(kind, name);
      await addEntryToCollection(getEntry(STATE.entryId), c);
      showToast('Added to ' + c.name);
      render();
    };
  }
  if (STATE.view === 'collection') {
    const c = COLLECTIONS[STATE.entryId];
    const editBtn = root.querySelector('[data-coll-edit-toggle]');
    if (editBtn) editBtn.onclick = () => { COLL_EDIT_MODE = !COLL_EDIT_MODE; render(); };
    root.querySelectorAll('[data-coll-remove]').forEach((el) => {
      el.onclick = async (ev) => {
        ev.stopPropagation();
        const e = getEntry(el.getAttribute('data-coll-remove'));
        if (!e || !c) return;
        await removeEntryFromCollection(e, c);
        showToast('Removed');
        render();
      };
    });
    root.querySelectorAll('[data-coll-move]').forEach((el) => {
      el.onclick = async () => {
        const dir = Number(el.getAttribute('data-coll-move'));
        const sibs = collectionsOfKind(c.kind);
        const i = sibs.findIndex((x) => x.id === c.id);
        const j = i + dir;
        if (j < 0 || j >= sibs.length) return;
        [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
        sibs.forEach((x, k) => { x.order = k; });
        await persistCollections(sibs.map((x) => x.id));
        render();
      };
    });
    const renameBtn = root.querySelector('[data-coll-rename]');
    if (renameBtn) renameBtn.onclick = () => openRenameCollectionModal(c);
    const mergeBtn = root.querySelector('[data-coll-merge]');
    if (mergeBtn) mergeBtn.onclick = async () => {
      const target = await pickCollectionMergeTarget(c);
      if (!target || target.id === c.id) return;
      await mergeCollections(c, target);
      showToast(`Merged "${c.name}" into "${target.name}"`);
      if (systemDef(c.id)) render(); else navigate('home');
    };
    const delBtn = root.querySelector('[data-coll-delete]');
    if (delBtn) delBtn.onclick = async () => {
      if (await deleteCollectionFlow(c)) navigate('home'); else render();
    };
  }
}

/* ---------------------------------------------------------------------- */
/* MISSING COVER/SUMMARY page + side arrows on the detail page            */
/* ---------------------------------------------------------------------- */
// A plain grid of every read with no cover or no summary. Opening one from
// here remembers the list (DETAIL_NAV_LIST) so the detail page shows
// left/right arrows to step through the rest without coming back here.
let DETAIL_NAV_LIST = null;
function missingInfoEntries() {
  return ALL_ENTRIES
    .filter((e) => (!e.coverUrl && !e.coverDriveId) || !String(e.summaryCache || '').trim())
    .sort((a, b) => String(a.title).localeCompare(String(b.title)));
}
function renderMissingInfoPage() {
  const items = missingInfoEntries();
  DETAIL_NAV_LIST = items.map((e) => e.id);
  const body = items.length
    ? `<div class="cover-grid">${items.map((e) => renderCoverCard(e)).join('')}</div>`
    : `<div class="empty-state">Every read has a cover and a summary. 🎉</div>`;
  return `
    <div class="app-header">
      <div class="brand-row"><h1>Missing Cover/Summary</h1></div>
      <div style="color:var(--text-dim);font-size:12px;padding:0 2px;">${items.length} read${items.length === 1 ? '' : 's'} with no cover or no summary. Tap one, then use the side arrows to move through the list.</div>
    </div>
    <main>${body}</main>
    ${renderBottomNav('database')}`;
}
function detailNavArrowsHtml() {
  if (STATE.view !== 'detail' || !DETAIL_NAV_LIST) return '';
  const i = DETAIL_NAV_LIST.indexOf(STATE.entryId);
  if (i < 0 || DETAIL_NAV_LIST.length < 2) return '';
  const n = DETAIL_NAV_LIST.length;
  const prev = DETAIL_NAV_LIST[(i - 1 + n) % n];
  const next = DETAIL_NAV_LIST[(i + 1) % n];
  return `
    <button type="button" class="detail-nav-arrow left" data-detail-nav="${escapeHtml(prev)}" title="Previous">‹</button>
    <button type="button" class="detail-nav-arrow right" data-detail-nav="${escapeHtml(next)}" title="Next">›</button>
    <div class="detail-nav-count">${i + 1} / ${n}</div>`;
}
function attachDetailNavHandlers(root) {
  root.querySelectorAll('[data-detail-nav]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); navigate('detail', el.getAttribute('data-detail-nav'), { keepNavList: true }); };
  });
}

function renderHome() {
  const entries = filteredEntries();
  // #449: this used to only pull tags from entries matching whatever format
  // tab is currently selected (anime vs. manhwa, etc.), so a tag that only
  // ever got used on the "other" format's entries silently never showed up
  // in the Tags filter dropdown while that tab was active. Per her request
  // the homepage Tags filter should offer every tag in the whole library
  // regardless of which format she happens to be browsing right now.
  const tags = topTags(ALL_ENTRIES);

  let body = '';
  if (STATE.shelf === 'ALL' && !STATE.tagFilters.length && !STATE.search && !STATE.smutFilter && !STATE.qualityFilter && !STATE.lolFilter && !STATE.cryFilter && !STATE.flagFilter && !STATE.linkFilter && !STATE.noLinkFilter && !STATE.storyStatusFilter && !STATE.playlistFilter && !STATE.mcFlagFilter && !STATE.mcPositionFilter && !STATE.mcDynamicFilter && !STATE.mcBodyTypeFilter && !STATE.mlFlagFilter && !STATE.mlPositionFilter && !STATE.mlDynamicFilter && !STATE.mlBodyTypeFilter) {
    // Suggested-matches row sits above the shelf rows, same section-title +
    // horizontal-scroll treatment, so unconfirmed matches are easy to spot
    // and jump into without leaving the homepage.
    const suggestedGroup = entries.filter((e) => e.suggestedMatch);
    if (suggestedGroup.length > 0) {
      body += homeSectionHtml('row-suggested', '🔎 Suggested Matches', suggestedGroup.length, suggestedGroup.map((e) => renderCoverCard(e, true)));
    }
    body += recentsSectionHtml(entries);
    // grouped by shelf, each group scrolls horizontally so hundreds of entries
    // don't turn into an endless vertical scroll.
    // Watching entries used to be locked to always showing under 'Completed'
    // here, back when the detail page had no way to set a Watching entry's
    // shelf to anything else. Now that the Details container has a real
    // "Viewing Status" picker (same shelf options as Reading Status), that
    // restriction would just hide a Watching entry from the homepage the
    // moment she picks anything other than Completed — so it's grouped the
    // same way regardless of format now.
    // Homepage default view shows 3 shelf sections in this order (matching
    // the Vice City mockup's Current/Pending/Completed layout); Discontinued
    // is intentionally left out of the default view but stays fully reachable
    // via the Reading Status filter chip above (that path renders a flat
    // grid from filteredEntries(), not this shelf loop).
    const shelvesToShow = SHELVES_READING;
    shelvesToShow.forEach((shelf) => {
      const group = entries.filter((e) => e.shelf === shelf);
      if (group.length === 0) return;
      // Completed shelf: most recently marked complete first.
      if (shelf === 'Completed') group.sort((a, b) => new Date(b.completedAt || b.updatedAt || 0) - new Date(a.completedAt || a.updatedAt || 0));
      // #417: Currently Reading shelf only -- most recently updated chapter
      // input jumps to the front, per her request. chapterUpdatedAt is
      // stamped only when the chapter field's value actually changes (see
      // the #current-chapter-input blur handler), so entries she hasn't
      // touched the chapter box on just keep their normal relative order
      // (sort is stable, and they all share the 0 fallback).
      if (shelf === 'Currently Reading') group.sort((a, b) => (b.chapterUpdatedAt || 0) - (a.chapterUpdatedAt || 0));
      const rowId = 'row-' + shelf.replace(/[^a-z0-9]+/gi, '-');
      body += homeSectionHtml(rowId, shelfLabel(shelf), group.length, group.map((e) => renderCoverCard(e)));
    });
    // User-made playlists/awards (blue rows) sit below the pink shelf rows.
    body += collectionsHomeHtml();
    if (!body) body = `<div class="empty-state">Nothing here yet. Tap + to add a ${STATE.format === 'reading' ? 'manhwa/manga' : STATE.format === 'watching' ? 'anime' : 'title'}.</div>`;
  } else {
    body = entries.length
      ? `<div class="cover-grid">${entries.map((e) => renderCoverCard(e)).join('')}</div>`
      : `<div class="empty-state">No matches. Try clearing filters.</div>`;
  }

  // Always rendered regardless of format — this used to hide itself while
  // viewing Anime/TV (on the theory that watching entries only ever use the
  // 'Completed' shelf), but per her direct correction that silently dropped
  // the whole Reading Status row out of the filter box, which she hadn't
  // asked for. Restored unconditionally.
  // #415: Shelf/Story Status/Format converted from native <select>s to the
  // same shared renderDropdownToggle/.dd-wrap popup component as every
  // other dropdown in the app -- she wanted the "pop up" behavior she liked
  // about the native select kept, just restyled to look like the Tags/
  // Flags dropdowns instead of the OS's own select-list chrome. These have
  // no section-header/pink button next to them, so (her rule) the title
  // shows centered in the blue box itself until something's picked.
  const shelfChips = `<div class="filter-dropdown-col">${renderDropdownToggle('home-shelf', 'Shelf', SHELVES_READING.map((s) => ({
    value: s, label: shelfLabel(s), on: STATE.shelf === s, dataAttr: `data-home-shelf-pick="${escapeHtml(s)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  // Story Status (WIP/Finished) — the story's own completion state, distinct
  // from Reading Status (her shelf: Currently Reading/Completed/etc, which is
  // about her progress through it, not whether the author's finished it).
  const storyStatusChips = `<div class="filter-dropdown-col">${renderDropdownToggle('home-status', 'Story Status', ['WIP', 'Finished', 'Discontinued'].map((s) => ({
    value: s, label: s, on: STATE.storyStatusFilter === s, dataAttr: `data-home-status-pick="${escapeHtml(s)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  // Format filter row — replaces the old book/tv icon toggle (STATE.format)
  // with a proper dropdown, same row as Shelf/Story Status above it.
  const mediaFormatChips = `<div class="filter-dropdown-col">${renderDropdownToggle('home-format', 'Format', MEDIA_FORMATS.map((f) => ({
    value: f.value, label: f.label, on: STATE.mediaFormatFilter === f.value, dataAttr: `data-home-format-pick="${escapeHtml(f.value)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  // #410/#412: migrated off its own dedicated TAG_FILTER_OPEN flag onto the
  // shared OPEN_DROPDOWN_ID/.dd-wrap system (key 'home-tags') -- same single-
  // dropdown-open-at-a-time rule and the same generic outside-click-closes
  // delegation now cover this control too, instead of a bespoke flag/handler.
  // #416: Tags is a dropdown too, so (her "dropdowns are cyan/blue, buttons
  // are pink" rule) it gets the same cyan-ms-toggle treatment as Shelf/
  // Story Status/Format/Flag/Playlist/Award now, instead of staying the odd
  // one out in pink. It also no longer takes a full-width row of its own --
  // she asked to put it on the same line as Linked/Unlinked now that it's
  // a compact dropdown, not a wide button.
  const homeTagsOpen = OPEN_DROPDOWN_ID === 'home-tags';
  const tagMsPanel = tags.map((t) => `<span class="tag-pool-chip ${STATE.tagFilters.includes(t) ? 'active' : ''}" data-toggle-home-tag="${escapeHtml(t)}">${escapeHtml(capTag(t))}</span>`).join('');
  const tagMultiselect = `
    <div class="filter-dropdown-col tag-multiselect dd-wrap">
      <button type="button" class="tag-ms-toggle cyan-ms-toggle dd-toggle ${homeTagsOpen ? 'active' : ''}" data-dd-toggle="home-tags">🏷️ Tags${STATE.tagFilters.length ? ` (${STATE.tagFilters.length})` : ''} <span class="chevron">${homeTagsOpen ? '▴' : '▾'}</span></button>
      ${homeTagsOpen ? `<div class="dd-panel" id="tag-ms-panel">
        <div class="tag-picker-box">
          <input type="text" id="home-tag-filter-search" class="tag-picker-input" placeholder="Search tags...">
        </div>
        <div class="tag-pool" id="home-tag-pool">
          ${tagMsPanel || '<div style="color:var(--text-dim);font-size:12px;padding:4px;">No tags yet.</div>'}
        </div>
        ${STATE.tagFilters.length ? `<button class="ref-btn" style="width:100%;margin-top:6px;" data-tag-ms-clear="1">Clear selected</button>` : ''}
      </div>` : ''}
    </div>`;
  // Playlist filter — her own collections, same shelf dropdown style as
  // Shelf/Story Status/Format above, sitting on their own row directly
  // below the Tags multiselect per her request. (#419: Awards merged into
  // Playlists, so the separate Award dropdown is gone.)
  // #424: the old separate "Flag" dropdown (NSFW/Artwork/Favorite/On HD)
  // is gone -- those four are now plain system playlists (see
  // SYSTEM_COLLECTIONS above) and show up right here in the Playlist list
  // instead of a second, overlapping control. #424 also: alphabetized
  // (her request -- `order` still decides the homepage ROW sequence
  // elsewhere, this is just how they list in the picker) and searchable,
  // same search-box-over-a-filterable-pool pattern as the Tags dropdown
  // right above it ("type the playlist to locate/select like i do with
  // the tags").
  const playlistOptions = activeCollectionsOfKind('playlist').slice().sort((a, b) => a.name.localeCompare(b.name));
  const playlistChips = `<div class="filter-dropdown-col">${renderSearchablePickDropdown('home-playlist', 'Playlist', playlistOptions.map((c) => ({
    value: c.id, label: c.name, on: STATE.playlistFilter === c.id, dataAttr: `data-home-playlist-pick="${escapeHtml(c.id)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true, searchInputId: 'home-playlist-search', poolId: 'home-playlist-pool', placeholder: 'Type to find a playlist…' })}</div>`;

  // #399: Overall/Smut/Crying/WTF/Darkness dropdowns dropped from the
  // homepage filter row per her request -- same as #395's Laughing removal,
  // the per-entry ratings themselves (Stats panel) are untouched, this only
  // removes them as something you can filter the homepage shelf by. STATE's
  // qualityFilter/smutFilter/cryFilter/wtfFilter/darknessFilter fields and
  // their filteredEntries() checks are deliberately left in place.
  // Reading-link chips — unlike favorites/on-HD/hentai these don't replace
  // the whole shelf, they're additive AND-filters like smut/quality/flag,
  // so they stack with whatever else is already filtered. #416: now sharing
  // Tags' row (she asked for this once Tags became a compact dropdown);
  // still plain buttons, so still pink, not cyan/blue like the dropdowns.
  // #429: Linked/Unlinked merged into one "Link Status" dropdown, same cyan
  // single-select pattern as Shelf/Story Status/Format -- her rule that
  // dropdowns are blue/cyan and only buttons are pink, so these two
  // mutually-exclusive-in-practice pink buttons become one dropdown.
  // STATE.linkFilter/noLinkFilter are kept as the two underlying booleans
  // (filteredEntries() already checks both) -- this dropdown just always
  // sets at most one of them true at a time instead of each toggling
  // independently.
  const linkStatusChip = `<div class="filter-dropdown-col">${renderDropdownToggle('home-linkstatus', 'Link Status', [
    { value: 'linked', label: 'Linked', on: STATE.linkFilter, dataAttr: 'data-home-linkstatus-pick="linked"' },
    { value: 'unlinked', label: 'Unlinked', on: STATE.noLinkFilter, dataAttr: 'data-home-linkstatus-pick="unlinked"' },
  ], { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  // #484: her request -- bring the Overall Rating filter (STATE.qualityFilter,
  // "at least N" -- the field #399 left in place when its old dropdown was
  // removed) back as a proper dropdown, same shape as every other single-
  // select here. It takes Tags' old spot on this row; Tags moves to its own
  // row below (see the two filter-dropdown-row lines further down).
  const ratingChips = `<div class="filter-dropdown-col">${renderDropdownToggle('home-rating', 'Rating', [1, 2, 3, 4, 5].map((n) => ({
    value: n, label: n === 5 ? '5' : `${n}+`, on: STATE.qualityFilter === n, dataAttr: `data-home-rating-pick="${n}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;

  // #439: the Main Character/Main Lead filter boxes (#435) were removed
  // per her request -- the #438 combo tags (Muscle Top, Omega Top, Green
  // Top, Muscle Omega, etc.) now cover the same ground through the regular
  // Tags filter above, so a separate Flag/Position/Dynamic/Physique picker
  // per lead was redundant. Filter box is back to the two dropdown rows
  // plus Create Playlist.
  return `
    <div class="app-header">
      <button class="filters-toggle-btn" data-toggle-filters="1">${FILTERS_COLLAPSED ? '▸ Show Filters' : '▴ Hide Filters'}</button>
      <div class="filters-collapsible ${FILTERS_COLLAPSED ? 'collapsed' : ''}" id="filters-collapsible">
        <div class="filter-dropdown-row">${shelfChips}${storyStatusChips}${mediaFormatChips}</div>
        <div class="filter-dropdown-row">${ratingChips}${linkStatusChip}${playlistChips}</div>
        <div class="filter-dropdown-row">${tagMultiselect}</div>
        <div class="create-playlist-row"><button type="button" class="create-playlist-btn" data-create-playlist="1">+ Create playlist</button></div>
      </div>
    </div>
    <main>${body}</main>
    ${renderBottomNav('home')}
  `;
}

function renderBottomNav(active) {
  return `
    <div class="bottom-nav">
      <button data-nav="home" class="${active === 'home' ? 'active' : ''}"><span class="icon">📔</span>Journal</button>
      <button data-nav="tags" class="${active === 'tags' ? 'active' : ''}"><span class="icon">🏷️</span>Tags</button>
      <button data-nav="reactions" class="${active === 'reactions' ? 'active' : ''}"><span class="icon">🖼️</span>Images</button>
      ${!isSFW() ? `<button data-nav="h" class="${active === 'h' ? 'active' : ''}"><span class="icon">💦</span>NSFW</button>` : ''}
      <button data-nav="database" class="${active === 'database' ? 'active' : ''}"><span class="icon">🗂️</span>Database</button>
    </div>`;
}

/* ---------------------------------------------------------------------- */
/* TAG MANAGEMENT VIEW                                                    */
/* ---------------------------------------------------------------------- */

function allTagCounts() {
  const counts = {};
  ALL_ENTRIES.forEach((e) => (e.tags || []).concat(e.customTags || []).forEach((t) => {
    const v = String(t || '').trim();
    if (!v || v.toLowerCase() === 'nan' || v.toLowerCase() === 'none') return;
    counts[v] = (counts[v] || 0) + 1;
  }));
  return counts;
}
// Tags have no timestamp of their own (they're just strings living on
// entries), so "recently added" for the Tag Manager's sort dropdown is
// approximated as: the newest createdAt among every entry that carries this
// tag. ISO 8601 strings compare correctly with plain string ops, so no
// Date parsing is needed. One pass over ALL_ENTRIES regardless of tag count.
function tagLatestAddedMap() {
  const map = {};
  ALL_ENTRIES.forEach((e) => {
    const ts = e.createdAt || e.updatedAt || '';
    (e.tags || []).concat(e.customTags || []).forEach((t) => {
      const v = String(t || '').trim();
      if (!v) return;
      if (!map[v] || ts > map[v]) map[v] = ts;
    });
  });
  return map;
}

// Collapse a tag name down to just its letters/digits so "Crazy Bottom",
// "crazy-bottom" and "CrazyBottom" all compare equal — used to catch subtle
// near-duplicate tags as the user types a new one.
function normalizeTagKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// #361: static tag -> section mapping for the redesigned Tags container
// (Couple / Themes / Smut / General), built from the confirmed
// tag-categorization review (#357/#365). Keyed by normalizeTagKey so
// matching is case/punctuation-insensitive; any tag not listed here
// (including brand-new custom tags) falls into General by default.
const TAG_SECTIONS = {
  'adultcouples': 'Couple', 'agegap': 'Couple', 'awesomesidecouple': 'Couple', 'bara': 'Couple',
  'baseball': 'Couple', 'bodyguards': 'Couple', 'boxing': 'Couple', 'ceosecretaryrelationship': 'Couple',
  'carracer': 'Couple', 'childhoodfriends': 'Couple', 'contractmarriage': 'Couple', 'copcriminalpairing': 'Couple',
  // #456: her "they are now tags" correction -- Position/Body Type/Dynamic's
  // bare single-value labels ("Top", "Muscle", "Alpha", ...) now sync as
  // standalone tags too (see leadStandaloneAttrTags/syncComboTags below), so
  // they need a home same as the "Muscle Top"-style combos just above.
  'top': 'Couple', 'bottom': 'Couple', 'muscle': 'Couple', 'twink': 'Couple', 'alpha': 'Couple', 'omega': 'Couple',
  'coworkers': 'Couple', 'crazybottom': 'Couple', 'enemiestolovers': 'Couple', 'fallingforthemark': 'Couple',
  'fatedlovers': 'Couple', 'forcedproximity': 'Couple', 'friendstolovers': 'Couple', 'genderbender': 'Couple',
  'idols': 'Couple', 'interspeciesrelationship': 'Couple', 'mafia': 'Couple', 'masterservantrelationship': 'Couple',
  'matureromance': 'Couple', 'musclebottom': 'Couple', 'muscletop': 'Couple', 'neighbors': 'Couple',
  'nonhumanprotagonists': 'Couple', 'obsessivelove': 'Couple', 'officeromance': 'Couple', 'onebed': 'Couple',
  'onenightstand': 'Couple', 'oppositesattract': 'Couple', 'photographer': 'Couple', 'possessivelovers': 'Couple',
  'prettybottom': 'Couple', 'prettytop': 'Couple', 'psychobottom': 'Couple', 'psychotop': 'Couple',
  'richpoordynamics': 'Couple', 'roommates': 'Couple', 'royalty': 'Couple', 'secretchild': 'Couple',
  'skateboarding': 'Couple', 'sports': 'Couple', 'studentteacherrelationship': 'Couple', 'tattooedlead': 'Couple',
  'yanderebottom': 'Couple', 'yanderetop': 'Couple', 'glasses': 'Couple', 'handicapped': 'Couple',
  'knight': 'Couple', 'malefemalepairing': 'Couple', 'marriageproposal': 'Couple',
  'action': 'Themes', 'adventure': 'Themes', 'amnesia': 'Themes', 'animaltransformation': 'Themes',
  'apocalypse': 'Themes', 'blackmail': 'Themes', 'bodyswapping': 'Themes', 'christmas': 'Themes',
  'crime': 'Themes', 'curse': 'Themes', 'dark': 'Themes', 'deathofalovedone': 'Themes',
  'debt': 'Themes', 'delinquents': 'Themes', 'demons': 'Themes', 'despair': 'Themes',
  'detectives': 'Themes', 'doctors': 'Themes', 'drama': 'Themes', 'drugs': 'Themes',
  'dystopianpostapocalypse': 'Themes', 'emotionaldamagetragedy': 'Themes', 'espionage': 'Themes', 'fantasy': 'Themes',
  'funny': 'Themes', 'gangsmafiapaidkillers': 'Themes', 'ghosts': 'Themes', 'gods': 'Themes',
  'gore': 'Themes', 'halloween': 'Themes', 'hiddenidentity': 'Themes', 'historical': 'Themes',
  'homophobia': 'Themes', 'horror': 'Themes', 'illness': 'Themes', 'isekai': 'Themes',
  'kidnapping': 'Themes', 'magic': 'Themes', 'medieval': 'Themes', 'monsters': 'Themes',
  'mystery': 'Themes', 'noncon': 'Themes', 'orphans': 'Themes', 'pedophilia': 'Themes',
  'personinastrangeworld': 'Themes', 'philosophical': 'Themes', 'postapocalyptic': 'Themes', 'prisonjail': 'Themes',
  'psychicpowers': 'Themes', 'psychological': 'Themes', 'redthread': 'Themes', 'reincarnation': 'Themes',
  'revenge': 'Themes', 'romance': 'Themes', 'sadending': 'Themes', 'schoollife': 'Themes',
  'scifi': 'Themes', 'serialkillers': 'Themes', 'sliceoflife': 'Themes', 'sooooosweet': 'Themes',
  'supernatural': 'Themes', 'superpowers': 'Themes', 'survival': 'Themes', 'thriller': 'Themes',
  'timeloop': 'Themes', 'timetravel': 'Themes', 'trappedinavideogame': 'Themes', 'unrequitedlove': 'Themes',
  'vampire': 'Themes', 'ww2': 'Themes', 'zombies': 'Themes', 'angst': 'Themes',
  'church': 'Themes', 'comingofage': 'Themes', 'cute': 'Themes', 'depression': 'Themes',
  'goodcommunication': 'Themes', 'grief': 'Themes', 'highschool': 'Themes', 'mermaid': 'Themes',
  'misunderstanding': 'Themes', 'suicide': 'Themes', 'unrequitedending': 'Themes',
  '69': 'Smut', 'bdsm': 'Smut', 'bestiality': 'Smut', 'bloodysex': 'Smut', 'blowjob': 'Smut',
  'bully': 'Smut', 'camboy': 'Smut', 'choking': 'Smut', 'condom': 'Smut',
  'crossdressing': 'Smut', 'doublepenetration': 'Smut', 'ecchi': 'Smut', 'extreme': 'Smut',
  'fetish': 'Smut', 'fisting': 'Smut', 'futa': 'Smut', 'gangrape': 'Smut',
  'harem': 'Smut', 'hypnosis': 'Smut', 'incest': 'Smut', 'mindbreak': 'Smut',
  'pwp': 'Smut', 'petplay': 'Smut', 'piss': 'Smut', 'polyamory': 'Smut',
  'publicplay': 'Smut', 'rape': 'Smut', 'sexworker': 'Smut', 'sexslave': 'Smut',
  'sexualviolence': 'Smut', 'sexualassault': 'Smut', 'smut': 'Smut', 'sounding': 'Smut',
  'squirt': 'Smut', 'tentacles': 'Smut', 'trainmolestation': 'Smut', 'uncensored': 'Smut',
  'mpreg': 'Smut', 'roughsex': 'Smut', 'stockings': 'Smut', 'virgin': 'Smut',
  'adaptedtoanime': 'General', 'africa': 'General', 'aliens': 'General', 'allboysschool': 'General',
  'america': 'General', 'ancientkorea': 'General', 'animalcharacteristics': 'General', 'animals': 'General',
  'anthology': 'General', 'awardwinning': 'General', 'basedonadoujinshi': 'General', 'basedonanovel': 'General',
  'basedonawebnovel': 'General', 'basedonananime': 'General', 'boardingschool': 'General', 'boyslove': 'General',
  'cannabalism': 'General', 'cats': 'General', 'chapterartwork': 'General', 'college': 'General',
  'conveniencestore': 'General', 'countryside': 'General', 'cutebaby': 'General', 'danmei': 'General',
  'dogs': 'General', 'egypt': 'General', 'egyptianmythology': 'General', 'gl': 'General',
  'gameelements': 'General', 'genshinimpact': 'General', 'gintama': 'General', 'goblin': 'General',
  'guideverse': 'General', 'hacker': 'General', 'hiatus': 'General', 'hockey': 'General',
  'honkaistarrail': 'General', 'jjk': 'General', 'longstrip': 'General', 'manhua': 'General',
  'music': 'General', 'nobility': 'General', 'officeworkers': 'General', 'omegaverse': 'General',
  'oneshot': 'General', 'photography': 'General', 'police': 'General', 'russia': 'General',
  'schoolmates': 'General', 'shortstory': 'General', 'snakes': 'General', 'thai': 'General',
  'transferstudents': 'General', 'unique': 'General', 'webcomic': 'General', 'worklife': 'General',
  'childrenaround': 'General', 'cutepet': 'General', 'dj': 'General', 'manipulation': 'General',
  'noheroacademia': 'General', 'videogame': 'General',
};
// #389: user-approved expanded section list (Tags container + Tag Manager's
// Manage tab). The first four are the original sections; the rest were added
// after reviewing the tag-categorization proposal spreadsheet.
// #402: Themes folded into General per her request (same merge mechanism as
// Appearance->Couple/Time Period->Setting below) -- dropped from the order
// list itself so its header row no longer renders, and TAG_SECTION_ALIASES
// routes anything still resolving to 'Themes' (built-in map or an old
// section override) into 'General' instead.
// #426: 'Couple' dropped from the order list -- its tags are migrated (see
// runCoupleToPersonalityMigrationOnce) into the Notes container's
// Personality pool instead, per her request. Same mechanism as the earlier
// Themes->General merge: TAG_SECTION_ALIASES below routes anything still
// resolving to 'Couple' (the static TAG_SECTIONS map, which has ~40 tags
// pointing straight at it, or an old TAG_SECTION_OVERRIDES entry) into the
// new 'Personality' bucket now, so an existing Couple tag on a read renders
// right alongside the other words that migrated with it instead of landing
// in General.
// #426: 'Personality' added so the Couple tags she just merged into the
// Notes container's Personality pool have a home of their own in Manage
// Sections, rather than dumping into General -- and so any custom word she
// types fresh into a Personality picker shows up there too, manageable the
// same way as any other tag section.
const TAG_SECTION_ORDER = ['Smut', 'Setting', 'Format', 'Personality', 'General'];
// Sections merged later at the user's request: Appearance/Tropes/Occupation
// folded into Couple (now Personality, see above), Time Period folded into
// Setting, Themes folded into General. Aliases keep older mappings/
// overrides valid.
const TAG_SECTION_ALIASES = { 'Couple': 'Personality', 'Appearance': 'Personality', 'Time Period': 'Setting', 'Fandom': 'Format', 'Tropes': 'Personality', 'Occupation': 'Personality', 'Themes': 'General' };
// #390: searchable merge-target picker for the Tag Manager's merge button.
// Replaces the old free-text prompt(): shows a type-to-filter list of every
// existing tag (except the one being merged) and resolves with the exact
// stored spelling of the one the user picks, or null if cancelled.
function pickMergeTarget(name) {
  return new Promise((resolve) => {
    const counts = allTagCounts();
    const names = Object.keys(counts)
      .filter((t) => t !== name && !isHiddenTag(t))
      .sort((a, b) => capTag(a).localeCompare(capTag(b)));
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(11,15,43,.55);z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;';
    const title = escapeHtml(capTag(name));
    ov.innerHTML =
      '<div style="background:var(--card);border:3px solid var(--border);box-shadow:7px 7px 0 var(--border);width:100%;max-width:420px;max-height:80vh;display:flex;flex-direction:column;">' +
      '<div style="background:var(--pink);border-bottom:3px solid var(--border);padding:10px 14px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;font-size:13px;color:var(--text);">Merge "' + title + '" into…</div>' +
      '<div style="padding:12px 14px 6px;font-size:12px;color:var(--text-dim);">Its entries get the tag you pick, and "' + title + '" disappears.</div>' +
      '<div style="padding:0 14px 10px;"><input type="text" id="merge-pick-input" placeholder="Start typing a tag…" autocomplete="off" style="width:100%;box-sizing:border-box;padding:10px;border:2px solid var(--border);font-size:16px;background:var(--card);color:var(--text);"></div>' +
      '<div id="merge-pick-list" style="overflow-y:auto;flex:1 1 auto;border-top:2px solid var(--border);min-height:80px;"></div>' +
      '<div style="padding:10px 14px;border-top:2px solid var(--border);text-align:right;"><button type="button" id="merge-pick-cancel" class="ref-btn" style="padding:8px 14px;">Cancel</button></div>' +
      '</div>';
    document.body.appendChild(ov);
    const input = ov.querySelector('#merge-pick-input');
    const list = ov.querySelector('#merge-pick-list');
    let shown = [];
    let hi = 0;
    let onKey = null;
    const finish = (val) => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(val); };
    const draw = () => {
      const q = normalizeTagKey(input.value);
      const rawQ = input.value.trim().toLowerCase();
      shown = names.filter((t) => !q || normalizeTagKey(t).includes(q) || t.toLowerCase().includes(rawQ));
      if (hi >= shown.length) hi = Math.max(0, shown.length - 1);
      list.innerHTML = shown.length
        ? shown.map((t, i) => '<div data-pick="' + i + '" style="padding:9px 14px;cursor:pointer;display:flex;justify-content:space-between;gap:8px;border-bottom:1px solid var(--pink-soft);' + (i === hi ? 'background:var(--pink-soft);' : '') + '"><span>' + escapeHtml(capTag(t)) + '</span><span style="color:var(--text-dim);font-size:12px;">' + counts[t] + '</span></div>').join('')
        : '<div style="padding:14px;color:var(--text-dim);font-size:13px;">No matching tags</div>';
      list.querySelectorAll('[data-pick]').forEach((el) => {
        el.onclick = () => finish(shown[Number(el.getAttribute('data-pick'))]);
      });
      const cur = list.querySelector('[data-pick="' + hi + '"]');
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    };
    onKey = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); hi = Math.min(shown.length - 1, hi + 1); draw(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); hi = Math.max(0, hi - 1); draw(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); if (shown[hi]) finish(shown[hi]); }
    };
    document.addEventListener('keydown', onKey, true);
    input.oninput = () => { hi = 0; draw(); };
    ov.querySelector('#merge-pick-cancel').onclick = () => finish(null);
    ov.addEventListener('mousedown', (ev) => { if (ev.target === ov) finish(null); });
    draw();
    input.focus();
  });
}
// Same searchable merge-target picker as pickMergeTarget above, just over
// COLLECTIONS (awards/playlists) instead of tags.
// #433: system collections (On HD, Artwork, etc.) used to be excluded
// entirely -- as both source and target -- because the old mergeCollections
// only ever touched the `collections` array, which doesn't mean anything
// for a tag-backed system collection. Now that mergeCollections goes
// through addEntryToCollection/removeEntryFromCollection (tag-aware either
// way), they're valid on both sides: merging INTO one tags every moved
// read with that system flag, and merging one AWAY moves its members and
// clears their tag, but the built-in collection itself stays (it's a
// permanent toggle, never actually deletable -- see mergeCollections).
function pickCollectionMergeTarget(c) {
  return new Promise((resolve) => {
    const candidates = collectionsOfKind(c.kind).filter((x) => x.id !== c.id);
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(11,15,43,.55);z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;';
    const title = escapeHtml(c.name);
    const label = c.kind === 'award' ? 'award' : 'playlist';
    const article = c.kind === 'award' ? 'an' : 'a';
    const disappearNote = systemDef(c.id) ? ('Its reads move to the ' + label + ' you pick; "' + title + '" is built in, so it stays (just empty until something new qualifies).') : ('Its reads move to the ' + label + ' you pick, and "' + title + '" disappears.');
    ov.innerHTML =
      '<div style="background:var(--card);border:3px solid var(--border);box-shadow:7px 7px 0 var(--border);width:100%;max-width:420px;max-height:80vh;display:flex;flex-direction:column;">' +
      '<div style="background:var(--pink);border-bottom:3px solid var(--border);padding:10px 14px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;font-size:13px;color:var(--text);">Merge "' + title + '" into…</div>' +
      '<div style="padding:12px 14px 6px;font-size:12px;color:var(--text-dim);">' + disappearNote + '</div>' +
      '<div style="padding:0 14px 10px;"><input type="text" id="coll-merge-pick-input" placeholder="Start typing ' + article + ' ' + label + '…" autocomplete="off" style="width:100%;box-sizing:border-box;padding:10px;border:2px solid var(--border);font-size:16px;background:var(--card);color:var(--text);"></div>' +
      '<div id="coll-merge-pick-list" style="overflow-y:auto;flex:1 1 auto;border-top:2px solid var(--border);min-height:80px;"></div>' +
      '<div style="padding:10px 14px;border-top:2px solid var(--border);text-align:right;"><button type="button" id="coll-merge-pick-cancel" class="ref-btn" style="padding:8px 14px;">Cancel</button></div>' +
      '</div>';
    document.body.appendChild(ov);
    const input = ov.querySelector('#coll-merge-pick-input');
    const list = ov.querySelector('#coll-merge-pick-list');
    let shown = [];
    let hi = 0;
    let onKey = null;
    const finish = (val) => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(val); };
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      shown = candidates.filter((x) => !q || x.name.toLowerCase().includes(q));
      if (hi >= shown.length) hi = Math.max(0, shown.length - 1);
      list.innerHTML = shown.length
        ? shown.map((x, i) => '<div data-pick="' + i + '" style="padding:9px 14px;cursor:pointer;display:flex;justify-content:space-between;gap:8px;border-bottom:1px solid var(--pink-soft);' + (i === hi ? 'background:var(--pink-soft);' : '') + '"><span>' + escapeHtml(x.name) + '</span><span style="color:var(--text-dim);font-size:12px;">' + collectionMembers(x).length + '</span></div>').join('')
        : '<div style="padding:14px;color:var(--text-dim);font-size:13px;">No other ' + label + 's</div>';
      list.querySelectorAll('[data-pick]').forEach((el) => {
        el.onclick = () => finish(shown[Number(el.getAttribute('data-pick'))]);
      });
      const cur = list.querySelector('[data-pick="' + hi + '"]');
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    };
    onKey = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); hi = Math.min(shown.length - 1, hi + 1); draw(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); hi = Math.max(0, hi - 1); draw(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); if (shown[hi]) finish(shown[hi]); }
    };
    document.addEventListener('keydown', onKey, true);
    input.oninput = () => { hi = 0; draw(); };
    ov.querySelector('#coll-merge-pick-cancel').onclick = () => finish(null);
    ov.addEventListener('mousedown', (ev) => { if (ev.target === ov) finish(null); });
    draw();
    input.focus();
  });
}
// Merges c into target: every member of c (via collectionMembers, which
// already knows how to read a system collection's tag-based membership vs
// a regular one's `collections` array) is moved over using the same
// addEntryToCollection/removeEntryFromCollection helpers everything else
// uses -- so this is correct whether c or target is a built-in collection
// (On HD, Artwork, etc.) or a regular one, instead of only ever touching
// the `collections` array directly, which silently did nothing for a
// system source/target. #433: built-in collections are never actually
// deleted here (they're permanent toggles, not registry rows that can go
// away) -- only a regular playlist is removed once its members are moved.
async function mergeCollections(c, target) {
  const members = collectionMembers(c);
  for (const e of members) {
    await removeEntryFromCollection(e, c);
    await addEntryToCollection(e, target);
  }
  if (!systemDef(c.id)) {
    c.deleted = true;
    await persistCollections([c.id]);
  }
}
// Shared tag-action flows -- the actual logic behind hide/merge/rename/
// delete, factored out so both the Active/Hidden tab's inline icon buttons
// AND the Manage Sections quick-actions popup (openTagQuickActions below)
// call the exact same code instead of two copies that can drift apart.
// Each resolves to true if something actually changed (so callers know
// whether a re-render is warranted), false if cancelled/no-op.
// #426: a Couple tag that migrated into Personality (or any word she's
// since typed into a Personality picker) is also a real, managed member of
// CUSTOM_PERSONALITY_WORDS, kept separately from the plain tag string so
// the per-lead picker knows which words are "hers". The built-in Temperament/
// Archetype/Energy presets are fixed app vocabulary, not something renamed
// or deleted via the tag manager, so this only ever matches custom words.
function findCustomPersonalityWord(name) {
  return Array.from(CUSTOM_PERSONALITY_WORDS).find((w) => w.toLowerCase() === name.toLowerCase());
}
async function tagRenameFlow(oldName) {
  const newName = prompt('Rename tag "' + oldName + '" to:', oldName);
  if (!newName || !newName.trim() || newName.trim() === oldName) return false;
  let nn = newName.trim();
  if (isHiddenTag(nn)) { showToast('That name is blocked/hidden — pick another'); return false; }
  // #384: if what was typed case/punctuation-insensitively matches a
  // DIFFERENT tag that already exists, snap to that tag's exact stored
  // spelling instead of the literal typed text -- otherwise a casing slip
  // ("Based on a Web Novel" vs "Based On A Web Novel") silently creates a
  // third near-duplicate string instead of actually merging, which is the
  // whole point of renaming to an existing tag name.
  const existingTagNames = Object.keys(allTagCounts());
  const nnKey = normalizeTagKey(nn);
  const canonicalMatch = existingTagNames.find((t) => t !== oldName && normalizeTagKey(t) === nnKey);
  if (canonicalMatch) nn = canonicalMatch;
  // #426: renaming a managed Personality word here, not just the plain tag
  // string -- keep the actual per-lead picks (and the CUSTOM_PERSONALITY_
  // WORDS pool itself) in sync so this one rename updates everywhere, same
  // as renaming any other tag section's entries.
  const personalityMatch = findCustomPersonalityWord(oldName);
  if (personalityMatch) await renameCustomPersonalityWord(personalityMatch, nn);
  for (const e of ALL_ENTRIES) {
    let changed = false;
    if ((e.tags || []).includes(oldName)) {
      e.tags = Array.from(new Set(e.tags.map((t) => (t === oldName ? nn : t))));
      changed = true;
    }
    if ((e.customTags || []).includes(oldName)) {
      e.customTags = Array.from(new Set(e.customTags.map((t) => (t === oldName ? nn : t))));
      changed = true;
    }
    if (personalityMatch) {
      ['uke', 'semi'].forEach((who) => {
        if (!e[who]) return;
        const arr = toPickArray(e[who].customPersonality);
        if (arr.some((x) => x.toLowerCase() === oldName.toLowerCase())) {
          e[who].customPersonality = Array.from(new Set(arr.map((x) => (x.toLowerCase() === oldName.toLowerCase() ? nn : x))));
          changed = true;
        }
      });
      if (changed) syncPersonalityTags(e);
    }
    if (changed) await saveEntry(e);
  }
  showToast('Renamed');
  return true;
}
// #475: shared direct-merge core (no "which tag?" prompt) -- factored out of
// tagMergeFlow below so the automatic "💡 Suggestions" merge button and the
// new "🔎 Check a Tag for Duplicates" panel can both merge in one click
// without duplicating this logic a third time, and both now get the same
// Personality-word fold-in (#426) that only tagMergeFlow used to have (the
// Suggestions panel's merge button had its own older copy that was missing
// it -- folded in here too).
async function mergeTagDirect(dropName, keepName) {
  const personalityMatch = findCustomPersonalityWord(dropName);
  if (personalityMatch) {
    if (!allKnownPersonalityWords().has(keepName.toLowerCase())) await addCustomPersonalityWord(keepName);
    await deleteCustomPersonalityWord(personalityMatch);
  }
  for (const e of ALL_ENTRIES) {
    let changed = false;
    if ((e.tags || []).includes(dropName)) {
      e.tags = e.tags.filter((t) => t !== dropName);
      if (!e.tags.includes(keepName) && !(e.customTags || []).includes(keepName)) e.tags.push(keepName);
      changed = true;
    }
    if ((e.customTags || []).includes(dropName)) {
      e.customTags = e.customTags.filter((t) => t !== dropName);
      if (!(e.tags || []).includes(keepName) && !e.customTags.includes(keepName)) e.customTags.push(keepName);
      changed = true;
    }
    if (personalityMatch) {
      ['uke', 'semi'].forEach((who) => {
        if (!e[who]) return;
        const arr = toPickArray(e[who].customPersonality);
        if (arr.some((x) => x.toLowerCase() === dropName.toLowerCase())) {
          e[who].customPersonality = Array.from(new Set(arr.map((x) => (x.toLowerCase() === dropName.toLowerCase() ? keepName : x))));
          changed = true;
        }
      });
      if (changed) syncPersonalityTags(e);
    }
    if (changed) await saveEntry(e);
  }
}
async function tagMergeFlow(name) {
  const target = await pickMergeTarget(name);
  if (!target || target === name) return false;
  await mergeTagDirect(name, target);
  showToast(`Merged "${name}" into "${target}"`);
  return true;
}
async function tagDeleteFlow(name) {
  if (!await confirmModal('Delete tag "' + name + '" from every entry? This can\'t be undone.')) return false;
  // #426: if this is a managed Personality word, drop it from the pool and
  // unpick it from every lead that had it, same as deleting any other tag.
  const personalityMatch = findCustomPersonalityWord(name);
  if (personalityMatch) await deleteCustomPersonalityWord(personalityMatch);
  for (const e of ALL_ENTRIES) {
    let changed = false;
    if ((e.tags || []).includes(name)) { e.tags = e.tags.filter((t) => t !== name); changed = true; }
    if ((e.customTags || []).includes(name)) { e.customTags = e.customTags.filter((t) => t !== name); changed = true; }
    if (personalityMatch) {
      ['uke', 'semi'].forEach((who) => {
        if (!e[who]) return;
        const arr = toPickArray(e[who].customPersonality);
        if (arr.some((x) => x.toLowerCase() === name.toLowerCase())) {
          e[who].customPersonality = arr.filter((x) => x.toLowerCase() !== name.toLowerCase());
          changed = true;
        }
      });
      if (changed) syncPersonalityTags(e);
    }
    if (changed) await saveEntry(e);
  }
  await recordDeletedTag(name);
  showToast('Deleted — won\'t come back from future imports either');
  return true;
}
async function tagHideToggleFlow(name) {
  const nowHidden = !USER_HIDDEN_TAG_KEYS.has(normalizeTagKey(name));
  await setTagSoftHidden(name, nowHidden);
  showToast(nowHidden ? 'Hidden from filters' : 'Shown in filters again');
  return true;
}
// Manage Sections: clicking a tag chip (as opposed to dragging it) pops up
// the same hide/merge/rename/delete actions the Active tab's inline icons
// give you, since drag-and-drop there is for sorting into buckets, not
// day-to-day tag upkeep -- no reason she should have to leave Manage
// Sections and go find the tag in Active just to merge or rename it.
function openTagQuickActions(tagName) {
  const counts = allTagCounts();
  const count = counts[tagName] || 0;
  const hidden = USER_HIDDEN_TAG_KEYS.has(normalizeTagKey(tagName));
  const secLabel = !isUnassignedTag(tagName) ? sectionForTag(tagName) : 'Unassigned';
  openModal(`
    <h3>${escapeHtml(capTag(tagName))}</h3>
    <div style="color:var(--text-dim);font-size:12px;margin-bottom:14px;">${count} entr${count === 1 ? 'y' : 'ies'} · ${escapeHtml(secLabel)}</div>
    <div class="modal-actions" style="flex-wrap:wrap;justify-content:flex-start;gap:8px;">
      <button class="ref-btn" data-qa-hide="1">${hidden ? '👁️ Show in filters' : '🙈 Hide from filters'}</button>
      <button class="ref-btn" data-qa-merge="1">🔀 Merge</button>
      <button class="ref-btn" data-qa-rename="1">✏️ Rename</button>
      <button class="ref-btn" data-qa-delete="1">🗑️ Delete</button>
    </div>
    <div class="modal-actions" style="margin-top:16px;"><button class="btn-ghost" data-close-modal="1">Close</button></div>
  `, { centered: true });
  const wire = (sel, flow) => {
    const btn = document.querySelector(sel);
    if (!btn) return;
    btn.onclick = async () => {
      const changed = await flow(tagName);
      closeModal();
      if (changed) render();
    };
  };
  wire('[data-qa-hide]', tagHideToggleFlow);
  wire('[data-qa-merge]', tagMergeFlow);
  wire('[data-qa-rename]', tagRenameFlow);
  wire('[data-qa-delete]', tagDeleteFlow);
}
function newTagBuckets() { const o = {}; tagSectionOrder().forEach((s) => { o[s] = []; }); return o; }
Object.assign(TAG_SECTIONS, {
  // Appearance
  'cutebaby': 'Appearance', 'glasses': 'Appearance', 'handicapped': 'Appearance', 'musclebottom': 'Appearance', 'muscletop': 'Appearance', 'piercings': 'Appearance', 'prettybottom': 'Appearance', 'prettytop': 'Appearance', 'stockings': 'Appearance', 'tattooedlead': 'Appearance',
  // Fandom
  'genshinimpact': 'Fandom', 'gintama': 'Fandom', 'honkaistarrail': 'Fandom', 'jjk': 'Fandom', 'noheroacademia': 'Fandom',
  // Format
  // #454: B&W/Color (formerly the Stats "Style" dropdown, removed entirely)
  // are now plain, manageable tags filed under Format.
  'bwcoloring': 'Format', 'color': 'Format',
  'adaptation': 'Format', 'adaptedtoanime': 'Format', 'aibl': 'Format', 'anthology': 'Format', 'awardwinning': 'Format', 'basedonadoujinshi': 'Format', 'basedonananime': 'Format', 'basedonawebnovel': 'Format', 'boyslove': 'Format', 'danmei': 'Format', 'dj': 'Format', 'gl': 'Format', 'hiatus': 'Format', 'longstrip': 'Format', 'manhua': 'Format', 'oneshot': 'Format', 'selfpublished': 'Format', 'shortstory': 'Format', 'shounen': 'Format', 'shounenai': 'Format', 'unique': 'Format', 'webcomic': 'Format',
  // Occupation
  'baseball': 'Occupation', 'bodyguard': 'Occupation', 'bodyguards': 'Occupation', 'boxing': 'Occupation', 'camboy': 'Occupation', 'carracer': 'Occupation', 'ceosecretaryrelationship': 'Occupation', 'copcriminalpairing': 'Occupation', 'coworkers': 'Occupation', 'delinquents': 'Occupation', 'detectives': 'Occupation', 'doctors': 'Occupation', 'espionage': 'Occupation', 'gangsmafiapaidkillers': 'Occupation', 'hacker': 'Occupation', 'hockey': 'Occupation', 'idols': 'Occupation', 'knight': 'Occupation', 'mafia': 'Occupation', 'music': 'Occupation', 'nobility': 'Occupation', 'officeromance': 'Occupation', 'officeworkers': 'Occupation', 'photographer': 'Occupation', 'photography': 'Occupation', 'police': 'Occupation', 'royalty': 'Occupation', 'sexworker': 'Occupation', 'skateboarding': 'Occupation', 'sports': 'Occupation', 'worklife': 'Occupation',
  // Setting
  'africa': 'Setting', 'allboysschool': 'Setting', 'america': 'Setting', 'boardingschool': 'Setting', 'church': 'Setting', 'college': 'Setting', 'conveniencestore': 'Setting', 'countryside': 'Setting', 'egypt': 'Setting', 'highschool': 'Setting', 'prisonjail': 'Setting', 'russia': 'Setting', 'schoolfriends': 'Setting', 'schoollife': 'Setting', 'schoolmates': 'Setting', 'thai': 'Setting', 'transferstudents': 'Setting', 'western': 'Setting',
  // Time Period
  'ancientgreece': 'Time Period', 'apocalypse': 'Time Period', 'dystopianpostapocalypse': 'Time Period', 'future': 'Time Period', 'historical': 'Time Period', 'medieval': 'Time Period', 'postapocalyptic': 'Time Period', 'ww2': 'Time Period',
  // Tropes
  'adultcouples': 'Tropes', 'agegap': 'Tropes', 'amnesia': 'Tropes', 'awesomesidecouple': 'Tropes', 'blackmail': 'Tropes', 'childhoodfriends': 'Tropes', 'comingofage': 'Tropes', 'contract': 'Tropes', 'contractmarriage': 'Tropes', 'crazybottom': 'Tropes', 'deathofalovedone': 'Tropes', 'debt': 'Tropes', 'enemiestolovers': 'Tropes', 'fallingforthemark': 'Tropes', 'fatedlovers': 'Tropes', 'forcedproximity': 'Tropes', 'friendstolovers': 'Tropes', 'genderbender': 'Tropes', 'goodcommunication': 'Tropes', 'harem': 'Tropes', 'hiddenidentity': 'Tropes', 'imprisoned': 'Tropes', 'isekai': 'Tropes', 'jealousy': 'Tropes', 'malefemalepairing': 'Tropes', 'manipulation': 'Tropes', 'marriageproposal': 'Tropes', 'masterservantrelationship': 'Tropes', 'matureromance': 'Tropes', 'misunderstanding': 'Tropes', 'neighbors': 'Tropes', 'obsessivelove': 'Tropes', 'onebed': 'Tropes', 'onenightstand': 'Tropes', 'oppositesattract': 'Tropes', 'orphans': 'Tropes', 'personinastrangeworld': 'Tropes', 'polyamory': 'Tropes', 'possessivelovers': 'Tropes', 'psychobottom': 'Tropes', 'psychotop': 'Tropes', 'redthread': 'Tropes', 'reincarnation': 'Tropes', 'revenge': 'Tropes', 'richpoordynamics': 'Tropes', 'rivalstolovers': 'Tropes', 'roommates': 'Tropes', 'secretchild': 'Tropes', 'stalker': 'Tropes', 'stalking': 'Tropes', 'studentteacherrelationship': 'Tropes', 'timeloop': 'Tropes', 'timetravel': 'Tropes', 'trappedinavideogame': 'Tropes', 'unrequitedending': 'Tropes', 'unrequitedlove': 'Tropes', 'yanderebottom': 'Tropes', 'yanderetop': 'Tropes',
});
Object.assign(TAG_SECTIONS, {
  'action': 'Themes',
  'adventure': 'Themes',
  'fantasy': 'Themes',
  'supernatural': 'Themes',
  'horror': 'Themes',
  'mystery': 'Themes',
  'thriller': 'Themes',
  'drama': 'Themes',
  'romance': 'Themes',
  'scifi': 'Themes',
  'sliceoflife': 'Themes',
  'dark': 'Themes',
  'angst': 'Themes',
  'funny': 'Themes',
  'sooooosweet': 'Themes',
  'psychological': 'Themes',
  'philosophical': 'Themes',
  'emotionaldamagetragedy': 'Themes',
  'sadending': 'Themes',
  'crime': 'Themes',
  'survival': 'Themes',
  'magic': 'Themes',
  'superpowers': 'Themes',
  'psychicpowers': 'Themes',
  'vampire': 'Themes',
  'zombies': 'Themes',
  'ghosts': 'Themes',
  'demons': 'Themes',
  'monsters': 'Themes',
  'aliens': 'Themes',
  'goblin': 'Themes',
  'gods': 'Themes',
  'mermaid': 'Themes',
  'curse': 'Themes',
  'cats': 'Themes',
  'dogs': 'Themes',
  'snakes': 'Themes',
  'animals': 'Themes',
  'animalcharacteristics': 'Themes',
  'animaltransformation': 'Themes',
  'cutepet': 'Themes',
  'cute': 'Themes',
  'christmas': 'Themes',
  'halloween': 'Themes',
  'egyptianmythology': 'Themes',
});
function sectionForTag(t) {
  const key = normalizeTagKey(t);
  // #426: used to return 'Couple' here -- now that 'Couple' is gone from
  // TAG_SECTION_ORDER, returning it directly (bypassing the fallback check
  // below) would make newTagBuckets()-based code try to push into a bucket
  // that no longer exists and throw. Flag tags themselves aren't part of
  // what's migrating into Personality (that's the NSFW/On HD/Favorite/
  // Artwork "flags" and the Couple-section tags respectively -- two
  // different asks), so they just land in General now, same as everything
  // else that used to resolve to the now-gone Couple section.
  if (/^(green|red|black) ?flag/.test(key) && !TAG_SECTION_OVERRIDES[key]) return 'General';
  // #426: any known Personality word -- a fixed Temperament/Archetype/
  // Energy preset (e.g. "Psycho", "Black Cat Energy"), not just a custom/
  // migrated one -- defaults into the new Personality bucket, same as every
  // other tag, with an explicit override still winning if she's dragged it
  // somewhere else on purpose. isPersonalityTagKey covers both; the
  // narrower findCustomPersonalityWord (custom words only) is reserved for
  // the rename/merge/delete hooks, since the built-in presets aren't
  // renamed or deleted that way.
  if (!TAG_SECTION_OVERRIDES[key] && !TAG_SECTIONS[key] && isPersonalityTagKey(key)) return 'Personality';
  const raw = TAG_SECTION_OVERRIDES[key] || TAG_SECTIONS[key] || 'General';
  const s = TAG_SECTION_ALIASES[raw] || raw;
  return tagSectionOrder().includes(s) ? s : 'General';
}
// A tag is "unassigned" until it has an explicit section (built-in map or the
// user's own drag/assign). Shown in a temporary bucket in Manage Sections.
function isUnassignedTag(t) {
  const key = normalizeTagKey(t);
  if (TAG_SECTION_OVERRIDES[key] || TAG_SECTIONS[key]) return false;
  if (/^(green|red|black) ?flag/.test(key)) return false;
  // #466: her reiteration -- "all tags across the app should be able to be
  // viewed and managed from the tags menu item page." A personality
  // preset/custom word with no explicit section override used to fall
  // through to here and get classified "unassigned" at the TOP level, even
  // though sectionForTag() already resolves it straight to Personality (see
  // its own isPersonalityTagKey fallback just above). That mismatch meant
  // renderTagManageBuckets() -- which checks isUnassignedTag() BEFORE ever
  // calling sectionForTag() -- sorted it into the page's generic top-level
  // Unassigned pile instead of into buckets['Personality'], so it never
  // reached Personality's own "Unassigned" inner row (renderPersonalityBody)
  // at all. Mirroring sectionForTag's Personality fallback here keeps the
  // two checks in sync.
  if (isPersonalityTagKey(key)) return false;
  return true;
}
// #362: Tag Manager parenthetical marker -- only for tags that are actually
// listed in TAG_SECTIONS (i.e. one of the 4 Tags-container buckets); tags
// with no explicit section (flags, NSFW/On HD/style tags, brand-new custom
// tags not yet categorized) get no marker.
// Bug fix: this used to check TAG_SECTIONS (the hardcoded built-in map)
// directly, so a tag that only had a SECTION OVERRIDE -- from dragging it
// into a bucket in Manage Sections, or a flag tag's automatic Couple
// placement -- never got its "(section)" label here even though it really
// does have a section. Routes through the same sectionForTag()/
// isUnassignedTag() resolver Manage Sections itself uses, so this label
// always matches where a tag actually lives.
function tagMgrSectionSuffix(t) {
  if (isUnassignedTag(t)) return '';
  const sec = sectionForTag(t);
  return sec ? ` <span class="tagmgr-section-tag">(${sec.toLowerCase()})</span>` : '';
}

// #335: display-only capitalization -- never touches stored tag text, only
// how it's shown. Capitalizes the first letter of each word so tags read
// consistently ("public play" and "Public play" both show as "Public
// Play") regardless of how they were originally typed in. Words that are
// already fully uppercase are left alone so real acronyms (BDSM, BL, JJK,
// PWP) don't get mangled into "Bdsm"/"Jjk".
function capTag(s) {
  return String(s || '').split(' ').map((w) => {
    if (!w) return w;
    if (w === w.toUpperCase() && /[A-Z]/.test(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ');
}

function levenshteinDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
}

// Finds existing tags that look like they might be the same concept as
// `query` — substring matches (either direction) plus a small edit-distance
// tolerance for typos/spacing/casing differences. Exact matches (already
// caught by the "already exists" check in the Add handler) are excluded.
// #366: singular/plural equivalence -- strips a trailing "s"/"es"/"ies" so
// "Apocalypse"/"Apocalypses", "Vampire"/"Vampires", "Baby"/"Babies" all
// collapse to the same key. Deliberately crude (no dictionary, no AI) but
// covers the common English pluralization patterns the user asked for.
function pluralNormalizeKey(normKey) {
  // Strip only ONE trailing "s" for the common case (apocalypse/apocalypses,
  // vampire/vampires) -- most English plurals just add "s", including words
  // that already end in a silent "e". A separate "-es" branch here would
  // wrongly strip 2 chars off those (turning "vampires" into "vampir"), so
  // "-es" plurals of s/x/z/ch/sh-ending words (box/boxes) are an accepted,
  // rarer miss rather than breaking the common case.
  if (normKey.endsWith('ies') && normKey.length > 5) return normKey.slice(0, -3) + 'y';
  if (normKey.endsWith('s') && normKey.length > 3) return normKey.slice(0, -1);
  return normKey;
}
// #366: word-order-independent key for multi-word tags -- "Paid Killers
// Mafia" and "Mafia Paid Killers" both become "killers mafia paid", so
// reordered phrasings of the same words are caught even though they share
// no useful substring and have a large edit distance.
function tagWordOrderKey(name) {
  const words = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).sort();
  return words.length > 1 ? words.join(' ') : '';
}
function findSimilarTags(query) {
  const q = normalizeTagKey(query);
  if (!q || q.length < 2) return [];
  const names = Object.keys(allTagCounts());
  const results = [];
  const qPlural = pluralNormalizeKey(q);
  const qWordKey = tagWordOrderKey(query);
  for (const name of names) {
    const norm = normalizeTagKey(name);
    if (!norm || norm === q) continue;
    // A hidden tag isn't offered as a "reuse this instead" suggestion — if
    // it's hidden, it shouldn't resurface anywhere as a possible tag to use.
    if (isHiddenTag(name)) continue;
    let match = norm.includes(q) || q.includes(norm);
    if (!match) {
      const dist = levenshteinDistance(norm, q);
      if (dist <= 2 && Math.max(norm.length, q.length) >= 4) match = true;
    }
    if (!match && pluralNormalizeKey(norm) === qPlural) match = true;
    if (!match) {
      const nameWordKey = tagWordOrderKey(name);
      if (nameWordKey && qWordKey && nameWordKey === qWordKey) match = true;
    }
    if (match) results.push(name);
  }
  return results.slice(0, 6);
}

// "Hide this" suggestions: active tags used on only 1-2 entries — low value
// as a filter, likely clutter. "Merge these" suggestions: pairs of active
// tags that look like the same concept (substring/near-typo match, reusing
// the same similarity check the "type a new tag" flow already uses).
// Both remember dismissals via IGNORED_TAG_SUGGESTIONS so declining one
// doesn't make it pop up again next time Tag Manager opens.
function tagHideSuggestions(activeNames, counts) {
  return activeNames
    .filter((t) => counts[t] <= 1 && !IGNORED_TAG_SUGGESTIONS.has('hide:' + normalizeTagKey(t)))
    .sort((a, b) => counts[a] - counts[b])
    .slice(0, 6)
    .map((t) => ({ type: 'hide', tag: t, count: counts[t], sig: 'hide:' + normalizeTagKey(t) }));
}
// #477: ignoreDismissed lets the "Scan Active Tags for Duplicates" button
// (TAG_MGR_DUPSCAN_RESULTS) reuse this same pair-finding logic but show
// EVERY possible duplicate, including pairs dismissed from the automatic
// "💡 Suggestions" panel before -- the whole point of that scan is a
// from-scratch look at the full active list, not a filtered one.
function tagMergeSuggestions(activeNames, counts, opts) {
  const ignoreDismissed = !!(opts && opts.ignoreDismissed);
  const seen = new Set();
  const out = [];
  for (const a of activeNames) {
    for (const b of findSimilarTags(a)) {
      if (!activeNames.includes(b)) continue;
      const sigKey = [normalizeTagKey(a), normalizeTagKey(b)].sort().join('|');
      if (seen.has(sigKey)) continue;
      seen.add(sigKey);
      if (!ignoreDismissed && IGNORED_TAG_SUGGESTIONS.has('merge:' + sigKey)) continue;
      out.push({ type: 'merge', tagA: a, tagB: b, sig: 'merge:' + sigKey, combinedCount: (counts[a] || 0) + (counts[b] || 0) });
    }
  }
  // #475: her catch -- used to cap at 6 pairs here, hiding most of them on a
  // tag list with a lot of near-duplicates. Return everything now; the
  // render layer decides how many to show up front and offers "Show all".
  return out.sort((x, y) => x.combinedCount - y.combinedCount);
}

// #367: tags that are handled by dedicated toggle buttons elsewhere (flag
// auto-tags, NSFW/On HD/Favorite/Artwork stat buttons, BW/Color style
// buttons) never show up as draggable chips in the Manage Sections tab --
// they aren't part of the Couple/Themes/Smut/General bucket system at all.
const TAG_MGR_EXCLUDED_KEYS = new Set([
  'greenflagmaincharacter', 'greenflagmainlead',
  'redflagmaincharacter', 'redflagmainlead',
  'blackflagmaincharacter', 'blackflagmainlead',
  'onhd', 'hentai', 'artwork', 'favorite',
]);
// #367: Tag Manager "Manage Sections" tab -- shows the 4 bucket headers
// (reusing the same .tag-section-header/.tag-section-tags look built for
// #361) with every real, non-excluded tag as a draggable chip inside
// whichever bucket it currently resolves to via sectionForTag(). Dropping
// a chip on a different bucket calls setTagSectionOverride() (wired below
// in the drag/drop handlers) and re-renders.
// #455: her feedback -- the "manage tags" section display (header + wrapped
// pill chips + divider between sections) is a distinct look reserved for
// THIS page only -- the per-entry Tags/Personality containers keep their own
// flat/pill treatments (.tag-section-tags-flat etc.), this is a new one
// scoped to .tag-manage-section so it never leaks anywhere else.
function renderTagManageBuckets() {
  const counts = allTagCounts();
  const names = Object.keys(counts)
    .filter((t) => !isHiddenTag(t))
    .filter((t) => !TAG_MGR_EXCLUDED_KEYS.has(normalizeTagKey(t)))
    .sort((a, b) => a.localeCompare(b));
  const buckets = newTagBuckets();
  const unassigned = [];
  names.forEach((t) => { if (isUnassignedTag(t)) unassigned.push(t); else buckets[sectionForTag(t)].push(t); });
  const sectionOrder = tagSectionOrder();
  const chipHtml = (t) => `<div class="tag-chip readonly manage-drag-chip" draggable="true" data-manage-tag="${escapeHtml(t)}" title="Drag to move to a different section, or click for hide/merge/rename/delete">${escapeHtml(capTag(t))}</div>`;
  // #459: her request -- each section (and, below, each Personality inner
  // section) sits in its own bordered container instead of being separated
  // by a plain divider line, so the whole page scans more easily. isLast is
  // no longer used for a divider but kept in the signature so every call
  // site doesn't need touching.
  const sectionBlock = (headerInnerHtml, tagsHtml, dropzoneKey, isLast, extraHtml) => `
    <div class="tag-manage-section">
      <div class="tag-manage-section-header">${headerInnerHtml}</div>
      <div class="tag-manage-section-tags ${dropzoneKey ? 'tag-manage-drop-zone' : ''}" ${dropzoneKey ? `data-manage-dropzone="${escapeHtml(dropzoneKey)}"` : ''}>
        ${tagsHtml || '<span style="color:var(--text-dim);font-size:12.5px;">Nothing here yet.</span>'}
      </div>
      ${extraHtml || ''}
    </div>`;
  // #456: her request -- the Personality bucket gets its own nested inner
  // sections (PERSONALITY_SUBSECTIONS), each a smaller drop zone within the
  // bigger Personality block, plus a "+ Inner Section" button to create more.
  // A Personality tag not yet filed into one of her inner sections shows in
  // its own "Unassigned" sub-row -- same idea as the top-level Unassigned
  // bucket above, just scoped to this one section.
  const renderPersonalityBody = (tags) => {
    const byInner = {};
    const innerUnassigned = [];
    tags.forEach((t) => {
      const inner = PERSONALITY_TAG_SUBSECTION[normalizeTagKey(t)];
      if (inner && PERSONALITY_SUBSECTIONS.some((s) => s.toLowerCase() === inner.toLowerCase())) {
        (byInner[inner] = byInner[inner] || []).push(t);
      } else innerUnassigned.push(t);
    });
    // #459: her request -- the Personality inner sections now get the same
    // up/down reorder arrows the top-level sections already have (see
    // movePersonalitySubsection), and sit in their own bordered container
    // like every other section on this page. "Unassigned" isn't a real
    // tracked subsection (it's just whatever has no inner-section pick yet),
    // so it has no arrows and always sits first.
    return `
      <div class="tag-manage-inner-sections">
        <div class="tag-manage-inner-section">
          <div class="tag-manage-inner-title">Unassigned (${innerUnassigned.length})</div>
          <div class="tag-manage-section-tags tag-manage-drop-zone" data-manage-dropzone="Personality">
            ${innerUnassigned.map(chipHtml).join('') || '<span style="color:var(--text-dim);font-size:12.5px;">Nothing here yet.</span>'}
          </div>
        </div>
        ${PERSONALITY_SUBSECTIONS.map((inner, innerIdx) => `
          <div class="tag-manage-inner-section">
            <div class="tag-manage-inner-header">
              <button class="tag-section-move-btn" data-move-personality-subsection="${escapeHtml(inner)}" data-move-dir="-1" title="Move up" ${innerIdx === 0 ? 'disabled' : ''}>▲</button>
              <div class="tag-manage-inner-title">${escapeHtml(inner)}</div>
              <button class="tag-section-move-btn" data-move-personality-subsection="${escapeHtml(inner)}" data-move-dir="1" title="Move down" ${innerIdx === PERSONALITY_SUBSECTIONS.length - 1 ? 'disabled' : ''}>▼</button>
              <button class="tag-section-move-btn" data-delete-personality-subsection="${escapeHtml(inner)}" title="Delete this inner section">🗑️</button>
            </div>
            <div class="tag-manage-section-tags tag-manage-drop-zone" data-manage-dropzone="personality::${escapeHtml(inner)}">
              ${(byInner[inner] || []).map(chipHtml).join('') || '<span style="color:var(--text-dim);font-size:12.5px;">Drag tags here</span>'}
            </div>
          </div>`).join('')}
      </div>
      <button class="ref-btn" data-create-inner-section="1" style="margin-top:10px;">➕ Inner Section</button>`;
  };
  return `
    <div style="color:var(--text-dim);font-size:12px;margin-bottom:10px;">
      Drag a tag into a different bucket to move it to that section. Use the arrows to reorder the sections themselves. Changes save automatically and sync across devices.
    </div>
    <div class="tag-manage-buckets">
      ${unassigned.length ? sectionBlock(
        `<span class="tag-manage-section-title">Unassigned (${unassigned.length}) — sort these into a section</span>`,
        unassigned.map(chipHtml).join(''), null, false,
      ) : ''}
      ${sectionOrder.map((sec, idx) => {
        // #462: her request -- a section she created herself can be deleted
        // again. Only ever custom ones (CUSTOM_TAG_SECTIONS) get the button;
        // the 5 built-ins (Smut/Setting/Format/Personality/General) are
        // structural and always need to exist, so they never show one.
        const isCustomSection = CUSTOM_TAG_SECTIONS.includes(sec);
        const deleteBtn = isCustomSection ? `<button class="tag-section-move-btn" data-delete-section="${escapeHtml(sec)}" title="Delete this section">🗑️</button>` : '';
        return sec === 'Personality'
        ? `<div class="tag-manage-section">
            <div class="tag-manage-section-header">
              <button class="tag-section-move-btn" data-move-section="${escapeHtml(sec)}" data-move-dir="-1" title="Move up" ${idx === 0 ? 'disabled' : ''}>▲</button>
              <span class="tag-manage-section-title">${escapeHtml(sec)}</span>
              <button class="tag-section-move-btn" data-move-section="${escapeHtml(sec)}" data-move-dir="1" title="Move down" ${idx === sectionOrder.length - 1 ? 'disabled' : ''}>▼</button>
              ${deleteBtn}
            </div>
            ${renderPersonalityBody(buckets[sec])}
          </div>`
        : sectionBlock(
          `<button class="tag-section-move-btn" data-move-section="${escapeHtml(sec)}" data-move-dir="-1" title="Move up" ${idx === 0 ? 'disabled' : ''}>▲</button>
           <span class="tag-manage-section-title">${escapeHtml(sec)}</span>
           <button class="tag-section-move-btn" data-move-section="${escapeHtml(sec)}" data-move-dir="1" title="Move down" ${idx === sectionOrder.length - 1 ? 'disabled' : ''}>▼</button>
           ${deleteBtn}`,
          buckets[sec].map(chipHtml).join(''), sec, idx === sectionOrder.length - 1,
        );
      }).join('')}
    </div>
    <button class="ref-btn" data-create-section="1" style="margin-top:12px;">➕ New Section</button>`;
}

// Shared by renderTagManager() and renderCollectionManager() -- lets the
// Tags page switch what the Active/Hidden/Manage row below is operating on.
// Awards and Playlists reuse that same row (not a separate page of their
// own) per her spec: these are "2 more filters" on one manager, not three
// standalone pages.
// Sort dropdown for the Tags page's Active/Hidden row (see TAG_MGR_SORT).
// Plain <select> rather than another pink button row -- three more buttons
// here would crowd the Active/Hidden line, and a dropdown reads clearly as
// "pick one" the way a row of buttons doesn't.
function tagSortSelectHtml() {
  return `<select id="tagmgr-sort" class="tagmgr-sort-select" title="Sort tags by">
    <option value="alpha" ${TAG_MGR_SORT === 'alpha' ? 'selected' : ''}>Sort: A–Z</option>
    <option value="count" ${TAG_MGR_SORT === 'count' ? 'selected' : ''}>Sort: Most used</option>
    <option value="recent" ${TAG_MGR_SORT === 'recent' ? 'selected' : ''}>Sort: Recently added</option>
  </select>`;
}
// #433: the "Playlists" tab is removed per her request -- playlist
// management (including merge/rename, now also available on built-in
// collections) lives on each playlist's own "Open ›" page from the
// homepage instead, same as "originally designed". TAG_MGR_KIND can no
// longer become 'playlist' from here, so this is always just the one Tags
// tab now (kept as a function/tab-row shell in case another kind is added
// later).
function tagsKindSwitchHtml() {
  return `
    <div class="tagmgr-tabs" style="margin-bottom:8px;">
      <button class="tagmgr-tab ${TAG_MGR_KIND === 'tags' ? 'active' : ''}" data-tagmgr-kind="tags">🏷️ Tags</button>
      ${TAG_MGR_KIND === 'tags' ? `<button class="tagmgr-tab ${TAG_MGR_TAB === 'manage' ? 'active' : ''}" data-tagmgr-tab="manage">🗂️ Manage Sections</button>` : ''}
    </div>`;
}

// Playlist manager. (#419: Awards merged into Playlists -- this used to be
// shared with an 'award' kind too, kept the `kind` param since nothing else
// needs to change, but it's always called with 'playlist' now.) Active/
// Hidden are filters (shared tab row with Tags -- see renderTagManager);
// every row carries the full action set -- hide/show, merge, rename,
// delete, reorder -- same as Tags' Active rows, per her call on the scope
// of this. No separate "Manage" tab/page anymore: it used to hold
// reorder+rename+delete behind its own click, but that's all inline now.
function renderCollectionManager(kind) {
  ensureSystemCollections();
  const label = 'Playlist';
  const labelPlural = 'Playlists';
  const icon = '📜';
  const all = collectionsOfKind(kind);
  const activeList = activeCollectionsOfKind(kind);
  const hiddenList = hiddenCollectionsOfKind(kind);
  const names = TAG_MGR_TAB === 'hidden' ? hiddenList : activeList;

  // data-tag-name is deliberately reused (not a new attribute) so the one
  // existing #tagmgr-search filter below works unmodified for these rows too.
  // Move up/down and its disabled state are computed against the *full*
  // kind-wide order (`all`), not whichever active/hidden subset is showing,
  // so order stays one single, consistent sequence across both tabs.
  const rowHtml = (c) => {
    const idx = all.findIndex((x) => x.id === c.id);
    return `
    <div class="tagmgr-row" data-tag-name="${escapeHtml(c.name)}">
      <div class="tagmgr-click-area" data-collmgr-view="${escapeHtml(c.id)}" title="Open &quot;${escapeHtml(c.name)}&quot;">
        <div class="tagmgr-name">${icon} ${escapeHtml(c.name)}</div>
        <div class="tagmgr-count">${collectionMembers(c).length} read${collectionMembers(c).length === 1 ? '' : 's'}</div>
      </div>
      <div class="tagmgr-actions">
        ${systemDef(c.id)
          ? `<span style="color:var(--text-dim);font-size:11px;">Built-in</span>`
          : `
          <button class="icon-btn-inline" data-collmgr-move="${escapeHtml(c.id)}:-1" title="Move up" ${idx <= 0 ? 'disabled' : ''}>▲</button>
          <button class="icon-btn-inline" data-collmgr-move="${escapeHtml(c.id)}:1" title="Move down" ${idx === -1 || idx === all.length - 1 ? 'disabled' : ''}>▼</button>
          <button class="toggle-switch ${!c.hidden ? 'on' : ''}" data-collmgr-hide="${escapeHtml(c.id)}" title="${c.hidden ? 'Show in filters again' : 'Hide from filters (keeps the data)'}" role="switch" aria-checked="${!c.hidden}"><span class="toggle-knob"></span></button>
          <button class="icon-btn-inline" data-collmgr-merge="${escapeHtml(c.id)}" title="Merge into another ${label.toLowerCase()}">🔀</button>
          <button class="icon-btn-inline" data-collmgr-rename="${escapeHtml(c.id)}" title="Rename">✏️</button>
          <button class="icon-btn-inline" data-collmgr-delete="${escapeHtml(c.id)}" title="Delete">🗑️</button>`}
      </div>
    </div>`;
  };
  const rows = names.map(rowHtml).join('');

  const tabsHtml = `
    <div class="tagmgr-tabs">
      <button class="tagmgr-tab ${TAG_MGR_TAB === 'active' ? 'active' : ''}" data-tagmgr-tab="active">Active (${activeList.length})</button>
      <button class="tagmgr-tab ${TAG_MGR_TAB === 'hidden' ? 'active' : ''}" data-tagmgr-tab="hidden">Hidden (${hiddenList.length})</button>
    </div>`;

  return `
    <div class="app-header">
      <div class="brand-row"><h1>${icon} Manage ${labelPlural}</h1></div>
      <div class="search-bar"><span>🔍</span><input type="search" id="tagmgr-search" placeholder="Filter ${labelPlural.toLowerCase()}..." value="${escapeHtml(TAG_MGR_SEARCH_PENDING)}"></div>
    </div>
    <main>
      <div style="color:var(--text-dim);font-size:12px;margin-bottom:10px;">
        ${all.length} ${labelPlural.toLowerCase()} across ${ALL_ENTRIES.length} entries. Tap one to open it. Deleting removes it everywhere (can't be undone); hiding just keeps it out of the homepage and the add-picker.
      </div>
      ${tagsKindSwitchHtml()}
      ${tabsHtml}
      <div id="tagmgr-list">${rows || `<div class="empty-state">${TAG_MGR_TAB === 'hidden' ? `No hidden ${labelPlural.toLowerCase()}.` : `No ${labelPlural.toLowerCase()} yet.`}</div>`}</div>
      <div style="margin-top:14px;"><button class="ref-btn" data-collmgr-create="${kind}">+ New ${label}</button></div>
    </main>
    ${renderBottomNav('tags')}
  `;
}

function renderTagManager() {
  if (TAG_MGR_KIND !== 'tags') return renderCollectionManager(TAG_MGR_KIND);
  const counts = allTagCounts();
  const allNames = Object.keys(counts).sort((a, b) => a.localeCompare(b));
  const activeNames = allNames.filter((t) => !isHiddenTag(t));
  const hiddenActiveNames = allNames.filter((t) => USER_HIDDEN_TAG_KEYS.has(normalizeTagKey(t)) && !DELETED_TAG_KEYS.has(normalizeTagKey(t)));
  // Sort dropdown -- allNames/activeNames/hiddenActiveNames above stay
  // alphabetical (that's the 'alpha' order already), this just reorders a
  // copy for 'count' or 'recent' before it's what actually gets rendered.
  const applyTagSort = (arr) => {
    if (TAG_MGR_SORT === 'count') return [...arr].sort((a, b) => (counts[b] - counts[a]) || a.localeCompare(b));
    if (TAG_MGR_SORT === 'recent') {
      const latest = tagLatestAddedMap();
      return [...arr].sort((a, b) => String(latest[b] || '').localeCompare(String(latest[a] || '')) || a.localeCompare(b));
    }
    return arr;
  };
  const names = applyTagSort(TAG_MGR_TAB === 'hidden' ? hiddenActiveNames : activeNames);

  // #454: hide-suggestions removed entirely per her aesthetic-overhaul
  // instructions -- only merge/near-duplicate suggestions (e.g. cat/cats)
  // remain. The separate toggle-switch collapse button is gone too; this
  // panel now collapses the same way as every other container, by clicking
  // its own header (the generic [data-collapsible] panel-title-row handler
  // in attachRootHandlers already covers any panel with that markup).
  const mergeSuggestions = TAG_MGR_TAB === 'active' ? tagMergeSuggestions(activeNames, counts) : [];
  const suggestionCount = mergeSuggestions.length;
  // #475: her catch -- this used to hard-cap at 6 inside tagMergeSuggestions
  // itself, silently hiding the rest. Show 6 up front, with a toggle to see
  // every detected pair when there are more than that.
  const SUGGESTIONS_SHOWN_CAP = 6;
  const visibleSuggestions = TAG_MGR_SUGGESTIONS_EXPANDED ? mergeSuggestions : mergeSuggestions.slice(0, SUGGESTIONS_SHOWN_CAP);
  const suggestionsHtml = suggestionCount ? `
    <div class="panel" style="border-color:var(--teal);">
      <div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;">
        <div class="panel-title" style="margin:0;">💡 Suggestions (${suggestionCount})</div>
      </div>
        ${visibleSuggestions.map((s) => `
          <div class="tag-suggestion-row">
            <div>Merge <strong>${escapeHtml(s.tagB)}</strong> into <strong>${escapeHtml(s.tagA)}</strong>?</div>
            <div class="tag-suggestion-actions">
              <button class="ref-btn" data-suggest-merge-a="${escapeHtml(s.tagA)}" data-suggest-merge-b="${escapeHtml(s.tagB)}" data-suggest-sig="${escapeHtml(s.sig)}">Merge</button>
              <button class="btn-ghost" data-suggest-dismiss="${escapeHtml(s.sig)}">Not now</button>
            </div>
          </div>`).join('')}
        ${suggestionCount > SUGGESTIONS_SHOWN_CAP ? `
        <div style="text-align:center;margin-top:6px;">
          <button class="btn-ghost" data-suggest-toggle-expand="1">${TAG_MGR_SUGGESTIONS_EXPANDED ? 'Show fewer' : `Show all ${suggestionCount}`}</button>
        </div>` : ''}
    </div>` : '';

  // #477: her follow-up -- replaces the original #475 typed single-tag
  // lookup entirely. A plain button that scans every active tag for
  // possible duplicates on demand, same pair-finding logic as the automatic
  // "💡 Suggestions" panel above but ignoring IGNORED_TAG_SUGGESTIONS, so it
  // shows literally everything it can find, dismissed-before pairs
  // included. TAG_MGR_DUPSCAN_RESULTS stays null (box not shown yet) until
  // she clicks the button; only offered on the Active tab, same scope as
  // Suggestions.
  const dupscanHtml = TAG_MGR_TAB === 'active' ? `
    <div class="panel">
      <div class="panel-title" style="margin:0 0 8px;">🔎 Check for Duplicate Tags</div>
      <div style="color:var(--text-dim);font-size:12px;margin-bottom:8px;">Scans every active tag for possible duplicates -- typos, plural forms, reordered words -- including any you've dismissed from Suggestions above before.</div>
      <button class="ref-btn" data-dupscan-run="1">🔍 Scan Active Tags for Duplicates</button>
      ${TAG_MGR_DUPSCAN_RESULTS ? (TAG_MGR_DUPSCAN_RESULTS.length ? `
      <div style="margin-top:10px;">
        ${TAG_MGR_DUPSCAN_RESULTS.map((s) => `
          <div class="tag-suggestion-row">
            <div>Merge <strong>${escapeHtml(s.tagB)}</strong> into <strong>${escapeHtml(s.tagA)}</strong>?</div>
            <div class="tag-suggestion-actions">
              <button class="ref-btn" data-dupscan-merge-a="${escapeHtml(s.tagA)}" data-dupscan-merge-b="${escapeHtml(s.tagB)}">Merge</button>
            </div>
          </div>`).join('')}
      </div>` : `<div style="color:var(--text-dim);font-size:12px;margin-top:10px;">No possible duplicates found in your active tags.</div>`) : ''}
    </div>` : '';

  const rows = TAG_MGR_TAB === 'active'
    ? names.map((t) => `
        <div class="tagmgr-row" data-tag-name="${escapeHtml(t)}">
          <div class="tagmgr-click-area" data-tagmgr-view="${escapeHtml(t)}" title="View entries tagged &quot;${escapeHtml(t)}&quot;">
            <div class="tagmgr-name">${escapeHtml(capTag(t))}${tagMgrSectionSuffix(t)}</div>
            <div class="tagmgr-count">${counts[t]} entr${counts[t] === 1 ? 'y' : 'ies'}</div>
          </div>
          <div class="tagmgr-actions">
            <button class="toggle-switch on" data-tagmgr-hide="${escapeHtml(t)}" title="Hide from filters (keeps the data)" role="switch" aria-checked="true"><span class="toggle-knob"></span></button>
            <button class="icon-btn-inline" data-tagmgr-merge="${escapeHtml(t)}" title="Merge into another tag">🔀</button>
            <button class="icon-btn-inline" data-tagmgr-rename="${escapeHtml(t)}" title="Rename this tag everywhere">✏️</button>
            <button class="icon-btn-inline" data-tagmgr-delete="${escapeHtml(t)}" title="Delete this tag everywhere">🗑️</button>
          </div>
        </div>`).join('')
    : names.map((t) => `
        <div class="tagmgr-row" data-tag-name="${escapeHtml(t)}">
          <div class="tagmgr-click-area" data-tagmgr-view="${escapeHtml(t)}" title="View entries tagged &quot;${escapeHtml(t)}&quot;">
            <div class="tagmgr-name">${escapeHtml(t)}${tagMgrSectionSuffix(t)}</div>
            <div class="tagmgr-count">${counts[t]} entr${counts[t] === 1 ? 'y' : 'ies'}</div>
          </div>
          <div class="tagmgr-actions">
            <button class="toggle-switch" data-tagmgr-hide="${escapeHtml(t)}" title="Show in filters again" role="switch" aria-checked="false"><span class="toggle-knob"></span></button>
          </div>
        </div>`).join('');

  const deletedRows = TAG_MGR_TAB === 'hidden' && DELETED_TAG_KEYS.size ? `
    <div class="panel-title" style="margin:16px 0 8px;">Permanently deleted</div>
    <div style="color:var(--text-dim);font-size:12px;margin-bottom:8px;">These had their data removed from every entry — restoring just allows the name to be used again; old entries won't get it back.</div>
    ${Array.from(DELETED_TAG_KEYS).sort().map((key) => `
      <div class="tagmgr-row">
        <div class="tagmgr-name" style="flex:1;">${escapeHtml(key)}</div>
        <button class="ref-btn" data-restore-tag="${escapeHtml(key)}">Allow again</button>
      </div>`).join('')}
  ` : '';

  const tabsHtml = `
    <div class="tagmgr-tabs">
      <button class="tagmgr-tab ${TAG_MGR_TAB === 'active' ? 'active' : ''}" data-tagmgr-tab="active">Active (${activeNames.length})</button>
      <button class="tagmgr-tab ${TAG_MGR_TAB === 'hidden' ? 'active' : ''}" data-tagmgr-tab="hidden">Hidden (${hiddenActiveNames.length + DELETED_TAG_KEYS.size})</button>
      ${tagSortSelectHtml()}
    </div>`;

  return `
    <div class="app-header">
      <div class="brand-row"><h1>🏷️ Manage Tags</h1></div>
      <div class="search-bar"><span>🔍</span><input type="search" id="tagmgr-search" placeholder="Filter tags..." value="${escapeHtml(TAG_MGR_SEARCH_PENDING)}"></div>
    </div>
    <main>
      
      <div style="color:var(--text-dim);font-size:12px;margin-bottom:10px;">
        ${allNames.length} unique tag${allNames.length === 1 ? '' : 's'} across ${ALL_ENTRIES.length} entries. Tap a tag to see its entries. Renaming applies everywhere the tag is used — rename to an existing tag name to merge two tags together. Deleting removes it from every entry (can't be undone); hiding just keeps it out of filters.
      </div>
      ${tagsKindSwitchHtml()}
      ${suggestionsHtml}
      ${dupscanHtml}
      ${tabsHtml}
      ${TAG_MGR_TAB === 'manage' ? renderTagManageBuckets() : `
      <div id="tagmgr-list">${rows || `<div class="empty-state">${TAG_MGR_TAB === 'hidden' ? 'No hidden tags.' : 'No tags yet.'}</div>`}</div>
      ${deletedRows}`}
    </main>
    ${renderBottomNav('tags')}
  `;
}

function renderTagEntries() {
  const t = TAG_ENTRIES_FILTER;
  const entries = t ? ALL_ENTRIES.filter((e) => (e.tags || []).concat(e.customTags || []).includes(t)) : [];
  const body = entries.length
    ? `<div class="cover-grid">${entries.map((e) => renderCoverCard(e)).join('')}</div>`
    : `<div class="empty-state">No entries have this tag.</div>`;
  return `
    <div class="app-header">
      <div class="brand-row">
        
        <h1>🏷️ ${escapeHtml(t || '')}</h1>
      </div>
      <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} tagged "${escapeHtml(t || '')}"</div>
    </div>
    <main>${body}</main>
    ${renderBottomNav('tags')}
  `;
}

/* ---------------------------------------------------------------------- */
/* MATCH OWNED TITLES FROM A LIST (e.g. folder/file names off a hard      */
/* drive) — paste raw names, get them fuzzy-matched to journal entries,   */
/* and confidently-matched ones auto-tagged. Reusable any time the drive  */
/* gets new downloads.                                                    */
/* ---------------------------------------------------------------------- */

let HD_MATCH_STATE = { raw: '', tagName: 'On HD', results: null };

// Strips the noise that owned-file/folder names tend to carry (uploader
// credits, WIP/status flags, chapter/volume numbers, parentheticals) down
// to (hopefully) just the title, so it can be compared against a journal
// entry's title/alt title.
function cleanCandidateTitle(raw) {
  let s = String(raw || '');
  s = s.replace(/\.(pdf|zip|cbz|cbr|epub|jpg|png)$/i, '');
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/\s+by\s+.+$/i, '');
  const noiseRe = /\s*[-–—:]?\s*(w\.?i\.?p\.?|uncensored|complete(d)?|incomplete|discontinued|ongoing|not in eng|idk|ch\.?\s*\d+(\.\d+)?|chapter\s*\d+(\.\d+)?|vol\.?\s*\d+|s\d+|season\s*\d+|dj|\d{4})\s*$/i;
  let prev;
  do { prev = s; s = s.replace(noiseRe, ''); } while (s !== prev && s.trim());
  s = s.replace(/^[\s\-–—:.,]+|[\s\-–—:.,]+$/g, '');
  return s.trim();
}

// Some names bundle several alt names together ("Title A : Title B : 제목").
// Try each chunk as its own candidate.
function splitAltSegments(s) {
  return String(s || '').split(/\s*[:|/]\s*/).map((x) => x.trim()).filter(Boolean);
}

function entryImageUrls(e) {
  return [...(e.screencaps || []), e.semi && e.semi.photo, e.uke && e.uke.photo].filter(Boolean);
}

// #486: her request -- while reviewing Possible Duplicates (Images/Reactions/
// H), note underneath each image whether it's still attached to a read item
// (its current screencap, or a semi/uke photo -- same "attached" criterion
// entryImageUrls()/allAppImages() already use for the Images tab's own
// Attached/Unattached split), so she can tell at a glance which copy, if
// either, is safe to delete without orphaning a read's photo.
// The Images tab's own duplicate groups already carry this (allAppImages()
// computes attachedEntries per image via its own entriesByImageUrl index --
// see its comment on why that's built once rather than re-scanned per
// image), so `attachedNoteHtml` below is all that's needed there. Reactions/H
// duplicate scanners work off reactionsPoolItems()/H's own pool instead,
// which don't carry that field, so they build this same kind of index fresh
// once per render (entryImageAttachmentIndex()) rather than re-scanning
// ALL_ENTRIES per image -- same O(entries + images) shape, just exposed
// standalone instead of folded into allAppImages()'s own pass.
function entryImageAttachmentIndex() {
  const map = new Map();
  ALL_ENTRIES.forEach((e) => {
    new Set(entryImageUrls(e)).forEach((url) => {
      let list = map.get(url);
      if (!list) { list = []; map.set(url, list); }
      list.push({ id: e.id, title: e.title });
    });
  });
  return map;
}
function attachedNoteHtml(attachedEntries) {
  if (!attachedEntries || !attachedEntries.length) return '';
  return `<div class="dup-attached-note">📎 Attached to: ${attachedEntries.map((a) => escapeHtml(a.title)).join(', ')}</div>`;
}

// Images gallery = the individual-reads images container: pictures that live
// on a journal entry (screencaps, semi/uke photos, always attached to a
// read) PLUS anything uploaded directly through the Images tab's own upload
// button (tagged source: 'images' by addReactionFiles — see below). Here,
// "Unattached" means "no individual read item attached to it".
// The standalone Reactions library (bottom-nav "Reactions") is a separate
// collection, organized by mood tag instead of by read — its uploads are
// tagged source: 'reactions' and deliberately excluded from this
// aggregation, so a picture saved as a mood reaction doesn't also clutter
// the Images gallery. There, "attached"/"unattached" instead means whether
// it's been sorted into a mood group yet (see renderMemeLibrary /
// renderHLibrary) — a different axis entirely from entry-attachment.
function allAppImages() {
  const map = new Map();
  // Images this device knows exist (has a Drive id for) but hasn't
  // downloaded a local copy of yet — see hydrateMissingEntryImages(). These
  // used to be invisible to this whole aggregation (only images with a
  // dataUrl already present got counted), which is why a device that hadn't
  // opened every single entry showed a much lower "Images" count than one
  // that had — the images weren't missing, they just hadn't been fetched to
  // THIS device yet. Counting them as pending placeholders makes the count
  // accurate immediately, and they fill in with the real picture as
  // hydration catches up.
  const pending = [];
  // #421: reverse index (image dataUrl -> entries that carry it), built
  // once in the same pass over ALL_ENTRIES below instead of the old
  // `ALL_ENTRIES.filter((e) => entryImageUrls(e).includes(img.dataUrl))`
  // that ran once PER IMAGE further down -- with ~3,600+ entries and
  // hundreds-to-thousands of images, that was an O(images × entries) scan
  // re-run from scratch on every single render (any click in the Images
  // tab re-renders it), which is what made opening or filtering Images take
  // several seconds. This index turns it into one O(entries + images) pass.
  const entriesByImageUrl = new Map();
  ALL_ENTRIES.forEach((e) => {
    if (e.semi && e.semi.photo) {
      const rec = map.get(e.semi.photo) || { dataUrl: e.semi.photo, reactionId: null, createdAt: e.updatedAt || e.createdAt, kinds: new Set() };
      rec.kinds.add('semi'); map.set(e.semi.photo, rec);
    } else if (e.semi && e.semi.photoDriveId) {
      pending.push({ pending: true, entryId: e.id, entryTitle: e.title, kinds: ['semi'], createdAt: e.updatedAt || e.createdAt });
    }
    if (e.uke && e.uke.photo) {
      const rec = map.get(e.uke.photo) || { dataUrl: e.uke.photo, reactionId: null, createdAt: e.updatedAt || e.createdAt, kinds: new Set() };
      rec.kinds.add('uke'); map.set(e.uke.photo, rec);
    } else if (e.uke && e.uke.photoDriveId) {
      pending.push({ pending: true, entryId: e.id, entryTitle: e.title, kinds: ['uke'], createdAt: e.updatedAt || e.createdAt });
    }
    // Semi/Uke-only should keep showing every photo ever uploaded to that
    // box, not just the current one — a replaced photo moves into this
    // entry's own Images container (screencaps, see applyCharPhotoFile) but
    // stays tagged 'semi'/'uke' here via photoHistory so it still counts
    // under those filters instead of quietly becoming a plain screencap.
    (e.semi && e.semi.photoHistory || []).forEach((src) => {
      const rec = map.get(src) || { dataUrl: src, reactionId: null, createdAt: e.updatedAt || e.createdAt, kinds: new Set() };
      rec.kinds.add('semi'); map.set(src, rec);
    });
    (e.uke && e.uke.photoHistory || []).forEach((src) => {
      const rec = map.get(src) || { dataUrl: src, reactionId: null, createdAt: e.updatedAt || e.createdAt, kinds: new Set() };
      rec.kinds.add('uke'); map.set(src, rec);
    });
    (e.screencaps || []).forEach((src) => {
      const rec = map.get(src) || { dataUrl: src, reactionId: null, createdAt: e.updatedAt || e.createdAt, kinds: new Set() };
      rec.kinds.add('screencap'); map.set(src, rec);
    });
    const missingScreencaps = (e.screencapDriveIds || []).length - (e.screencaps || []).length;
    for (let i = 0; i < missingScreencaps; i++) {
      pending.push({ pending: true, entryId: e.id, entryTitle: e.title, kinds: ['screencap'], createdAt: e.updatedAt || e.createdAt });
    }
    // Index every image URL this entry carries (screencaps + semi/uke
    // photos — the exact set entryImageUrls() computes) against this one
    // entry, once, instead of recomputing entryImageUrls() for all 3,600+
    // entries per image below. De-duped per entry first -- a handful of
    // entries have the same photo appear twice in their own list (e.g. a
    // semi/uke photo that's also still sitting in screencaps), and the old
    // `.filter(...).includes(...)` only ever counted an entry once per
    // image no matter how many times it showed up internally; indexing the
    // raw (non-deduped) list would double that entry into attachedEntries.
    new Set(entryImageUrls(e)).forEach((url) => {
      let list = entriesByImageUrl.get(url);
      if (!list) { list = []; entriesByImageUrl.set(url, list); }
      list.push(e);
    });
  });
  const hydrated = Array.from(map.values())
    // Images pulled into the H tab (see H_IMAGE_KEYS / pullImageIntoH) stay
    // attached to whatever entry they came from, but stop showing up here —
    // "without them floating around the rest of the yaoi journal", per her
    // spec for the H section.
    .filter((img) => !H_IMAGE_KEYS.has(imageKey(img.dataUrl)))
    .map((img) => ({
      ...img,
      dataUrl: img.dataUrl,
      pending: false,
      kinds: Array.from(img.kinds),
      attachedEntries: entriesByImageUrl.get(img.dataUrl) || [],
    }));
  // Standalone reactions that were uploaded straight into the Images tab (via
  // #reaction-upload-input -> addReactionFiles()) never touch any entry, so
  // they'd never show up in the `map` built above — that's what made direct
  // uploads to Images invisible (no count bump, nothing in "Unattached").
  // Fold in any ALL_REACTIONS record whose dataUrl isn't already accounted
  // for by an entry, skipping anything already pulled into H — but ONLY ones
  // explicitly sourced from the Images tab itself (source: 'images'). This
  // used to also let legacy (source == null, predates the split) records
  // through, on the theory that most historical content predates the split
  // so hiding it from neither gallery was safest — but in practice nearly
  // all 250+ legacy records already live in the Reactions pool (see
  // reactionsPoolItems()), so that let almost the entire Reactions library
  // leak into Images' "Unattached" bucket too. Per her direct correction,
  // the relationship is one-directional: a pure Reactions-side item (which
  // legacy records are, since that's where they already show) should only
  // ever show in Reactions, never in Images, unless it was actually uploaded
  // through the Images tab (source: 'images') or is genuinely attached to an
  // entry (covered separately by `hydrated` above, independent of source).
  const standaloneReactions = ALL_REACTIONS
    .filter((r) => r.dataUrl && !map.has(r.dataUrl) && !H_IMAGE_KEYS.has(imageKey(r.dataUrl)))
    .map((r) => ({
      dataUrl: r.dataUrl,
      reactionId: r.id,
      createdAt: r.createdAt,
      pending: false,
      kinds: [],
      attachedEntries: entriesByImageUrl.get(r.dataUrl) || [],
    }));
  const pendingItems = pending.map((p) => ({
    ...p,
    dataUrl: null,
    reactionId: null,
    attachedEntries: [{ id: p.entryId, title: p.entryTitle }],
  }));
  return [...hydrated, ...standaloneReactions, ...pendingItems]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

// Deletes a single image wherever it lives in the app — used by the Possible
// Duplicates X button, which needs to remove "this specific copy" regardless
// of whether it's a standalone reaction, a semi/uke photo, or a screencap
// (possibly on more than one entry at once, if the same file was uploaded
// twice). Reaction-backed images should go through deleteReaction directly;
// this covers the rest.
async function deleteImageFromGalleryEverywhere(img) {
  if (img.reactionId) {
    await deleteReaction(img.reactionId);
    return;
  }
  const dataUrl = img.dataUrl;
  if (!dataUrl) return;
  for (const e of ALL_ENTRIES.slice()) {
    let changed = false;
    if (e.semi && e.semi.photo === dataUrl) {
      if (e.semi.photoDriveId) deleteFromDrive(e.semi.photoDriveId);
      e.semi.photo = null; e.semi.photoDriveId = null;
      changed = true;
    }
    if (e.uke && e.uke.photo === dataUrl) {
      if (e.uke.photoDriveId) deleteFromDrive(e.uke.photoDriveId);
      e.uke.photo = null; e.uke.photoDriveId = null;
      changed = true;
    }
    if ((e.screencaps || []).includes(dataUrl)) {
      const idx = e.screencaps.indexOf(dataUrl);
      e.screencaps.splice(idx, 1);
      if (e.screencapDriveIds && e.screencapDriveIds[idx]) {
        deleteFromDrive(e.screencapDriveIds[idx]);
        e.screencapDriveIds.splice(idx, 1);
      }
      changed = true;
    }
    if (changed) await saveEntry(e);
  }
}

/* ---------------------------------------------------------------------- */
/* Image groupings + per-image tags — same idea as Reactions' custom moods */
/* (create a group, filter by it), but for the Images tab. Images here     */
/* are derived from entries rather than being their own persisted record, */
/* so tags are stored in a lookup map keyed by a fast (non-cryptographic)  */
/* hash of the data-URL rather than on the image "object" itself.         */
/* ---------------------------------------------------------------------- */

// Deliberately NOT a security/dedup hash (that's hashDataUrl, SHA-256, used
// for reaction duplicate detection) — this just needs to be fast enough to
// run on hundreds of images synchronously during a render, and stable for
// the same string. Sampling ~256 points instead of every character keeps it
// O(1)-ish regardless of how big a given data URL is.
function imageKey(dataUrl) {
  const s = String(dataUrl || '');
  const len = s.length;
  let h1 = 0, h2 = 0;
  const step = Math.max(1, Math.floor(len / 256));
  for (let i = 0; i < len; i += step) {
    const c = s.charCodeAt(i);
    h1 = (h1 * 31 + c) | 0;
    h2 = (h2 * 131 + c) | 0;
  }
  return len.toString(36) + '-' + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}
// Same Set object as CUSTOM_MOODS (see the comment on that declaration) —
// this is what actually makes the two galleries' groups shared rather than
// just coincidentally-named. Kept as its own variable since the rest of
// the Images tab code already refers to it by this name throughout.
let IMAGE_GROUPS = CUSTOM_MOODS;
let IMAGE_TAG_MAP = {}; // { [imageKey]: string[] group names }
// Per-KEY "last write wins" timestamps — NOT one whole-map timestamp. A
// single whole-map timestamp meant whichever device happened to save ANY
// tag change most recently would silently overwrite the OTHER device's
// unrelated edits to DIFFERENT images: tag image A on the phone, tag image
// B on desktop a few minutes later without waiting for a full sync, and
// desktop's push (newer overall timestamp) would replace the whole map —
// including phone's tag on A, which desktop's local copy never had.
// Tracking freshness per image key means two devices' concurrent edits to
// different images both survive; only an actual edit to the SAME key on
// two devices needs one to win, which per-key timestamps also handle.
let IMAGE_TAG_MAP_TS = {}; // { [imageKey]: ms epoch of last change to that key }
function persistImageGroups() {
  idbPut(STORE_META, { key: 'imageGroups', value: Array.from(IMAGE_GROUPS) });
  pushMetaField('imageGroups', Array.from(IMAGE_GROUPS));
}
function persistImageTagMap(touchedKeys) {
  const now = Date.now();
  // Defensive fallback for any call site that forgets to pass which keys
  // changed: treat every current key as freshly touched rather than
  // silently leaving its timestamp stale (stale timestamps are what let
  // another device's older data win and overwrite real edits).
  const keys = touchedKeys ? (Array.isArray(touchedKeys) ? touchedKeys : [touchedKeys]) : Object.keys(IMAGE_TAG_MAP);
  keys.forEach((k) => { IMAGE_TAG_MAP_TS[k] = now; });
  idbPut(STORE_META, { key: 'imageTagMap', value: IMAGE_TAG_MAP });
  idbPut(STORE_META, { key: 'imageTagMapTs', value: IMAGE_TAG_MAP_TS });
  pushMetaFields({ imageTagMap: IMAGE_TAG_MAP, imageTagMapTs: IMAGE_TAG_MAP_TS });
}
// Shared by both galleries' add/rename/delete group functions below —
// persists under both legacy meta keys (a device that's only ever synced
// one of the two fields still ends up with the full merged list) and
// cleans up the group name everywhere it might be tagged: per-image
// (IMAGE_TAG_MAP) and per-reaction (moodTags), regardless of which
// gallery the rename/delete was triggered from.
function persistSharedGroups() {
  persistImageGroups();
  persistCustomMoods();
}
function renameSharedGroupEverywhere(oldKey, finalKey) {
  const touched = [];
  Object.keys(IMAGE_TAG_MAP).forEach((k) => {
    if (IMAGE_TAG_MAP[k].includes(oldKey)) {
      const tags = new Set(IMAGE_TAG_MAP[k].filter((t) => t !== oldKey));
      tags.add(finalKey);
      IMAGE_TAG_MAP[k] = Array.from(tags);
      touched.push(k);
    }
  });
  if (touched.length) persistImageTagMap(touched);
  ALL_REACTIONS.forEach((r) => {
    if ((r.moodTags || []).includes(oldKey)) {
      const tags = new Set(r.moodTags.filter((t) => t !== oldKey));
      tags.add(finalKey);
      r.moodTags = Array.from(tags);
      saveReaction(r);
    }
  });
}
function deleteSharedGroupEverywhere(key) {
  const touched = [];
  Object.keys(IMAGE_TAG_MAP).forEach((k) => {
    if (IMAGE_TAG_MAP[k].includes(key)) { IMAGE_TAG_MAP[k] = IMAGE_TAG_MAP[k].filter((t) => t !== key); touched.push(k); }
  });
  if (touched.length) persistImageTagMap(touched);
  ALL_REACTIONS.forEach((r) => {
    if ((r.moodTags || []).includes(key)) {
      r.moodTags = r.moodTags.filter((t) => t !== key);
      saveReaction(r);
    }
  });
}
// Shared helpers for the hide/delete lifecycle above — used by both
// galleries since it's all backed by the one shared group Set.
function isHiddenGroup(name) {
  return HIDDEN_GROUP_KEYS.has(name) || DELETED_GROUP_KEYS.has(name);
}
async function setGroupSoftHidden(name, hidden) {
  if (hidden) HIDDEN_GROUP_KEYS.add(name); else HIDDEN_GROUP_KEYS.delete(name);
  const arr = Array.from(HIDDEN_GROUP_KEYS);
  await idbPut(STORE_META, { key: 'hiddenGroupKeys', value: arr });
  pushMetaField('hiddenGroupKeys', arr);
}
async function recordDeletedGroup(name) {
  DELETED_GROUP_KEYS.add(name);
  const arr = Array.from(DELETED_GROUP_KEYS);
  await idbPut(STORE_META, { key: 'deletedGroupKeys', value: arr });
  pushMetaField('deletedGroupKeys', arr);
}
async function restoreDeletedGroup(name) {
  DELETED_GROUP_KEYS.delete(name);
  const arr = Array.from(DELETED_GROUP_KEYS);
  await idbPut(STORE_META, { key: 'deletedGroupKeys', value: arr });
  pushMetaField('deletedGroupKeys', arr);
}
// How many distinct images/reactions currently carry this group — counted
// by imageKey so the same picture attached in both places only counts once.
function groupUsageCount(key) {
  const urls = new Set();
  Object.keys(IMAGE_TAG_MAP).forEach((imgKey) => { if ((IMAGE_TAG_MAP[imgKey] || []).includes(key)) urls.add(imgKey); });
  ALL_REACTIONS.forEach((r) => { if ((r.moodTags || []).includes(key)) urls.add(imageKey(r.dataUrl)); });
  return urls.size;
}
// Chip rows (filter bars, tag-toggle lists) only ever show non-hidden
// groups — same rule Tag Manager already applies to hidden tags.
function visibleGroupList() {
  return Array.from(IMAGE_GROUPS).filter((k) => !isHiddenGroup(k)).sort((a, b) => moodSortKey(a).localeCompare(moodSortKey(b)));
}
// Group/mood names match ignoring capitalization, spaces and emoji, so
// "🍆Dick", "Dick" and "dick" are all the same group.
function groupNameKey(s) {
  const raw = String(s || '');
  const k = raw.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
  return k || raw.toLowerCase();
}
function addImageGroup(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;
  const deleted = Array.from(DELETED_GROUP_KEYS).find((k) => k.toLowerCase() === name.toLowerCase());
  if (deleted) { showToast(`"${deleted}" was deleted — restore it from Manage > Hidden first`); return null; }
  const existing = Array.from(IMAGE_GROUPS).find((k) => groupNameKey(k) === groupNameKey(name));
  const key = existing || name;
  if (!existing) { IMAGE_GROUPS.add(key); persistSharedGroups(); }
  return key;
}
function renameImageGroup(oldKey, rawNewName) {
  const newName = String(rawNewName || '').trim();
  if (!newName || newName === oldKey) return;
  IMAGE_GROUPS.delete(oldKey);
  const mergedInto = Array.from(IMAGE_GROUPS).find((k) => groupNameKey(k) === groupNameKey(newName));
  const finalKey = mergedInto || newName;
  if (!mergedInto) IMAGE_GROUPS.add(finalKey);
  persistSharedGroups();
  renameSharedGroupEverywhere(oldKey, finalKey);
  if (IMAGE_GROUP_FILTER === oldKey) IMAGE_GROUP_FILTER = finalKey;
  if (MEME_STATE.moodFilter === oldKey) MEME_STATE.moodFilter = finalKey;
}
function deleteImageGroup(key) {
  IMAGE_GROUPS.delete(key);
  persistSharedGroups();
  deleteSharedGroupEverywhere(key);
  recordDeletedGroup(key);
  if (IMAGE_GROUP_FILTER === key) IMAGE_GROUP_FILTER = null;
  if (MEME_STATE.moodFilter === key) MEME_STATE.moodFilter = null;
}
// Building this once per render and reusing it is the whole fix for #391
// (Images/Reactions feeling slower as the library grows): getImageTags()
// used to re-scan the ENTIRE ALL_REACTIONS array (a strict === compare of
// full base64 data URLs) for every single image, and it's called several
// times per image per render (the untagged-first sort comparator alone
// calls it via isImageUntagged() on both sides of every comparison, then
// again for the untagged count, then again for the Untagged-only filter).
// For a pool of 1000+ images against a similarly sized reactions library,
// that's several full O(n*m) passes on every render. Indexing reactions by
// dataUrl once turns each of those into an O(1) lookup instead.
function buildReactionTagIndex() {
  const index = new Map();
  ALL_REACTIONS.forEach((r) => {
    if (!r.dataUrl || !r.moodTags || !r.moodTags.length) return;
    const existing = index.get(r.dataUrl);
    if (existing) { r.moodTags.forEach((t) => existing.push(t)); }
    else index.set(r.dataUrl, r.moodTags.slice());
  });
  return index;
}
function getImageTags(dataUrl, reactionTagIndex) {
  const own = IMAGE_TAG_MAP[imageKey(dataUrl)] || [];
  // An image that's ALSO been pulled into the Reactions library and sorted
  // into a mood there stores that tag on the reaction record's moodTags,
  // not in IMAGE_TAG_MAP — a completely separate field. Now that the two
  // galleries' groups are merged, that should count as "tagged" here too
  // instead of still showing Untagged until it's tagged a second time from
  // the Images side specifically.
  const reactionTags = reactionTagIndex
    ? (reactionTagIndex.get(dataUrl) || [])
    : ALL_REACTIONS.filter((r) => r.dataUrl === dataUrl).flatMap((r) => r.moodTags || []);
  return reactionTags.length ? Array.from(new Set([...own, ...reactionTags])) : own;
}
// "Untagged" in the Images gallery means not sorted into ANY of: a mood
// group, Semi only, or Uke only — being a semi/uke photo already counts as
// "tagged" in her mental model, even before it's also given a mood group.
function isImageUntagged(img, reactionTagIndex) {
  const kinds = img.kinds || [];
  void kinds; // untagged = not in any mood group (Semi/Uke no longer exempt)
  return !getImageTags(img.dataUrl, reactionTagIndex).length;
}
function toggleImageTag(dataUrl, tag) {
  const key = imageKey(dataUrl);
  const own = new Set(IMAGE_TAG_MAP[key] || []);
  // Active state shown in the UI is own tags UNION the moodTags of any
  // Reactions record sharing this image. Toggling must act on that same union,
  // otherwise a mood that comes from the reaction record can never be removed
  // (the click just re-adds it to the image map).
  const reactionHas = (ALL_REACTIONS || []).filter((r) => r.dataUrl === dataUrl && (r.moodTags || []).includes(tag));
  const active = own.has(tag) || reactionHas.length > 0;
  if (active) {
    own.delete(tag);
    reactionHas.forEach((r) => { r.moodTags = r.moodTags.filter((t) => t !== tag); saveReaction(r); });
  } else {
    own.add(tag);
  }
  IMAGE_TAG_MAP[key] = Array.from(own);
  persistImageTagMap(key);
}
// Shared manage-groups modal — same row layout as Tag Manager (count,
// hide toggle, merge, rename, delete) since Images/Reactions now share one
// group list. Both galleries' "Manage" buttons open this; only the title
// text they pass in differs.
function renderSharedGroupManagerModal(title) {
  GROUP_MGR_MODAL_TITLE = title;
  const allNames = Array.from(IMAGE_GROUPS).sort((a, b) => a.localeCompare(b));
  const activeNames = allNames.filter((k) => !isHiddenGroup(k));
  const hiddenActiveNames = allNames.filter((k) => HIDDEN_GROUP_KEYS.has(k) && !DELETED_GROUP_KEYS.has(k));
  const names = GROUP_MGR_TAB === 'active' ? activeNames : hiddenActiveNames;
  const rows = GROUP_MGR_TAB === 'active'
    ? names.map((name) => `
        <div class="tagmgr-row">
          <div class="tagmgr-click-area" style="cursor:default;">
            <div class="tagmgr-name">${escapeHtml(name)}</div>
            <div class="tagmgr-count">${groupUsageCount(name)} item${groupUsageCount(name) === 1 ? '' : 's'}</div>
          </div>
          <div class="tagmgr-actions">
            <button class="toggle-switch on" data-groupmgr-hide="${escapeHtml(name)}" title="Hide from filters (keeps the data)" role="switch" aria-checked="true"><span class="toggle-knob"></span></button>
            <button class="icon-btn-inline" data-groupmgr-merge="${escapeHtml(name)}" title="Merge into another group">🔀</button>
            <button class="icon-btn-inline" data-groupmgr-rename="${escapeHtml(name)}" title="Rename this group everywhere">✏️</button>
            <button class="icon-btn-inline" data-groupmgr-delete="${escapeHtml(name)}" title="Delete this group everywhere">🗑️</button>
          </div>
        </div>`).join('')
    : names.map((name) => `
        <div class="tagmgr-row">
          <div class="tagmgr-click-area" style="cursor:default;">
            <div class="tagmgr-name">${escapeHtml(name)}</div>
            <div class="tagmgr-count">${groupUsageCount(name)} item${groupUsageCount(name) === 1 ? '' : 's'}</div>
          </div>
          <div class="tagmgr-actions">
            <button class="toggle-switch" data-groupmgr-hide="${escapeHtml(name)}" title="Show in filters again" role="switch" aria-checked="false"><span class="toggle-knob"></span></button>
          </div>
        </div>`).join('');
  const deletedRows = GROUP_MGR_TAB === 'hidden' && DELETED_GROUP_KEYS.size ? `
    <div class="panel-title" style="margin:16px 0 8px;">Permanently deleted</div>
    <div style="color:var(--text-dim);font-size:12px;margin-bottom:8px;">These had their tag removed from every image/reaction — restoring just allows the name to be used again; old items won't get it back.</div>
    ${Array.from(DELETED_GROUP_KEYS).sort().map((key) => `
      <div class="tagmgr-row">
        <div class="tagmgr-name" style="flex:1;">${escapeHtml(key)}</div>
        <button class="ref-btn" data-restore-group="${escapeHtml(key)}">Allow again</button>
      </div>`).join('')}
  ` : '';
  const tabsHtml = `
    <div class="tagmgr-tabs" style="margin-bottom:8px;">
      <button class="tagmgr-tab ${GROUP_MGR_TAB === 'active' ? 'active' : ''}" data-groupmgr-tab="active">Active (${activeNames.length})</button>
      <button class="tagmgr-tab ${GROUP_MGR_TAB === 'hidden' ? 'active' : ''}" data-groupmgr-tab="hidden">Hidden (${hiddenActiveNames.length + DELETED_GROUP_KEYS.size})</button>
    </div>`;
  openModal(`
    <h3>${escapeHtml(title)}</h3>
    <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">Shared between Images and Reactions — a group made or renamed in either gallery shows up in both. Hiding keeps a group's tags intact but off the chip rows; deleting removes it everywhere.</div>
    ${tabsHtml}
    <div style="max-height:400px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
      ${rows || `<div class="empty-state">${GROUP_MGR_TAB === 'hidden' ? 'No hidden groups.' : 'No groups yet.'}</div>`}
    </div>
    ${deletedRows}
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Done</button></div>
  `);
}
function openManageImageGroupsModal() {
  renderSharedGroupManagerModal('Manage groups');
}

// Selecting several images at once, then attaching them all to one entry —
// previously the only way to attach an image to a read was one at a time
// from inside that entry's own page.
let IMAGE_SELECT_MODE = false;
let IMAGE_SELECTED = new Set();
// Range-select anchor: the dataUrl of the last image tapped INTO selection.
// Tapping a second, not-yet-selected image selects everything between the
// anchor and that tap (inclusive) in IMAGES_NAV_LIST order, instead of just
// that one image -- lets her select e.g. 40 untagged images in two taps
// instead of 40. Tapping an already-selected image just deselects that one
// image and doesn't touch the range anchor logic.
let IMAGE_SELECT_RANGE_ANCHOR = null;
// The exact dataUrl order the Attached/Unattached masonry grid was last
// rendered in — kept up to date every render so the individual item modal
// can offer prev/next arrows through the same set the user was actually
// browsing, without recomputing (and risking drifting from) the filter
// logic a second time. Stays empty while on the Duplicates tab, since
// stepping through a per-group comparison isn't the same kind of "browse".
let IMAGES_NAV_LIST = [];
// Same hide/show mechanic as the homepage's "Hide Filters" toggle (see
// FILTERS_COLLAPSED/.filters-collapsible) — the Semi/Uke + mood-group chip
// row can be tucked away on demand instead of always taking up header space.
// Session-only, like its homepage counterpart (resets on reload).
let IMAGES_FILTERS_COLLAPSED = false;
let IMAGE_KIND_FILTER = null; // null | 'semi' | 'uke'
// Manual Semi/Uke tags — she can flag ANY image in the Images gallery as
// "Semi only"/"Uke only" from its individual view, same chip-toggle
// mechanism as a mood group, on top of the automatic kind-based tagging
// (an image that's literally the entry's current/former semi or uke photo
// — see allAppImages()/photoHistory). Semi-only/Uke-only match either.
const SEMI_TAG = 'Semi';
const UKE_TAG = 'Uke';
let IMAGE_GROUP_FILTER = null;
// Groups/moods get the same hide + delete lifecycle Tag Manager already has
// for tags: a soft "hide from chip rows" toggle that keeps every image's/
// reaction's tag data intact, plus a full delete that strips the tag
// everywhere and blocks the name from being recreated (by hand or by a
// future import) until restored from the Hidden tab. Applies to the shared
// Images/Reactions group set; H keeps its own separate copies below since
// its groups were deliberately NOT merged into that shared set.
let HIDDEN_GROUP_KEYS = new Set();
let DELETED_GROUP_KEYS = new Set();
let GROUP_MGR_TAB = 'active'; // 'active' | 'hidden'
let GROUP_MGR_MODAL_TITLE = 'Manage groups';

function openAttachImagesToEntryModal(dataUrls) {
  // Defensive de-dupe by id — IndexedDB itself can't hold two records under
  // the same id (it's the store's keyPath), so this only ever matters if a
  // rare sync race briefly duplicates an id in the in-memory ALL_ENTRIES
  // array; harmless either way, and it's the cheapest way to guarantee this
  // list never shows the same read twice.
  const seen = new Set();
  const candidates = ALL_ENTRIES
    .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
    .sort((a, b) => a.title.localeCompare(b.title));
  // A manga/manhwa entry and its anime/TV adaptation can legitimately share
  // (near-)identical titles — this format emoji is the only thing telling
  // them apart at a glance in an alphabetical list, same icon scheme as the
  // Database duplicates review screen.
  const renderList = (list) => list.length
    ? list.slice(0, 40).map((c) => `<button class="ref-btn" style="width:100%;text-align:left;" data-attach-images-target="${c.id}">${isBookFormat(c) ? '📖' : '📺'} ${escapeHtml(c.title)}</button>`).join('')
    : '<div class="empty-state">No matches.</div>';
  openModal(`
    <h3>Attach ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to…</h3>
    <p style="font-size:12px;color:var(--text-dim);">Picked images are added to that read's screencaps.</p>
    <input type="text" id="attach-images-search" placeholder="Search titles..." style="width:100%;margin-bottom:10px;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--navy-2);color:var(--text);box-sizing:border-box;">
    <div id="attach-images-list" style="max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">${renderList(candidates)}</div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>
  `);
  const searchEl = document.getElementById('attach-images-search');
  const listEl = document.getElementById('attach-images-list');
  if (searchEl) {
    searchEl.oninput = () => {
      const q = searchEl.value.trim().toLowerCase();
      const filtered = q ? candidates.filter((c) => c.title.toLowerCase().includes(q)) : candidates;
      listEl.innerHTML = renderList(filtered);
      listEl.querySelectorAll('[data-attach-images-target]').forEach((el) => {
        el.onclick = () => attachImagesToEntry(dataUrls, el.getAttribute('data-attach-images-target'));
      });
    };
    searchEl.focus();
  }
  listEl.querySelectorAll('[data-attach-images-target]').forEach((el) => {
    el.onclick = () => attachImagesToEntry(dataUrls, el.getAttribute('data-attach-images-target'));
  });
}
async function attachImagesToEntry(dataUrls, entryId) {
  const e = getEntry(entryId);
  if (!e) return;
  e.screencaps = e.screencaps || [];
  let added = 0;
  dataUrls.forEach((src) => {
    if (!e.screencaps.includes(src)) { e.screencaps.push(src); added++; }
  });
  await saveEntry(e);
  closeModal();
  IMAGE_SELECT_MODE = false;
  IMAGE_SELECTED = new Set();
  IMAGE_SELECT_RANGE_ANCHOR = null;
  showToast(`Attached ${added} image${added === 1 ? '' : 's'} to "${e.title}"`);
  render();
}
// Bulk mood/group tagging for multi-selected Images-gallery items — before
// this, the only way to sort an image into a mood group was one at a time
// from its individual view, same gap the multi-select Attach/Reactions/H
// actions above already closed for those other actions. Adds the picked tag
// to every selected image (Semi only/Uke only reuse the same manual-tag
// mechanism as a mood group, so they're offered here too) — it always adds,
// never toggles off, since with several images selected at once some may
// already carry the tag and others not.
function tagImagesWithGroup(dataUrls, tag) {
  const touched = dataUrls.map((dataUrl) => {
    const key = imageKey(dataUrl);
    const tags = new Set(IMAGE_TAG_MAP[key] || []);
    tags.add(tag);
    IMAGE_TAG_MAP[key] = Array.from(tags);
    return key;
  });
  persistImageTagMap(touched);
}
function openTagSelectedImagesModal(dataUrls) {
  // Built-ins-plus-custom, same list Reactions uses — the 4 built-in moods
  // should be assignable from Images' bulk-tag modal too.
  const moodOptions = allMoodOptions();
  openModal(`
    <h3>Add ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to a mood…</h3>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
      ${[SEMI_TAG, UKE_TAG].map((name) => `<button class="mood-chip" data-tag-selected-images-with="${escapeHtml(name)}">${escapeHtml(name)} only</button>`).join('')}
      ${moodOptions.map((m) => `<button class="mood-chip" data-tag-selected-images-with="${escapeHtml(m.key)}" title="${escapeHtml(m.label)}">${m.emoji ? m.emoji + ' ' : ''}${escapeHtml(m.label)}</button>`).join('')}
      <button class="mood-chip" data-tag-selected-images-new-group="1">➕ New group</button>
    </div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>
  `);
  document.querySelectorAll('[data-tag-selected-images-with]').forEach((el) => {
    el.onclick = () => {
      const tag = el.getAttribute('data-tag-selected-images-with');
      tagImagesWithGroup(dataUrls, tag);
      closeModal();
      IMAGE_SELECT_MODE = false;
      IMAGE_SELECTED = new Set();
      IMAGE_SELECT_RANGE_ANCHOR = null;
      showToast(`Added ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to "${tag}"`);
      render();
    };
  });
  const newGroupBtn = document.querySelector('[data-tag-selected-images-new-group]');
  if (newGroupBtn) newGroupBtn.onclick = () => {
    const key = addImageGroup(prompt('Name this new group:'));
    if (!key) return;
    tagImagesWithGroup(dataUrls, key);
    closeModal();
    IMAGE_SELECT_MODE = false;
    IMAGE_SELECTED = new Set();
    IMAGE_SELECT_RANGE_ANCHOR = null;
    showToast(`Added ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to "${key}"`);
    render();
  };
}
// Cross-link into the standalone Reactions library — an image already on a
// read can also be dropped straight into the mood-tagged meme collection
// instead of having to re-download/re-upload it separately.
async function addImageAsReaction(dataUrl) {
  const hash = await hashDataUrl(dataUrl);
  // Scoped to the reactions pool specifically (not any hash match) — an
  // 'images'-sourced record with the same hash shouldn't count as "already
  // added to Reactions" and silently block this from actually adding it.
  if (findReactionsPoolRecordByHash(hash)) return null;
  // "Add as reactions" (Images gallery -> Reactions library) — the resulting
  // record is meant to live and be organized by mood tag from here on, so it
  // gets source: 'reactions' just like a direct Reactions-tab upload would.
    // #295: carry over any mood already tagged on the Images side, but
  // only ones that still exist as a valid mood in Reactions right now --
  // avoids re-tagging the exact same mood twice when pulling an Images
  // item into the Reactions gallery.
  const validMoodKeys295 = new Set(allMoodOptions().map((m) => m.key));
  const carriedMoodTags295 = (IMAGE_TAG_MAP[imageKey(dataUrl)] || []).filter((t) => validMoodKeys295.has(t));
  const reaction = { id: uid('reaction'), dataUrl, hash, moodTags: carriedMoodTags295, note: '', source: 'reactions', createdAt: new Date().toISOString() };
  await saveReaction(reaction);
  tryUploadImageToDrive(dataUrl, `reaction-${reaction.id}.jpg`, 'reaction').then((fileId) => {
    if (!fileId) return;
    const fresh = ALL_REACTIONS.find((r) => r.id === reaction.id);
    if (!fresh) return;
    fresh.driveId = fileId;
    saveReaction(fresh);
  });
  return reaction;
}

// Perceptual (average) hash — resizes to a tiny 8x8 grayscale grid and
// records which pixels are above/below the average brightness. Two images
// that look the same but were saved/compressed differently (so their raw
// data-URL bytes differ) still end up with the same or a very close hash,
// which is what lets "Possible Duplicates" catch real dupes instead of just
// exact byte-for-byte matches (those are already deduped by data-URL).
const IMAGE_PHASH_CACHE = new Map();
function perceptualHash(dataUrl) {
  if (IMAGE_PHASH_CACHE.has(dataUrl)) return Promise.resolve(IMAGE_PHASH_CACHE.get(dataUrl));
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 8;
        const canvas = document.createElement('canvas');
        canvas.width = size; canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        const gray = [];
        let total = 0;
        for (let i = 0; i < data.length; i += 4) {
          const g = (data[i] + data[i + 1] + data[i + 2]) / 3;
          gray.push(g);
          total += g;
        }
        const avg = total / gray.length;
        const hash = gray.map((g) => (g >= avg ? '1' : '0')).join('');
        IMAGE_PHASH_CACHE.set(dataUrl, hash);
        resolve(hash);
      } catch (err) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}
function hammingDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}

// Groups a list of perceptual hashes into clusters using full transitive
// closure (union-find) rather than the old "one hub per group" pairwise
// comparison. The old approach only ever compared each unclaimed item to a
// single hub, so if item A got claimed as a near-match of unrelated item X
// before A's TRUE duplicate B was ever compared against it, A was already
// "used" and B's real match silently never formed a group — a real
// duplicate could vanish from the scan for no reason visible to her. Union-
// find instead treats "A~B and B~C" as one connected group even when A and
// C aren't within the threshold of each other directly, which is the
// correct behavior for a chain of slightly-different re-compressions of the
// same source image. Returns an array of index-arrays (each length ≥ 2).
function clusterByHammingDistance(hashes, threshold) {
  const n = hashes.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
  function union(a, b) { const ra = find(a); const rb = find(b); if (ra !== rb) parent[ra] = rb; }
  for (let i = 0; i < n; i++) {
    if (!hashes[i]) continue;
    for (let j = i + 1; j < n; j++) {
      if (!hashes[j]) continue;
      if (hammingDistance(hashes[i], hashes[j]) <= threshold) union(i, j);
    }
  }
  const clusters = new Map();
  for (let i = 0; i < n; i++) {
    if (!hashes[i]) continue;
    const root = find(i);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(i);
  }
  return Array.from(clusters.values()).filter((c) => c.length > 1);
}

function imageDupSignature(group) {
  return group.map((img) => imageKey(img.dataUrl)).sort().join('|');
}
function persistIgnoredImageDupGroups() {
  idbPut(STORE_META, { key: 'ignoredImageDupGroups', value: Array.from(IGNORED_IMAGE_DUP_GROUPS) });
  pushMetaField('ignoredImageDupGroups', Array.from(IGNORED_IMAGE_DUP_GROUPS));
}
// Marks a group as "not actually duplicates" so it's excluded from every
// future scan, and drops it from the list on screen right now (no rescan
// needed) — this is what stops the same groups from being asked about
// forever.
function dismissImageDupGroup(idx) {
  if (!IMAGE_DUP_GROUPS || !IMAGE_DUP_GROUPS[idx]) return;
  IGNORED_IMAGE_DUP_GROUPS.add(imageDupSignature(IMAGE_DUP_GROUPS[idx]));
  persistIgnoredImageDupGroups();
  IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS.filter((_, i) => i !== idx);
  render();
}
// Clears every "Not duplicates" dismissal so the next scan re-judges
// everything from scratch — the only way back once a group's been dismissed.
async function resetDismissedImageDupGroups() {
  if (!IGNORED_IMAGE_DUP_GROUPS.size) return;
  if (!await confirmModal(`Forget ${IGNORED_IMAGE_DUP_GROUPS.size} dismissed duplicate pair(s)? They'll be re-checked (and may reappear) the next time you scan.`)) return;
  IGNORED_IMAGE_DUP_GROUPS = new Set();
  persistIgnoredImageDupGroups();
  showToast('Dismissed duplicates forgotten — scan again to re-check them.');
  render();
}

let IMAGES_TAB = 'gallery'; // 'attached' | 'unattached' | 'duplicates'
// #379: each of the Images/Reactions gallery tabs used to render EVERY
// matching image into one innerHTML string in a single shot -- with images
// stored as inline base64 data URIs, a full pool (1300+ images) produced a
// 255MB+ HTML string that reliably crashed iOS Safari (both the installed
// PWA and a regular tab) with "A problem repeatedly occurred". Render in
// bounded pages instead; see renderImageMasonryBatch() below.
const IMAGES_PAGE_SIZE = 60;
let IMAGES_RENDER_LIMIT = IMAGES_PAGE_SIZE;
let IMAGE_DUP_GROUPS = null; // null = not scanned yet this session
let IMAGE_DUP_SCANNING = false;
async function scanForImageDuplicates() {
  IMAGE_DUP_SCANNING = true;
  render();
  const items = allAppImages();
  // A group of 3+ can be held together by one "hub" image that's close to
  // both of the others without those two being close to each other. Once
  // she deletes the hub, a fresh hash-only comparison of the two survivors
  // can legitimately fall outside the similarity threshold, which used to
  // make the whole group silently vanish on "Scan again" even though she'd
  // already confirmed those two were duplicates. Carry forward whatever's
  // left of any group we already knew about this session (minus whatever's
  // been deleted) and merge it into the fresh results below.
  const validUrls = new Set(items.map((i) => i.dataUrl));
  const carriedGroups = (IMAGE_DUP_GROUPS || [])
    .map((g) => g.filter((img) => img.dataUrl && validUrls.has(img.dataUrl)))
    .filter((g) => g.length > 1);
  const withHashes = [];
  for (const img of items) {
    const hash = await perceptualHash(img.dataUrl);
    withHashes.push({ img, hash });
  }
  const groups = [];
  const clusters = clusterByHammingDistance(withHashes.map((x) => x.hash), 6);
  for (const idxs of clusters) {
    const group = idxs.map((idx) => withHashes[idx].img);
    // Skip groups the user already reviewed and confirmed aren't
    // duplicates — otherwise every "Scan again" just re-surfaces the same
    // ~40 groups forever.
    if (!IGNORED_IMAGE_DUP_GROUPS.has(imageDupSignature(group))) groups.push(group);
  }
  const coveredSets = groups.map((g) => new Set(g.map((img) => img.dataUrl)));
  carriedGroups.forEach((cg) => {
    if (IGNORED_IMAGE_DUP_GROUPS.has(imageDupSignature(cg))) return;
    const urls = cg.map((img) => img.dataUrl);
    if (!coveredSets.some((s) => urls.every((u) => s.has(u)))) groups.push(cg);
  });
  IMAGE_DUP_GROUPS = groups;
  IMAGE_DUP_SCANNING = false;
  render();
}

function renderImageMasonryBatch(list, renderItem) {
  const visible = list.slice(0, IMAGES_RENDER_LIMIT);
  const remaining = list.length - visible.length;
  const loadMore = remaining > 0
    ? `<button class="ref-btn" style="width:100%;margin-top:10px;" data-images-load-more="1">Load ${Math.min(remaining, IMAGES_PAGE_SIZE)} more (${remaining} left)</button>`
    : '';
  return `<div class="image-masonry">${visible.map((img) => renderItem(img)).join('')}</div>${loadMore}`;
}

// Images that are Semi/Uke by origin (an entry's Semi/Uke photo or its photo
// history) also get a real Semi/Uke tag, so they show as tagged (and under the
// Semi/Uke chips) instead of looking untagged. Runs on every render but only
// writes when something is actually missing.
function ensureKindTags() {
  const touched = [];
  allAppImages().forEach((img) => {
    if (img.pending || !img.dataUrl) return;
    const ks = img.kinds || [];
    const need = [];
    if (ks.includes('semi')) need.push(SEMI_TAG);
    if (ks.includes('uke')) need.push(UKE_TAG);
    if (!need.length) return;
    const key = imageKey(img.dataUrl);
    const cur = IMAGE_TAG_MAP[key] || [];
    const add = need.filter((tg) => !cur.includes(tg));
    if (add.length) { IMAGE_TAG_MAP[key] = [...cur, ...add]; touched.push(key); }
  });
  if (touched.length) persistImageTagMap(touched);
}
function renderReactionsLibrary() {
  ensureKindTags();
  let items = allAppImages();
  // #328: the header line below says "across the app" implying the true
  // app-wide total, but items gets reassigned to whatever mood/kind/group
  // (including the untagged pseudo-filter) is currently active a few lines
  // down -- so the header was silently tracking the filtered count instead,
  // changing every time a filter chip was clicked even though its wording
  // never changed to say so. Capture the real total here, before any
  // filtering, so the header stays constant regardless of active filters.
  const totalPoolCount = items.length;
  // Built once per render instead of letting getImageTags()/isImageUntagged()
  // each re-scan all of ALL_REACTIONS per image — see buildReactionTagIndex().
  const reactionTagIndex = buildReactionTagIndex();
  // Matches images that are AUTOMATICALLY semi/uke (kind-derived — current
  // or former semi/uke photo, see allAppImages()) OR manually flagged Semi/
  // Uke via the Groups chips in the individual item view.
  const kindTagName = IMAGE_KIND_FILTER === 'semi' ? SEMI_TAG : IMAGE_KIND_FILTER === 'uke' ? UKE_TAG : null;
  if (IMAGE_KIND_FILTER) items = items.filter((i) => i.kinds.includes(IMAGE_KIND_FILTER) || getImageTags(i.dataUrl, reactionTagIndex).includes(kindTagName));
  if (IMAGE_GROUP_FILTER) items = items.filter((i) => getImageTags(i.dataUrl, reactionTagIndex).includes(IMAGE_GROUP_FILTER));
  // #385: newest first, consistently, across every tab. This used to sort
  // untagged images first instead, paired with a separate "N untagged"
  // toggle that ANDed on top of whatever tab (Attached/Unattached/etc) was
  // already selected -- so e.g. Unattached + untagged-only together could
  // silently show 0 results even though each filter alone had matches, and
  // the toggle's purple highlight didn't match the other tabs' pink active
  // style either. Untagged is now its own tab below, mutually exclusive
  // with the others exactly like they already were with each other.
  items = items.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const untaggedCount = items.filter((i) => !i.pending && isImageUntagged(i, reactionTagIndex)).length;
  const attached = items.filter((i) => i.attachedEntries.length > 0);
  const unattached = items.filter((i) => i.attachedEntries.length === 0);
  const untaggedOnly = items.filter((i) => isImageUntagged(i, reactionTagIndex));
  IMAGES_NAV_LIST = (IMAGES_TAB === 'unattached' ? unattached : IMAGES_TAB === 'attached' ? attached : IMAGES_TAB === 'untagged' ? untaggedOnly : IMAGES_TAB === 'gallery' ? items : []).map((i) => i.dataUrl);

  // `forceDel` is only passed true from the Possible Duplicates tab — it
  // makes every image in a duplicate comparison deletable (not just
  // reaction-backed ones), so she can pick which copy to keep without
  // leaving Images. Reaction-backed images keep using their own delete
  // button either way (goes straight to deleteReaction); non-reaction
  // images (screencaps, semi/uke photos) only get one when forceDel is set,
  // since Attached/Unattached don't offer a generic "remove from gallery"
  // action outside of this comparison view.
  const masonryItem = (img, forceDel) => img.pending
    ? `<div class="masonry-item" data-images-pending-entry="${escapeHtml(img.entryId)}" title="Still downloading from Drive — tap to open ${escapeHtml(img.entryTitle || '')}">
        <div class="cover-placeholder" style="height:100%;">⏳</div>
      </div>`
    : `<div class="masonry-item ${IMAGE_SELECT_MODE ? 'selectable' : ''} ${IMAGE_SELECTED.has(img.dataUrl) ? 'selected' : ''}" data-images-item="${escapeHtml(img.dataUrl)}" data-images-rid="${escapeHtml(img.reactionId || '')}">
      ${isVideoUrl(img.dataUrl) ? `<video src="${img.dataUrl}" autoplay loop muted playsinline></video>` : `<img src="${img.dataUrl}" alt="" loading="lazy">`}
      ${IMAGE_SELECT_MODE ? `<span class="select-check">${IMAGE_SELECTED.has(img.dataUrl) ? '✅' : '⬜'}</span>` : ''}
      ${!IMAGE_SELECT_MODE
        ? (forceDel
            ? `<span class="dup-del-hint" title="Tap to delete">✕</span>`
            // The "Untagged" badge on every card is redundant once the
            // Untagged-only filter is active -- at that point EVERY image
            // on screen is untagged by definition (that's the whole point
            // of the filter), so stamping the same label on all of them
            // just adds visual noise instead of information.
            : (isImageUntagged(img, reactionTagIndex) && IMAGES_TAB !== 'untagged'
                ? `<span class="untagged-badge">Untagged</span>`
                : (img.attachedEntries.length ? `<span class="reaction-count">${img.attachedEntries.length}</span>` : '')))
        : ''}
      ${forceDel ? attachedNoteHtml(img.attachedEntries) : ''}
    </div>`;

  let tabBody;
  if (IMAGES_TAB === 'gallery') {
    // Unlike Attached/Unattached, this ignores attach-status entirely — the
    // point is being able to click a mood chip and see every image tagged
    // with it in one place, same as Reactions/H already work, instead of
    // having to check Attached and Unattached separately for the same mood.
    tabBody = items.length ? renderImageMasonryBatch(items, masonryItem) : `<div class="empty-state">No images match. Try clearing the filter/search.</div>`;
  } else if (IMAGES_TAB === 'unattached') {
    tabBody = unattached.length ? renderImageMasonryBatch(unattached, masonryItem) : `<div class="empty-state">Everything's attached to a read. 🎉</div>`;
  } else if (IMAGES_TAB === 'untagged') {
    tabBody = untaggedOnly.length ? renderImageMasonryBatch(untaggedOnly, masonryItem) : `<div class="empty-state">Everything's tagged. 🎉</div>`;
  } else if (IMAGES_TAB === 'duplicates') {
    // A pair dismissed via "Not duplicates" is skipped by every future scan
    // forever (see IGNORED_IMAGE_DUP_GROUPS/imageDupSignature) — with no way
    // back, an accidental dismissal (or two images that only later turned
    // out to actually be copies of each other) would just silently never
    // surface again. This link clears that memory so the next scan
    // re-judges everything fresh.
    const resetDismissedLink = IGNORED_IMAGE_DUP_GROUPS.size
      ? `<button class="ref-btn" style="width:100%;margin-bottom:10px;font-size:11.5px;color:var(--text-dim);" data-reset-dismissed-image-dups="1">🔄 Forget ${IGNORED_IMAGE_DUP_GROUPS.size} dismissed pair${IGNORED_IMAGE_DUP_GROUPS.size === 1 ? '' : 's'} (re-check them on next scan)</button>`
      : '';
    if (IMAGE_DUP_SCANNING) {
      tabBody = `<div class="empty-state">Scanning ${items.length} images for duplicates…</div>`;
    } else if (IMAGE_DUP_GROUPS === null) {
      tabBody = `<div style="padding:8px 0;"><button class="btn-primary" style="width:100%;margin-bottom:8px;" data-scan-duplicates="1">🔍 Scan for possible duplicates</button>${resetDismissedLink}</div>`;
    } else if (!IMAGE_DUP_GROUPS.length) {
      tabBody = `<div class="empty-state">No possible duplicates found. 🎉</div><button class="ref-btn" style="width:100%;margin-bottom:8px;" data-scan-duplicates="1">Scan again</button>${resetDismissedLink}`;
    } else {
      tabBody = `<button class="ref-btn" style="width:100%;margin-bottom:10px;" data-scan-duplicates="1">Scan again</button>` + resetDismissedLink +
        IMAGE_DUP_GROUPS.map((group, idx) => `
          <div class="panel">
            <div class="panel-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <span>Possible duplicate (${group.length} images)</span>
              <button class="ref-btn" style="flex:0 0 auto;padding:4px 10px;font-size:12px;" data-dismiss-image-dup-group="${idx}">Not duplicates</button>
            </div>
            <div class="image-masonry">${group.map((img) => masonryItem(img, true)).join('')}</div>
          </div>`).join('');
    }
  } else {
    tabBody = attached.length ? renderImageMasonryBatch(attached, masonryItem) : `<div class="empty-state">No attached images yet.</div>`;
  }

  // Same built-ins-plus-custom list Reactions uses (allMoodOptions()) —
  // she wants the 4 built-in moods selectable/filterable from Images too,
  // not just custom groups, since the two galleries' groups are merged.
  const groupChips = allMoodOptions().map((m) => `<button class="mood-chip ${IMAGE_GROUP_FILTER === m.key ? 'active' : ''}" data-images-group-filter="${escapeHtml(m.key)}" title="${escapeHtml(m.label)}">${m.emoji ? m.emoji + ' ' : ''}${escapeHtml(m.label)}</button>`).join('');

  return `
    <main>
    <div class="app-header">
      <div class="brand-row"><h1>🖼️ Images</h1></div>
      <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">${totalPoolCount} image${totalPoolCount === 1 ? '' : 's'} across the app. Tap one to see which reads it's attached to.</div>
      <div class="export-row" style="margin-bottom:10px;">
        <label class="upload-btn" style="flex:1;">📎 Add image(s)<input type="file" accept="image/*,video/*" multiple id="reaction-upload-input"></label>
        <button class="ref-btn" data-images-toggle-select="1">${IMAGE_SELECT_MODE ? '✕ Cancel select' : '☑️ Select'}</button>
      </div>
      ${IMAGE_SELECT_MODE ? `
        <div style="font-size:11px;color:var(--text-dim);margin:-4px 0 6px;">Tap an image, then tap another to select everything between them.</div>
        <div class="export-row" style="margin-bottom:10px;background:var(--card);border:1px solid var(--purple);border-radius:var(--radius-sm);padding:8px;">
          <div style="flex:1;font-size:12.5px;color:var(--text-dim);align-self:center;">${IMAGE_SELECTED.size} selected</div>
          ${IMAGES_NAV_LIST.length ? `<button class="ref-btn" data-images-select-all="1" title="${IMAGE_SELECTED.size >= IMAGES_NAV_LIST.length ? 'Clear the current selection' : `Select every image in this tab (${IMAGES_NAV_LIST.length}), e.g. to bulk-tag everything under Untagged`}">${IMAGE_SELECTED.size >= IMAGES_NAV_LIST.length ? '⬜ Deselect all' : `☑️ Select all ${IMAGES_NAV_LIST.length}`}</button>` : ''}
          <button class="ref-btn" data-images-attach-selected="1" ${IMAGE_SELECTED.size ? '' : 'disabled'}>📎 Attach to a read…</button>
          <button class="ref-btn" data-images-tag-selected="1" ${IMAGE_SELECTED.size ? '' : 'disabled'}>🏷️ Add to mood…</button>
          <button class="ref-btn" data-images-add-selected-reactions="1" ${IMAGE_SELECTED.size ? '' : 'disabled'}>🎭 Add as reactions</button>
          ${!isSFW() ? `<button class="ref-btn" data-images-pull-selected-into-h="1" style="${IMAGE_SELECTED.size ? 'color:#f43f5e;' : ''}" ${IMAGE_SELECTED.size ? '' : 'disabled'}>🔴 Pull into NSFW</button>` : ''}
          <button class="btn-ghost" data-images-delete-selected="1" ${IMAGE_SELECTED.size ? '' : 'disabled'}>🗑️ Delete selected</button>
        </div>
      ` : ''}
      <div class="tagmgr-tabs" style="margin-bottom:8px;">
        <button class="tagmgr-tab ${IMAGES_TAB === 'gallery' ? 'active' : ''}" data-images-tab="gallery" title="Everything matching the filters below, attached or not">Gallery (${items.length})</button>
        <button class="tagmgr-tab ${IMAGES_TAB === 'attached' ? 'active' : ''}" data-images-tab="attached">Attached (${attached.length})</button>
        <button class="tagmgr-tab ${IMAGES_TAB === 'unattached' ? 'active' : ''}" data-images-tab="unattached">Unattached (${unattached.length})</button>
        <button class="tagmgr-tab ${IMAGES_TAB === 'duplicates' ? 'active' : ''}" data-images-tab="duplicates">Possible Duplicates${IMAGE_DUP_GROUPS !== null ? ` (${IMAGE_DUP_GROUPS.length})` : ''}</button>
        <button class="tagmgr-tab ${IMAGES_TAB === 'untagged' ? 'active' : ''}" data-images-tab="untagged" title="Images with no mood tag and not marked semi/uke">${untaggedCount} untagged</button>
        <button class="ref-btn" style="flex:0 0 auto;padding:8px 12px;white-space:nowrap;" data-images-manage-groups="1" title="Manage image groups (rename/delete)">✏️ Manage</button>
      </div>
    </div>
      ${IMAGES_TAB !== 'duplicates' ? `
        <div class="panel" style="margin-bottom:16px;">
          <div class="panel-title-row" data-images-toggle-filters="1" style="margin-bottom:12px;">
            <div class="panel-title" style="margin:0;">Mood Tags</div>
          </div>
          <div class="filters-collapsible" id="images-filters-collapsible">
            <div class="group-chip-row">
              <button class="mood-chip ${IMAGE_KIND_FILTER === 'semi' ? 'active' : ''}" data-images-kind-filter="semi">Semi only</button>
              <button class="mood-chip ${IMAGE_KIND_FILTER === 'uke' ? 'active' : ''}" data-images-kind-filter="uke">Uke only</button>
              ${groupChips}
              <button class="mood-chip" data-images-add-group="1">➕ New group</button>
            </div>
          </div>
        </div>
      ` : ''}
    <div class="panel"><div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;"><div class="panel-title" style="margin:0;">Images</div></div><div class="gallery-dropzone" style="margin:0;">${tabBody}</div></div>
    </main>
    ${renderBottomNav('reactions')}
  `;
}

/* ---------------------------------------------------------------------- */
/* Cross-library membership toggles — every media file (an entry-sourced   */
/* image, a standalone reaction, or a standalone H upload) can be marked   */
/* into Reactions and/or H independently, from whichever individual-item   */
/* modal it's currently open in. Toggling something OFF that has no other  */
/* home (a pure reaction with no entry attachment, or a standalone H       */
/* upload) deletes that record outright, same as the dedicated Delete/     */
/* Remove buttons already did — there's nothing left to "un-toggle" to.    */
/* ---------------------------------------------------------------------- */
// "Is this in Reactions" has to mean "is there a copy actually visible in
// the Reactions gallery" (source !== 'images', same pool as
// reactionsPoolItems()) — NOT "does any record with this hash exist
// anywhere". An Images-tab upload or entry photo can share a hash with
// itself without that meaning it's in Reactions; checking ANY hash match
// used to let this wrongly report "in reactions" (or delete the wrong
// record when toggled off) for images that only ever lived in Images.
function findReactionsPoolRecordByHash(hash) {
  return ALL_REACTIONS.find((r) => r.hash === hash && r.source !== 'images');
}
async function isDataUrlInReactions(dataUrl) {
  if (!dataUrl) return false;
  const hash = await hashDataUrl(dataUrl);
  return !!findReactionsPoolRecordByHash(hash);
}
function isDataUrlInH(dataUrl) {
  return !!dataUrl && H_IMAGE_KEYS.has(imageKey(dataUrl));
}
async function toggleReactionMembership(dataUrl) {
  const hash = await hashDataUrl(dataUrl);
  const existing = findReactionsPoolRecordByHash(hash);
  if (existing) {
    await deleteReaction(existing.id);
    return false;
  }
  await addImageAsReaction(dataUrl);
  return true;
}
function toggleHMembership(dataUrl) {
  if (H_IMAGE_KEYS.has(imageKey(dataUrl))) {
    removeFromH(dataUrl);
    return false;
  }
  pullImageIntoH(dataUrl);
  return true;
}
// Like isDataUrlInReactions, but can exclude one specific reaction record by
// id. Needed right before that record is deleted: checking "is this content
// already in the reactions pool" without excluding the doomed record would
// find the record that's ABOUT to be deleted and wrongly conclude "yes,
// already covered" — then a moment later that was the only copy providing
// that coverage, and it's gone. Excluding it up front answers the question
// that actually matters: "will anything still be in Reactions for this
// content after the delete goes through?"
async function reactionsPoolHasOtherRecord(dataUrl, excludeId) {
  const hash = await hashDataUrl(dataUrl);
  return ALL_REACTIONS.some((r) => r.hash === hash && r.source !== 'images' && r.id !== excludeId);
}
// If the deleted duplicate was attached to a read — as its semi/uke photo,
// a screencap, or sitting in semi/uke photoHistory — hand that attachment
// off to the surviving copy instead of letting the read lose its photo
// outright. Picks the first survivor as the new value (a semi/uke photo is
// a single field, so a 3+ group can't attach to "all" survivors at once).
// Mirrors the same swap-and-reupload pattern the crop flow already uses
// (openCropImageModal): the entry's dataUrl reference changes, the stale
// driveId is cleared since it pointed at the file that's about to be
// deleted from Drive, and a fresh upload kicks off in the background so
// the survivor gets its own Drive file for that slot.
async function transferEntryAttachmentOnDuplicateDelete(deletedDataUrl, survivorDataUrls) {
  const survivors = (survivorDataUrls || []).filter(Boolean);
  if (!survivors.length) return;
  const targetUrl = survivors[0];
  if (targetUrl === deletedDataUrl) return;
  for (const e of ALL_ENTRIES) {
    let changed = false;
    if (e.semi && e.semi.photo === deletedDataUrl) {
      e.semi.photo = targetUrl; e.semi.photoDriveId = null; changed = true;
      tryUploadImageToDrive(targetUrl, `${e.id}-semi-photo.jpg`).then((fileId) => {
        if (!fileId) return;
        const fresh = ALL_ENTRIES.find((x) => x.id === e.id);
        if (fresh && fresh.semi && fresh.semi.photo === targetUrl) { fresh.semi.photoDriveId = fileId; saveEntry(fresh); }
      });
    }
    if (e.uke && e.uke.photo === deletedDataUrl) {
      e.uke.photo = targetUrl; e.uke.photoDriveId = null; changed = true;
      tryUploadImageToDrive(targetUrl, `${e.id}-uke-photo.jpg`).then((fileId) => {
        if (!fileId) return;
        const fresh = ALL_ENTRIES.find((x) => x.id === e.id);
        if (fresh && fresh.uke && fresh.uke.photo === targetUrl) { fresh.uke.photoDriveId = fileId; saveEntry(fresh); }
      });
    }
    if (e.screencaps && e.screencaps.includes(deletedDataUrl)) {
      const idx = e.screencaps.indexOf(deletedDataUrl);
      if (!e.screencaps.includes(targetUrl)) {
        e.screencaps[idx] = targetUrl;
        if (e.screencapDriveIds && e.screencapDriveIds[idx]) e.screencapDriveIds[idx] = null;
        changed = true;
        tryUploadImageToDrive(targetUrl, `${e.id}-screencap-${Date.now()}-${idx}.jpg`).then((fileId) => {
          if (!fileId) return;
          const fresh = ALL_ENTRIES.find((x) => x.id === e.id);
          if (fresh && fresh.screencapDriveIds && fresh.screencaps[idx] === targetUrl) { fresh.screencapDriveIds[idx] = fileId; saveEntry(fresh); }
        });
      } else {
        // Survivor's dataUrl is already a screencap on this same entry —
        // drop the now-redundant deleted slot instead of showing the same
        // picture twice in one read's Images container.
        e.screencaps.splice(idx, 1);
        if (e.screencapDriveIds && e.screencapDriveIds.length > idx) e.screencapDriveIds.splice(idx, 1);
        changed = true;
      }
    }
    // photoHistory is a plain trail of past semi/uke photos (no Drive id of
    // its own) — swap it too so "used to be tagged semi/uke" history isn't
    // silently lost, but skip if the survivor's already in there.
    if (e.semi && e.semi.photoHistory && e.semi.photoHistory.includes(deletedDataUrl)) {
      const hidx = e.semi.photoHistory.indexOf(deletedDataUrl);
      if (e.semi.photoHistory.includes(targetUrl)) e.semi.photoHistory.splice(hidx, 1);
      else e.semi.photoHistory[hidx] = targetUrl;
      changed = true;
    }
    if (e.uke && e.uke.photoHistory && e.uke.photoHistory.includes(deletedDataUrl)) {
      const hidx = e.uke.photoHistory.indexOf(deletedDataUrl);
      if (e.uke.photoHistory.includes(targetUrl)) e.uke.photoHistory.splice(hidx, 1);
      else e.uke.photoHistory[hidx] = targetUrl;
      changed = true;
    }
    if (changed) await saveEntry(e);
  }
}
// Before a duplicate copy is permanently deleted from any of the three
// Possible Duplicates tabs (Images/Reactions/H), carry over anything the
// OTHER copies still in that same comparison group are missing — mood/group
// tags, and Reactions/NSFW membership — onto every surviving copy. Without
// this, whichever copy happened to get tapped for deletion could just as
// easily have been the one that had already been sorted into a mood,
// silently erasing that categorization work instead of preserving it on
// whichever copy is left. `survivorDataUrls` is every OTHER item's dataUrl
// from that same duplicate group (there can be more than one in a 3+ group —
// all of them get the merge, not just one "primary" survivor). `deletedId`
// is the deleted item's own reaction id, if it has one — passed through so
// a byte-identical survivor (the single most common "duplicate" case: the
// exact same file uploaded/attached twice) doesn't get mistaken for the
// record that's about to disappear.
//
// IMPORTANT: survivors are intentionally NOT re-filtered by dataUrl here.
// The caller already excludes the specific item being deleted, by identity
// (id, for reactions), before building survivorDataUrls. A second content-
// based filter used to also exist here (dropping any survivor whose dataUrl
// happened to equal deletedDataUrl) — that silently discarded every
// legitimate survivor that was a byte-for-byte identical copy, which is
// exactly what most "possible duplicates" actually are. That bug made this
// whole function a no-op for the most common case, which is why the merge
// looked "broken" even though the logic below it was otherwise correct.
async function transferDuplicateTagsOnDelete(deletedDataUrl, survivorDataUrls, deletedId) {
  const survivors = (survivorDataUrls || []).filter(Boolean);
  if (!survivors.length) return;
  // getImageTags() already unions IMAGE_TAG_MAP with any reaction moodTags
  // for this exact dataUrl, so this alone captures Semi/Uke/every mood group
  // the deleted copy had, from either storage location.
  const deletedTags = getImageTags(deletedDataUrl);
  const deletedHTags = getHTags(deletedDataUrl);
  const deletedInReactions = await isDataUrlInReactions(deletedDataUrl);
  const deletedInH = isDataUrlInH(deletedDataUrl);
  const touchedImageKeys = [];
  let touchedHKeys = [];
  for (const survivorUrl of survivors) {
    if (deletedTags.length) {
      const key = imageKey(survivorUrl);
      const existing = IMAGE_TAG_MAP[key] || [];
      const merged = new Set([...existing, ...deletedTags]);
      if (merged.size !== existing.length) { IMAGE_TAG_MAP[key] = Array.from(merged); touchedImageKeys.push(key); }
      // Also merge onto every survivor reaction record that shares this
      // dataUrl (there can legitimately be more than one — e.g. the same
      // file uploaded as two separate reactions), excluding the one about
      // to be deleted so writing to it isn't wasted effort. Using filter
      // instead of find so a coincidental extra match elsewhere in the
      // library doesn't leave any real survivor's tags stale.
      const survivorReactions = ALL_REACTIONS.filter((r) => r.dataUrl === survivorUrl && r.id !== deletedId);
      for (const survivorReaction of survivorReactions) {
        const existingR = survivorReaction.moodTags || [];
        const mergedR = new Set([...existingR, ...deletedTags]);
        if (mergedR.size !== existingR.length) {
          survivorReaction.moodTags = Array.from(mergedR);
          await saveReaction(survivorReaction);
        }
      }
    }
    if (deletedHTags.length) {
      const key = imageKey(survivorUrl);
      const existing = H_TAG_MAP[key] || [];
      const merged = new Set([...existing, ...deletedHTags]);
      if (merged.size !== existing.length) { H_TAG_MAP[key] = Array.from(merged); touchedHKeys.push(key); }
    }
    if (deletedInReactions && !(await reactionsPoolHasOtherRecord(survivorUrl, deletedId))) await addImageAsReaction(survivorUrl);
    if (deletedInH && !isDataUrlInH(survivorUrl)) pullImageIntoH(survivorUrl);
  }
  if (touchedImageKeys.length) persistImageTagMap(touchedImageKeys);
  if (touchedHKeys.length) persistHTagMap(touchedHKeys);
}
// Shared button pair rendered at the bottom of every individual-item modal.
// The "Use as reaction"/"In Reactions" toggle only makes sense from the
// Images gallery's own item view — it answers "does this Images item ALSO
// have a copy in Reactions", one-directional (Images -> Reactions only).
// From inside Reactions' own item view it'd always just read "In Reactions
// ✓" trivially, and from inside H it doesn't apply at all (H items aren't
// meant to shuttle back into Reactions from there) — so both of those pass
// showReactionsToggle = false to hide it, keeping only "Pull into H".
// `reopen` tells the click handler which modal (and which item id) to
// reopen after toggling, so the window stays open in place instead of
// closing — she has to be able to tap this then immediately go tag a mood,
// not get bounced back to the grid and have to re-find the item. Defaults to
// the Images modal since that's the only caller that doesn't need to
// override it (Reactions/H pass their own type + identifier explicitly,
// since Reactions keys off an id rather than the dataUrl itself).
function mediaToggleButtonsHtml(dataUrl, inReactions, inH, showReactionsToggle = true, reopen) {
  reopen = reopen || { type: 'images', id: dataUrl };
  return `
    ${showReactionsToggle ? `<button class="mood-chip ${inReactions ? 'active' : ''}" data-toggle-reaction-membership="${escapeHtml(dataUrl)}">🎭 ${inReactions ? 'In Reactions ✓' : 'Use as reaction'}</button>` : ''}
    ${!isSFW() ? `<button class="mood-chip ${inH ? 'active' : ''}" data-toggle-h-membership="${escapeHtml(dataUrl)}" data-h-toggle-modal-type="${reopen.type}" data-h-toggle-modal-id="${escapeHtml(String(reopen.id))}" style="${inH ? 'background:#f43f5e;border-color:#f43f5e;color:#fff;' : 'color:#f43f5e;'}">🔴 ${inH ? 'In NSFW ✓' : 'Pull into NSFW'}</button>` : ''}
  `;
}

async function openImageAttachmentsModal(dataUrl, reactionId) {
  const entries = ALL_ENTRIES.filter((e) => entryImageUrls(e).includes(dataUrl));
  // Built-ins-plus-custom, same list Reactions uses — the 4 built-in moods
  // should be toggleable from Images too, not just custom groups.
  const moodOptions = allMoodOptions();
  const currentTags = getImageTags(dataUrl);
  const inReactions = await isDataUrlInReactions(dataUrl);
  const inH = isDataUrlInH(dataUrl);
  const croppable = isCroppableDataUrl(dataUrl);
  // A standalone Images-tab upload has no entry to fall back to — it only
  // exists as its own ALL_REACTIONS record (source: 'images'), so deleting it
  // has to go through deleteReaction directly rather than the entry-cleanup
  // loop in deleteImageFromGalleryEverywhere (which has nothing to find for
  // it if it's not attached anywhere).
  const standaloneReaction = entries.length === 0 ? ((reactionId && ALL_REACTIONS.find((r) => r.id === reactionId)) || ALL_REACTIONS.find((r) => r.dataUrl === dataUrl)) : null;
  const { prev, next } = mediaModalNavNeighbors(IMAGES_NAV_LIST, dataUrl);
  openModal(`
    <div class="modal-close-corner-wrap">
      <button class="modal-close-x" data-close-modal="1" title="Close">✕</button>
      <h3>Attached to</h3>
    <div class="modal-media-nav" id="modal-media-nav" style="margin-bottom:10px;">
      ${mediaModalNavArrowsHtml('images', prev, next)}
      ${isVideoUrl(dataUrl)
        ? `<video src="${dataUrl}" autoplay loop muted controls playsinline style="width:100%;max-height:65vh;object-fit:contain;border-radius:10px;background:#000;"></video>`
        : `<img src="${dataUrl}" alt="" style="width:100%;max-height:65vh;object-fit:contain;border-radius:10px;background:#000;">`}
    </div>
    ${entries.length
      ? `<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">${entries.map((e) => `
          <button class="ref-btn" style="text-align:left;" data-goto-entry-from-modal="${e.id}">${escapeHtml(e.title)}</button>`).join('')}</div>`
      : ``}
    <button class="ref-btn" style="width:100%;margin-bottom:10px;" data-attach-this-image="${escapeHtml(dataUrl)}">📎 Attach to a read…</button>
    <div class="field-row">
      <label>Groups</label>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
        ${[SEMI_TAG, UKE_TAG].map((name) => `<button class="mood-chip ${currentTags.includes(name) ? 'active' : ''}" data-toggle-image-tag="${escapeHtml(name)}" data-image-url="${escapeHtml(dataUrl)}">${escapeHtml(name)} only</button>`).join('')}
        ${moodOptions.map((m) => `<button class="mood-chip ${currentTags.includes(m.key) ? 'active' : ''}" data-toggle-image-tag="${escapeHtml(m.key)}" data-image-url="${escapeHtml(dataUrl)}" title="${escapeHtml(m.label)}">${m.emoji ? m.emoji + ' ' : ''}${escapeHtml(m.label)}</button>`).join('')}
        <button type="button" class="mood-chip" data-new-image-group="${escapeHtml(dataUrl)}">＋ New group</button>
      </div>
    </div>
    <div class="field-row">
      <label>Also in</label>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
        ${mediaToggleButtonsHtml(dataUrl, inReactions, inH, false)}
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn-ghost" data-delete-image-attachment="${escapeHtml(dataUrl)}" data-delete-image-reaction-id="${standaloneReaction ? escapeHtml(standaloneReaction.id) : ''}">🗑️ Delete</button>
      ${croppable ? `<button class="btn-ghost" data-crop-image="${escapeHtml(dataUrl)}">✂️ Crop</button>` : ''}
      <button class="btn-ghost" data-save-image="${escapeHtml(dataUrl)}">⬇️ Save</button>
      <button class="btn-primary" data-close-modal="1">Done</button>
    </div>
    </div>
  `, { centered: true });
  wireModalSwipeNav(prev ? () => openImageAttachmentsModal(prev) : null, next ? () => openImageAttachmentsModal(next) : null);
}

/* ---------------------------------------------------------------------- */
/* MEME / REACTION LIBRARY (bottom-nav "Reactions")                       */
/* A personal, standalone collection of memes/reaction images — always     */
/* organized by mood tag rather than attached to any specific journal      */
/* entry (that's what the Images tab is for). Filter by mood, search by    */
/* caption/keywords, Giphy-style.                                         */
/* ---------------------------------------------------------------------- */

const MOOD_OPTIONS = [
  { key: 'angry', emoji: '😡', label: 'Angry' },
  { key: 'funny', emoji: '😂', label: 'Funny' },
  { key: 'horny', emoji: '🍆', label: 'Horny' },
  { key: 'confused', emoji: '😵‍💫', label: 'Confused' },
];
// The 4 built-ins above used to be the only moods it was possible to tag —
// there was no way to add a new grouping like "creepy" or "cute" without
// editing this array in code. This layers user-created custom moods (synced
// via CUSTOM_MOODS, see pullMetaState()/boot()) on top, everywhere the fixed
// list used to be used directly.
function moodSortKey(label) {
  // Custom mood/group names are free text the user typed themselves, and
  // some have an emoji baked right into the name (e.g. "🍆Dick") rather
  // than stored as a separate emoji field. Strip any leading run of
  // non-letter/non-number characters (emoji, symbols, whitespace) so
  // alphabetical sort goes by the actual text, not by emoji code point.
  return String(label || '').replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();
}
function allMoodOptions() {
  // No emoji prefix on custom moods — they read cleaner as plain labels,
  // and it avoids every custom mood looking visually identical (all 🏷️).
  const combined = [...MOOD_OPTIONS, ...visibleGroupList().map((name) => ({ key: name, emoji: '', label: name }))];
  return combined.slice().sort((a, b) => moodSortKey(a.label).localeCompare(moodSortKey(b.label)));
}
function addCustomMood(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;
  const deleted = Array.from(DELETED_GROUP_KEYS).find((k) => k.toLowerCase() === name.toLowerCase());
  if (deleted) { showToast(`"${deleted}" was deleted — restore it from Manage > Hidden first`); return null; }
  const existing = [...MOOD_OPTIONS.map((m) => m.key), ...CUSTOM_MOODS].find((k) => groupNameKey(k) === groupNameKey(name));
  const key = existing || name;
  if (!existing) { CUSTOM_MOODS.add(key); persistSharedGroups(); }
  return key;
}
function persistCustomMoods() {
  idbPut(STORE_META, { key: 'customMoods', value: Array.from(CUSTOM_MOODS) });
  pushMetaField('customMoods', Array.from(CUSTOM_MOODS));
}
// Renaming/deleting a shared group has to touch every reaction AND every
// image that's actually tagged with it (see renameSharedGroupEverywhere/
// deleteSharedGroupEverywhere near IMAGE_GROUPS) — otherwise it'd disappear
// from the filter row in one gallery but linger as an invisible orphaned
// tag on items in the other.
function renameCustomMood(oldKey, rawNewName) {
  const newName = String(rawNewName || '').trim();
  if (!newName || newName === oldKey) return;
  CUSTOM_MOODS.delete(oldKey);
  const mergedInto = [...MOOD_OPTIONS.map((m) => m.key), ...CUSTOM_MOODS].find((k) => k.toLowerCase() === newName.toLowerCase());
  const finalKey = mergedInto || newName;
  if (!mergedInto) CUSTOM_MOODS.add(finalKey);
  persistSharedGroups();
  renameSharedGroupEverywhere(oldKey, finalKey);
  if (MEME_STATE.moodFilter === oldKey) MEME_STATE.moodFilter = finalKey;
  if (IMAGE_GROUP_FILTER === oldKey) IMAGE_GROUP_FILTER = finalKey;
}
function deleteCustomMood(key) {
  CUSTOM_MOODS.delete(key);
  persistSharedGroups();
  deleteSharedGroupEverywhere(key);
  recordDeletedGroup(key);
  if (MEME_STATE.moodFilter === key) MEME_STATE.moodFilter = null;
  if (IMAGE_GROUP_FILTER === key) IMAGE_GROUP_FILTER = null;
}
function openManageMoodsModal() {
  renderSharedGroupManagerModal('Manage groups');
}
let MEME_STATE = { moodFilter: null, search: '', untaggedOnly: false };
// Same purpose as IMAGES_NAV_LIST above, for the Reactions grid — updated on
// every renderMemeGrid() call.
let MEME_NAV_LIST = [];
// Same purpose as IMAGES_FILTERS_COLLAPSED above, for the Reactions mood
// chip row.
let MEME_FILTERS_COLLAPSED = false;

// Mirror of the Images gallery's own source filter — the Reactions pool
// should only ever hold direct Reactions-tab uploads (source: 'reactions')
// or items explicitly pulled in via Images' "Add as reactions" button
// (which also stamps source: 'reactions'). Direct Images-tab uploads
// (source: 'images') never show up here automatically. Legacy records
// saved before this distinction existed (source == null) still show in
// both galleries rather than disappearing from either one.
function reactionsPoolItems() {
  return ALL_REACTIONS.filter((r) => r.source !== 'images');
}

function memeFilteredItems() {
  const q = MEME_STATE.search.trim().toLowerCase();
  // Untagged reactions surface first (they're the ones that still need
  // sorting into a mood), then newest-first within each bucket.
  let items = reactionsPoolItems()
    // Same "hidden anywhere else while in H" rule as the Images tab —
    // a reaction pulled into H stops showing up here too.
    .filter((r) => !H_IMAGE_KEYS.has(imageKey(r.dataUrl)))
    .sort((a, b) => {
      const aUntagged = !(a.moodTags || []).length;
      const bUntagged = !(b.moodTags || []).length;
      if (aUntagged !== bUntagged) return aUntagged ? -1 : 1;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });
  if (MEME_STATE.moodFilter) items = items.filter((r) => (r.moodTags || []).includes(MEME_STATE.moodFilter));
  if (MEME_STATE.untaggedOnly) items = items.filter((r) => !(r.moodTags || []).length);
  if (q) items = items.filter((r) => (r.note || '').toLowerCase().includes(q));
  return items;
}

let MEME_SELECT_MODE = false;
let MEME_SELECTED = new Set();

function renderMemeGrid() {
  const items = memeFilteredItems();
  MEME_NAV_LIST = items.map((r) => r.id);
  return items.length
    ? `<div class="image-masonry">${items.map((r) => `
        <div class="masonry-item ${MEME_SELECT_MODE ? 'selectable' : ''} ${MEME_SELECTED.has(r.id) ? 'selected' : ''}" data-open-meme="${r.id}">
          ${r.dataUrl
            ? (isVideoUrl(r.dataUrl) ? `<video src="${r.dataUrl}" autoplay loop muted playsinline></video>` : `<img src="${r.dataUrl}" alt="" loading="lazy">`)
            : `<div class="cover-placeholder" title="Still downloading from Drive…">⏳</div>`}
          ${MEME_SELECT_MODE ? `<span class="select-check">${MEME_SELECTED.has(r.id) ? '✅' : '⬜'}</span>` : ''}
          ${!MEME_SELECT_MODE && !(r.moodTags || []).length ? `<span class="untagged-badge">Untagged</span>` : ''}
        </div>`).join('')}</div>`
    : `<div class="empty-state">No reactions match. ${MEME_STATE.moodFilter || MEME_STATE.search ? 'Try clearing the filter/search.' : 'Tap "Add" to upload your first meme.'}</div>`;
}

// Possible-Duplicates for the Reactions library — same perceptual (average)
// hash approach as the Images tab's duplicate scanner (see perceptualHash()/
// hammingDistance() above), just scoped to ALL_REACTIONS instead of journal
// entry images. Compares by actual image content, not file size, since a
// hash comparison catches the same picture saved/compressed differently in
// a way file size alone can't.
let MEME_DUP_GROUPS = null; // null = not scanned yet this session
let MEME_DUP_SCANNING = false;
let MEME_SHOWING_DUPLICATES = false;
function reactionDupSignature(group) {
  return group.map((r) => r.id).sort().join('|');
}
function persistIgnoredMemeDupGroups() {
  idbPut(STORE_META, { key: 'ignoredMemeDupGroups', value: Array.from(IGNORED_MEME_DUP_GROUPS) });
  pushMetaField('ignoredMemeDupGroups', Array.from(IGNORED_MEME_DUP_GROUPS));
}
function dismissMemeDupGroup(idx) {
  if (!MEME_DUP_GROUPS || !MEME_DUP_GROUPS[idx]) return;
  IGNORED_MEME_DUP_GROUPS.add(reactionDupSignature(MEME_DUP_GROUPS[idx]));
  persistIgnoredMemeDupGroups();
  MEME_DUP_GROUPS = MEME_DUP_GROUPS.filter((_, i) => i !== idx);
  render();
}
async function resetDismissedMemeDupGroups() {
  if (!IGNORED_MEME_DUP_GROUPS.size) return;
  if (!await confirmModal(`Forget ${IGNORED_MEME_DUP_GROUPS.size} dismissed duplicate pair(s)? They'll be re-checked (and may reappear) the next time you scan.`)) return;
  IGNORED_MEME_DUP_GROUPS = new Set();
  persistIgnoredMemeDupGroups();
  showToast('Dismissed duplicates forgotten — scan again to re-check them.');
  render();
}
async function scanForMemeDuplicates() {
  MEME_DUP_SCANNING = true;
  render();
  // Anything still waiting on a Drive download (see hydrateMissingReactions())
  // has no dataUrl yet to hash — skip those for now rather than block the
  // whole scan on them; re-running the scan later will pick them up.
  const items = reactionsPoolItems().filter((r) => r.dataUrl);
  // Same carry-forward as Images (see scanForImageDuplicates) — a group of
  // 3+ can be held together by one "hub" reaction that's close to both of
  // the others without those two being close to each other, so deleting the
  // hub used to make a fresh rescan silently drop the still-valid pair.
  const validIds = new Set(items.map((i) => i.id));
  const carriedGroups = (MEME_DUP_GROUPS || [])
    .map((g) => g.filter((r) => r.id && validIds.has(r.id)))
    .filter((g) => g.length > 1);
  const withHashes = [];
  for (const r of items) {
    const hash = await perceptualHash(r.dataUrl);
    withHashes.push({ r, hash });
  }
  const groups = [];
  const clusters = clusterByHammingDistance(withHashes.map((x) => x.hash), 6);
  for (const idxs of clusters) {
    const group = idxs.map((idx) => withHashes[idx].r);
    // Skip anything already reviewed and confirmed as "not duplicates" so
    // scanning again doesn't just re-show the same groups forever.
    if (!IGNORED_MEME_DUP_GROUPS.has(reactionDupSignature(group))) groups.push(group);
  }
  const coveredSets = groups.map((g) => new Set(g.map((r) => r.id)));
  carriedGroups.forEach((cg) => {
    if (IGNORED_MEME_DUP_GROUPS.has(reactionDupSignature(cg))) return;
    const ids = cg.map((r) => r.id);
    if (!coveredSets.some((s) => ids.every((id) => s.has(id)))) groups.push(cg);
  });
  MEME_DUP_GROUPS = groups;
  MEME_DUP_SCANNING = false;
  render();
}

function memeMainBody() {
  if (!MEME_SHOWING_DUPLICATES) return renderMemeGrid();
  if (MEME_DUP_SCANNING) return `<div class="empty-state">Scanning ${reactionsPoolItems().length} reactions for duplicates…</div>`;
  const resetDismissedMemeLink = IGNORED_MEME_DUP_GROUPS.size
    ? `<button class="ref-btn" style="width:100%;margin-bottom:10px;font-size:11.5px;color:var(--text-dim);" data-reset-dismissed-meme-dups="1">🔄 Forget ${IGNORED_MEME_DUP_GROUPS.size} dismissed pair${IGNORED_MEME_DUP_GROUPS.size === 1 ? '' : 's'} (re-check them on next scan)</button>`
    : '';
  if (MEME_DUP_GROUPS === null) return `<div style="padding:8px 0;"><button class="btn-primary" style="width:100%;margin-bottom:8px;" data-scan-meme-duplicates="1">🔍 Scan for possible duplicates</button>${resetDismissedMemeLink}</div>`;
  if (!MEME_DUP_GROUPS.length) return `<div class="empty-state">No possible duplicates found. 🎉</div><button class="ref-btn" style="width:100%;margin-bottom:8px;" data-scan-meme-duplicates="1">Scan again</button>${resetDismissedMemeLink}`;
  // #486: see attachedNoteHtml/entryImageAttachmentIndex's own comments --
  // reactionsPoolItems() doesn't carry attachedEntries the way the Images
  // tab's allAppImages() does, so build that same lookup fresh here, once
  // per render of this tab (not once per image).
  const memeAttachIndex = entryImageAttachmentIndex();
  return `<button class="ref-btn" style="width:100%;margin-bottom:10px;" data-scan-meme-duplicates="1">Scan again</button>` + resetDismissedMemeLink +
    MEME_DUP_GROUPS.map((group, idx) => `
      <div class="panel">
        <div class="panel-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <span>Possible duplicate (${group.length} reactions)</span>
          <button class="ref-btn" style="flex:0 0 auto;padding:4px 10px;font-size:12px;" data-dismiss-meme-dup-group="${idx}">Not duplicates</button>
        </div>
        <div class="image-masonry">${group.map((r) => `
          <div class="masonry-item ${MEME_SELECT_MODE ? 'selectable' : ''} ${MEME_SELECTED.has(r.id) ? 'selected' : ''}" data-open-meme="${r.id}">
            ${isVideoUrl(r.dataUrl) ? `<video src="${r.dataUrl}" autoplay loop muted playsinline></video>` : `<img src="${r.dataUrl}" alt="" loading="lazy">`}
            ${MEME_SELECT_MODE ? `<span class="select-check">${MEME_SELECTED.has(r.id) ? '✅' : '⬜'}</span>` : `<span class="dup-del-hint" title="Tap to delete">✕</span>`}
            ${attachedNoteHtml(memeAttachIndex.get(r.dataUrl))}
          </div>`).join('')}</div>
      </div>`).join('');
}

function renderMemeLibraryInPlace() {
  const main = document.querySelector('#view-root main');
  if (main) main.innerHTML = memeMainBody();
  attachMemeGridHandlers();
}

function renderMemeLibrary() {
  const reactionsPool = reactionsPoolItems();
  const untaggedCount = reactionsPool.filter((r) => !(r.moodTags || []).length).length;
  // Built-in and custom moods now render identically — same pill style, same
  // row — since they're all just "mood groups" to the user; there's no
  // meaningful reason for the 4 built-ins to look different from ones she
  // creates herself. The management (rename/delete) controls that used to be
  // a pencil icon sitting in the middle of this row moved out to a plain
  // "Manage moods" button next to the Possible Duplicates tab instead.
  const moodChips = allMoodOptions().map((m) => `<button class="mood-chip ${MEME_STATE.moodFilter === m.key ? 'active' : ''}" data-meme-mood-filter="${escapeHtml(m.key)}" title="${escapeHtml(m.label)}">${m.emoji ? m.emoji + ' ' : ''}${escapeHtml(m.label)}</button>`).join('');
  return `
    <main>
    <div class="app-header">
      <div class="brand-row"><h1>🎭 Reactions</h1></div>
      <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">${reactionsPool.length} meme${reactionsPool.length === 1 ? '' : 's'} saved${untaggedCount ? ` · ${untaggedCount} untagged` : ''}.</div>
      <div class="export-row" style="margin-bottom:10px;">
        <label class="upload-btn" style="flex:1;">📎 Add reaction(s)<input type="file" accept="image/*,video/*" multiple id="meme-upload-input"></label>
        <button class="ref-btn" data-meme-toggle-select="1">${MEME_SELECT_MODE ? '✕ Cancel select' : '☑️ Select'}</button>
      </div>
      ${MEME_SELECT_MODE ? `
        <div class="export-row" style="margin-bottom:10px;background:var(--card);border:1px solid var(--purple);border-radius:var(--radius-sm);padding:8px;">
          <div style="flex:1;font-size:12.5px;color:var(--text-dim);align-self:center;">${MEME_SELECTED.size} selected</div>
          <button class="ref-btn" data-meme-tag-selected="1" ${MEME_SELECTED.size ? '' : 'disabled'}>🏷️ Add to mood…</button>
          ${!isSFW() ? `<button class="ref-btn" data-meme-pull-selected-into-h="1" style="${MEME_SELECTED.size ? 'color:#f43f5e;' : ''}" ${MEME_SELECTED.size ? '' : 'disabled'}>🔴 Pull into NSFW</button>` : ''}
          <button class="btn-ghost" data-meme-delete-selected="1" ${MEME_SELECTED.size ? '' : 'disabled'}>🗑️ Delete selected</button>
        </div>
      ` : ''}
      <div class="tagmgr-tabs" style="margin-bottom:8px;">
        <button class="tagmgr-tab ${!MEME_SHOWING_DUPLICATES ? 'active' : ''}" data-meme-tab="grid">Gallery</button>
        <button class="tagmgr-tab ${MEME_SHOWING_DUPLICATES ? 'active' : ''}" data-meme-tab="duplicates">Possible Duplicates${MEME_DUP_GROUPS !== null ? ` (${MEME_DUP_GROUPS.length})` : ''}</button>
        <button class="ref-btn ${MEME_STATE.untaggedOnly ? 'active' : ''}" style="flex:0 0 auto;padding:8px 12px;white-space:nowrap;${MEME_STATE.untaggedOnly ? 'background:var(--purple);color:#fff;' : ''}" data-meme-untagged-only="1" title="Show only untagged reactions">${untaggedCount} untagged</button>
        <button class="ref-btn" style="flex:0 0 auto;padding:8px 12px;white-space:nowrap;" data-meme-manage-moods="1" title="Manage mood groups (rename/delete)">✏️ Manage</button>
      </div>
      ${!MEME_SHOWING_DUPLICATES ? `
        <div class="panel" style="margin-bottom:16px;">
          <div class="panel-title-row" data-meme-toggle-filters="1" style="margin-bottom:12px;">
            <div class="panel-title" style="margin:0;">Mood Tags</div>
          </div>
          <div class="filters-collapsible" id="meme-filters-collapsible">
            <div class="group-chip-row">
              ${moodChips}
              <button class="mood-chip" data-meme-add-mood="1">➕ New mood</button>
            </div>
          </div>
        </div>
      ` : ''}
    </div>
    <div class="panel"><div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;"><div class="panel-title" style="margin:0;">Reactions</div></div><div class="gallery-dropzone" style="margin:0;">${memeMainBody()}</div></div>
    </main>
    ${renderBottomNav('meme')}
  `;
}

function attachMemeGridHandlers() {
  document.querySelectorAll('[data-open-meme]').forEach((el) => {
    el.onclick = async () => {
      const id = el.getAttribute('data-open-meme');
      if (MEME_SELECT_MODE) {
        if (MEME_SELECTED.has(id)) MEME_SELECTED.delete(id); else MEME_SELECTED.add(id);
        render();
      } else if (MEME_SHOWING_DUPLICATES) {
        // Same fast-triage tap-to-delete flow as the Images duplicates tab.
        const deletedRec = ALL_REACTIONS.find((r) => r.id === id);
        const memeDupGroup = (MEME_DUP_GROUPS || []).find((g) => g.some((r) => r.id === id));
        if (deletedRec && memeDupGroup) {
          const survivorMemeUrls = memeDupGroup.filter((r) => r.id !== id).map((r) => r.dataUrl);
          await transferDuplicateTagsOnDelete(deletedRec.dataUrl, survivorMemeUrls, id);
          await transferEntryAttachmentOnDuplicateDelete(deletedRec.dataUrl, survivorMemeUrls);
        }
        await deleteReaction(id);
        if (MEME_DUP_GROUPS) {
          MEME_DUP_GROUPS = MEME_DUP_GROUPS
            .map((g) => g.filter((r) => r.id !== id))
            .filter((g) => g.length > 1);
        }
        // A reaction can also show up in the Images tab's own duplicate
        // scan (via img.reactionId) — drop it from there too.
        if (IMAGE_DUP_GROUPS) IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS.filter((g) => !g.some((img) => img.reactionId === id));
        showToast('Deleted');
        render();
      } else {
        openMemeEditModal(id);
      }
    };
  });
  document.querySelectorAll('[data-meme-tab]').forEach((el) => {
    el.onclick = () => { MEME_SHOWING_DUPLICATES = el.getAttribute('data-meme-tab') === 'duplicates'; render(); };
  });
  const untaggedOnlyBtn = document.querySelector('[data-meme-untagged-only]');
  if (untaggedOnlyBtn) untaggedOnlyBtn.onclick = () => { MEME_STATE.untaggedOnly = !MEME_STATE.untaggedOnly; render(); };
  const scanMemeDupBtn = document.querySelector('[data-scan-meme-duplicates]');
  if (scanMemeDupBtn) scanMemeDupBtn.onclick = () => scanForMemeDuplicates();
  const resetDismissedMemeDupsBtn = document.querySelector('[data-reset-dismissed-meme-dups]');
  if (resetDismissedMemeDupsBtn) resetDismissedMemeDupsBtn.onclick = () => resetDismissedMemeDupGroups();
  document.querySelectorAll('[data-dismiss-meme-dup-group]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); dismissMemeDupGroup(Number(el.getAttribute('data-dismiss-meme-dup-group'))); };
  });
  const toggleMemeSelectBtn = document.querySelector('[data-meme-toggle-select]');
  if (toggleMemeSelectBtn) toggleMemeSelectBtn.onclick = () => { MEME_SELECT_MODE = !MEME_SELECT_MODE; MEME_SELECTED = new Set(); render(); };
  const memeFiltersToggleBtn = document.querySelector('[data-meme-toggle-filters]');
  const memeFiltersToggleRow = memeFiltersToggleBtn ? memeFiltersToggleBtn.closest('.panel-title-row') : null;
  if (memeFiltersToggleRow) {
    memeFiltersToggleRow.style.cursor = 'pointer';
    memeFiltersToggleRow.onclick = () => {
    MEME_FILTERS_COLLAPSED = !MEME_FILTERS_COLLAPSED;
    const el = document.getElementById('meme-filters-collapsible');
    // #311: see images toggle handler above for why this cancel is needed.
    if (el) {
      el.getAnimations().forEach((a) => a.cancel());
      el.classList.toggle('collapsed', MEME_FILTERS_COLLAPSED);
      // #311: on this box specifically (nested inside the sticky .app-header)
      // a freshly-started CSS transition can also come out of the gate stuck
      // -- the transition object exists (playState "running") but its
      // timeline never ticks past localTime 0, so it never visually reaches
      // its target size. If it's still sitting at progress 0 well past when
      // a normal .25s transition would be done, force-cancel so it snaps to
      // the correct resting value instead of staying stuck open forever.
      setTimeout(() => {
        const stuck = el.getAnimations().some((a) => a.effect && a.effect.getComputedTiming().progress === 0);
        if (stuck) el.getAnimations().forEach((a) => a.cancel());
      }, 300);
    }
    };
  }
  const tagSelectedMemesBtn = document.querySelector('[data-meme-tag-selected]');
  if (tagSelectedMemesBtn) tagSelectedMemesBtn.onclick = () => {
    if (MEME_SELECTED.size) openTagSelectedMemesModal(Array.from(MEME_SELECTED));
  };
  const pullSelectedIntoHBtn = document.querySelector('[data-meme-pull-selected-into-h]');
  if (pullSelectedIntoHBtn) pullSelectedIntoHBtn.onclick = () => {
    if (!MEME_SELECTED.size) return;
    const ids = Array.from(MEME_SELECTED);
    ids.forEach((id) => {
      const r = ALL_REACTIONS.find((x) => x.id === id);
      if (r && r.dataUrl) pullImageIntoH(r.dataUrl);
    });
    MEME_SELECT_MODE = false;
    MEME_SELECTED = new Set();
    showToast(`Pulled ${ids.length} reaction${ids.length === 1 ? '' : 's'} into H`);
    render();
  };
  const deleteSelectedMemeBtn = document.querySelector('[data-meme-delete-selected]');
  if (deleteSelectedMemeBtn) deleteSelectedMemeBtn.onclick = async () => {
    if (!MEME_SELECTED.size) return;
    if (!await confirmModal(`Delete ${MEME_SELECTED.size} reaction(s)? This can't be undone.`)) return;
    const ids = Array.from(MEME_SELECTED);
    for (const id of ids) await deleteReaction(id);
    // Same as the single-item delete — drop the deleted ones from whichever
    // duplicate group is currently showing so it updates immediately instead
    // of leaving ghost thumbnails until the next rescan.
    if (MEME_DUP_GROUPS) {
      MEME_DUP_GROUPS = MEME_DUP_GROUPS
        .map((g) => g.filter((r) => !ids.includes(r.id)))
        .filter((g) => g.length > 1);
    }
    if (IMAGE_DUP_GROUPS) IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS.filter((g) => !g.some((img) => ids.includes(img.reactionId)));
    MEME_SELECT_MODE = false;
    MEME_SELECTED = new Set();
    showToast('Deleted');
    render();
  };
}

// Bulk mood tagging for multi-selected Reactions — same gap Images already
// had closed (see tagImagesWithGroup/openTagSelectedImagesModal): before
// this, adding several reactions to a mood at once meant opening each one
// individually. Always adds, never toggles off, same reasoning as Images'
// version — with multiple selected some may already carry the mood.
function tagMemesWithMood(ids, mood) {
  ids.forEach((id) => {
    const r = ALL_REACTIONS.find((x) => x.id === id);
    if (!r) return;
    r.moodTags = r.moodTags || [];
    if (!r.moodTags.includes(mood)) r.moodTags.push(mood);
    saveReaction(r);
  });
}
function openTagSelectedMemesModal(ids) {
  openModal(`
    <h3>Add ${ids.length} reaction${ids.length === 1 ? '' : 's'} to a mood…</h3>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
      ${allMoodOptions().map((m) => `<button class="mood-chip" data-tag-selected-memes-with="${escapeHtml(m.key)}">${m.emoji ? m.emoji + ' ' : ''}${escapeHtml(m.label)}</button>`).join('')}
      <button class="mood-chip" data-tag-selected-memes-new-mood="1">➕ New mood</button>
    </div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>
  `);
  document.querySelectorAll('[data-tag-selected-memes-with]').forEach((el) => {
    el.onclick = () => {
      const mood = el.getAttribute('data-tag-selected-memes-with');
      tagMemesWithMood(ids, mood);
      closeModal();
      MEME_SELECT_MODE = false;
      MEME_SELECTED = new Set();
      showToast(`Added ${ids.length} reaction${ids.length === 1 ? '' : 's'} to "${mood}"`);
      render();
    };
  });
  const newMoodBtn = document.querySelector('[data-tag-selected-memes-new-mood]');
  if (newMoodBtn) newMoodBtn.onclick = () => {
    const key = addCustomMood(prompt('Name this new mood group (e.g. "creepy", "cute"):'));
    if (!key) return;
    tagMemesWithMood(ids, key);
    closeModal();
    MEME_SELECT_MODE = false;
    MEME_SELECTED = new Set();
    showToast(`Added ${ids.length} reaction${ids.length === 1 ? '' : 's'} to "${key}"`);
    render();
  };
}

function openMemeEditModal(id) {
  const r = ALL_REACTIONS.find((x) => x.id === id);
  if (!r) return;
  const { prev, next } = mediaModalNavNeighbors(MEME_NAV_LIST, id);
  openModal(`
    <div class="modal-close-corner-wrap">
      <button class="modal-close-x" data-close-modal="1" title="Close">✕</button>
      <h3>Edit reaction</h3>
    <div class="modal-media-nav" id="modal-media-nav" style="margin-bottom:10px;">
      ${mediaModalNavArrowsHtml('meme', prev, next)}
      ${r.dataUrl
        ? (isVideoUrl(r.dataUrl)
            ? `<video src="${r.dataUrl}" autoplay loop muted controls playsinline style="width:100%;max-height:65vh;object-fit:contain;border-radius:10px;background:#000;"></video>`
            : `<img src="${r.dataUrl}" alt="" style="width:100%;max-height:65vh;object-fit:contain;border-radius:10px;background:#000;">`)
        : `<div class="cover-placeholder" style="height:180px;">⏳ Still downloading from Drive…</div>`}
    </div>
    <div class="field-row">
      <label>Mood ${!(r.moodTags || []).length ? '<span style="color:var(--red-flag);">— pick at least one</span>' : ''}</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
        ${allMoodOptions().map((m) => `<button class="mood-chip ${(r.moodTags || []).includes(m.key) ? 'active' : ''}" data-meme-toggle-mood="${escapeHtml(m.key)}" data-meme-id="${r.id}">${m.emoji ? m.emoji + ' ' : ''}${escapeHtml(m.label)}</button>`).join('')}
        <button class="mood-chip" data-meme-add-mood-for="${r.id}">➕ New mood</button>
      </div>
    </div>
    ${r.dataUrl ? `
    <div class="field-row">
      <label>Also in</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
        ${mediaToggleButtonsHtml(r.dataUrl, true, isDataUrlInH(r.dataUrl), false, { type: 'meme', id: r.id })}
      </div>
    </div>
    ` : ''}
      <div class="modal-actions">
        <button class="btn-ghost" data-delete-meme="${r.id}">🗑️ Delete</button>
        ${isCroppableDataUrl(r.dataUrl) ? `<button class="btn-ghost" data-crop-meme="${r.id}">✂️ Crop</button>` : ''}
        ${r.dataUrl ? `<button class="btn-ghost" data-save-image="${escapeHtml(r.dataUrl)}">⬇️ Save</button>` : ''}
        <button class="btn-primary" data-close-modal="1">Done</button>
      </div>
    </div>
  `, { centered: true });
  wireModalSwipeNav(prev ? () => openMemeEditModal(prev) : null, next ? () => openMemeEditModal(next) : null);
}

// Simple drag-to-move, drag-corner-to-resize crop box over the reaction
// image — no external cropping library, just Pointer Events + canvas.
// Static images only (see the Crop button's animated-file check above):
// cropping via canvas would flatten a GIF/WebP to its first frame, which
// would silently kill the animation, so the button never appears for those.
// Generic crop stage, shared by Images/Reactions/H — used to only live here
// keyed to a single reaction id. `onSave(newDataUrl)` gets called once the
// user hits Save; each gallery supplies its own logic for where the cropped
// result needs to land (a reaction record, an entry's photo field, a
// standalone H upload, or all of the above at once for a shared image).
function openCropModal(dataUrl, onSave, title) {
  if (!dataUrl) return;
  openModal(`
    <div class="modal-close-corner-wrap">
      <button class="modal-close-x" data-close-modal="1" title="Close">✕</button>
      <h3>${escapeHtml(title || 'Crop image')}</h3>
      <div class="crop-stage" id="crop-stage">
        <img src="${dataUrl}" id="crop-img" alt="" draggable="false">
        <div class="crop-box" id="crop-box">
          <div class="crop-handle" id="crop-handle-br"></div>
        </div>
      </div>
      <p style="font-size:11px;color:var(--text-dim);margin-top:8px;">Drag the box to move it, drag the corner dot to resize, then Save.</p>
      <div class="modal-actions">
        <button class="btn-ghost" data-close-modal="1">Cancel</button>
        <button class="btn-primary" id="crop-save-btn">✂️ Save Crop</button>
      </div>
    </div>
  `, { centered: true });
  wireCropStage();
  const saveBtn = document.getElementById('crop-save-btn');
  if (saveBtn) saveBtn.onclick = async () => {
    const newDataUrl = computeCroppedDataUrl();
    if (!newDataUrl) return;
    saveBtn.disabled = true;
    await onSave(newDataUrl);
  };
}

function computeCroppedDataUrl() {
  const img = document.getElementById('crop-img');
  const box = document.getElementById('crop-box');
  if (!img || !box || !box._imgOffset) return null;
  const off = box._imgOffset;
  const scaleX = img.naturalWidth / off.w;
  const scaleY = img.naturalHeight / off.h;
  const boxLeft = parseFloat(box.style.left) - off.left;
  const boxTop = parseFloat(box.style.top) - off.top;
  const boxW = parseFloat(box.style.width);
  const boxH = parseFloat(box.style.height);
  const sx = boxLeft * scaleX, sy = boxTop * scaleY, sw = boxW * scaleX, sh = boxH * scaleY;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw));
  canvas.height = Math.max(1, Math.round(sh));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.9);
}

// Cropping changes the image's bytes, which changes its imageKey() hash —
// every per-image tag/note/H-membership map is keyed by that hash, so
// without this they'd silently orphan onto the old (now-gone) key the
// moment a crop saves. Carries them over to the new key instead.
function migrateImageKeyMetadata(oldDataUrl, newDataUrl) {
  const oldKey = imageKey(oldDataUrl);
  const newKey = imageKey(newDataUrl);
  if (oldKey === newKey) return;
  if (IMAGE_TAG_MAP[oldKey]) { IMAGE_TAG_MAP[newKey] = IMAGE_TAG_MAP[oldKey]; delete IMAGE_TAG_MAP[oldKey]; persistImageTagMap(newKey); }
  if (H_TAG_MAP[oldKey]) { H_TAG_MAP[newKey] = H_TAG_MAP[oldKey]; delete H_TAG_MAP[oldKey]; persistHTagMap(newKey); }
  if (H_NOTE_MAP[oldKey]) { H_NOTE_MAP[newKey] = H_NOTE_MAP[oldKey]; delete H_NOTE_MAP[oldKey]; persistHNoteMap(newKey); }
  if (H_IMAGE_KEYS.has(oldKey)) { H_IMAGE_KEYS.delete(oldKey); H_IMAGE_KEYS.add(newKey); persistHImageKeys(); }
}

// A photo can live as a copy in up to three places at once — an entry's
// semi/uke photo or a screencap, a Reactions record, and a standalone NSFW
// upload. Cropping used to only ever update wherever the crop was actually
// opened from (and Reactions-side crops didn't even try to reach entries at
// all), so the other copies silently kept showing the pre-crop image.
// Called after every crop save to bring every sibling copy in line.
//
// Matching is exact-dataUrl first (fast, zero false-positive risk), since
// that's still true immediately after "use elsewhere in this gallery" links
// two copies. If that finds nothing, we fall back to a tight perceptual-hash
// match (Hamming distance ≤2 — well under the ≤6 threshold Possible
// Duplicates uses) because two copies of "the same" picture often aren't
// byte-identical: each gallery uploads/re-encodes its own copy to Drive
// independently, so raw bytes can drift apart over time even though it's
// visually the same photo. The tight threshold keeps this fallback from
// ever touching an unrelated, merely-similar-looking image.
async function propagateCropEverywhere(oldDataUrl, newDataUrl, opts) {
  const skipReactionId = (opts && opts.skipReactionId) || null;
  const skipHId = (opts && opts.skipHId) || null;

  async function reuploadEntryField(entryId, field, idx) {
    const label = field === 'screencap' ? `${entryId}-screencap-${Date.now()}-${idx}` : `${entryId}-${field}-photo`;
    tryUploadImageToDrive(newDataUrl, `${label}.jpg`).then((fileId) => {
      if (!fileId) return;
      const fresh = ALL_ENTRIES.find((x) => x.id === entryId);
      if (!fresh) return;
      if (field === 'semi' && fresh.semi && fresh.semi.photo === newDataUrl) { fresh.semi.photoDriveId = fileId; saveEntry(fresh); }
      else if (field === 'uke' && fresh.uke && fresh.uke.photo === newDataUrl) { fresh.uke.photoDriveId = fileId; saveEntry(fresh); }
      else if (field === 'screencap' && fresh.screencapDriveIds && fresh.screencaps && fresh.screencaps[idx] === newDataUrl) { fresh.screencapDriveIds[idx] = fileId; saveEntry(fresh); }
    });
  }

  let entryChanged = false;
  for (const e of ALL_ENTRIES) {
    let changed = false;
    if (e.semi && e.semi.photo === oldDataUrl) {
      e.semi.photo = newDataUrl; e.semi.photoDriveId = null; changed = true;
      reuploadEntryField(e.id, 'semi', null);
    }
    if (e.uke && e.uke.photo === oldDataUrl) {
      e.uke.photo = newDataUrl; e.uke.photoDriveId = null; changed = true;
      reuploadEntryField(e.id, 'uke', null);
    }
    if (e.screencaps && e.screencaps.includes(oldDataUrl)) {
      const idx = e.screencaps.indexOf(oldDataUrl);
      e.screencaps[idx] = newDataUrl;
      if (e.screencapDriveIds && e.screencapDriveIds[idx]) e.screencapDriveIds[idx] = null;
      changed = true;
      reuploadEntryField(e.id, 'screencap', idx);
    }
    if (changed) { entryChanged = true; await saveEntry(e); }
  }

  let reactionChanged = false;
  for (const r of ALL_REACTIONS) {
    if (r.id === skipReactionId || r.dataUrl !== oldDataUrl) continue;
    r.dataUrl = newDataUrl;
    r.hash = await hashDataUrl(newDataUrl);
    r.driveId = null;
    await saveReaction(r);
    tryUploadImageToDrive(newDataUrl, `reaction-${r.id}.jpg`, 'reaction').then((fileId) => {
      if (!fileId) return;
      const fresh = ALL_REACTIONS.find((x) => x.id === r.id);
      if (fresh && fresh.dataUrl === newDataUrl) { fresh.driveId = fileId; saveReaction(fresh); }
    });
    reactionChanged = true;
  }

  let hChanged = false;
  for (const hi of ALL_H_IMAGES) {
    if (hi.id === skipHId || hi.dataUrl !== oldDataUrl) continue;
    const fresh0 = ALL_H_IMAGES.find((x) => x.id === hi.id);
    if (!fresh0) continue;
    fresh0.dataUrl = newDataUrl;
    fresh0.hash = await hashDataUrl(newDataUrl);
    fresh0.driveId = null;
    await saveHImage(fresh0);
    tryUploadImageToDrive(newDataUrl, `h-${fresh0.id}.jpg`, 'h').then((fileId) => {
      if (!fileId) return;
      const f2 = ALL_H_IMAGES.find((x) => x.id === fresh0.id);
      if (f2 && f2.dataUrl === newDataUrl) { f2.driveId = fileId; saveHImage(f2); }
    });
    hChanged = true;
  }

  // Exact match found nothing anywhere else — fall back to visual similarity
  // in case a sibling copy exists but has already drifted to different bytes.
  if (!entryChanged && !reactionChanged && !hChanged) {
    const targetHash = await perceptualHash(oldDataUrl);
    if (targetHash) {
      for (const e of ALL_ENTRIES) {
        let changed = false;
        if (e.semi && e.semi.photo && e.semi.photo !== newDataUrl) {
          const h = await perceptualHash(e.semi.photo);
          if (hammingDistance(targetHash, h) <= 2) { e.semi.photo = newDataUrl; e.semi.photoDriveId = null; changed = true; reuploadEntryField(e.id, 'semi', null); }
        }
        if (e.uke && e.uke.photo && e.uke.photo !== newDataUrl) {
          const h = await perceptualHash(e.uke.photo);
          if (hammingDistance(targetHash, h) <= 2) { e.uke.photo = newDataUrl; e.uke.photoDriveId = null; changed = true; reuploadEntryField(e.id, 'uke', null); }
        }
        if (e.screencaps) {
          for (let i = 0; i < e.screencaps.length; i++) {
            if (e.screencaps[i] === newDataUrl) continue;
            const h = await perceptualHash(e.screencaps[i]);
            if (hammingDistance(targetHash, h) <= 2) {
              e.screencaps[i] = newDataUrl;
              if (e.screencapDriveIds && e.screencapDriveIds[i]) e.screencapDriveIds[i] = null;
              changed = true;
              reuploadEntryField(e.id, 'screencap', i);
            }
          }
        }
        if (changed) await saveEntry(e);
      }
      for (const r of ALL_REACTIONS) {
        if (r.id === skipReactionId || !r.dataUrl || r.dataUrl === newDataUrl) continue;
        const h = await perceptualHash(r.dataUrl);
        if (hammingDistance(targetHash, h) <= 2) {
          r.dataUrl = newDataUrl; r.hash = await hashDataUrl(newDataUrl); r.driveId = null;
          await saveReaction(r);
          tryUploadImageToDrive(newDataUrl, `reaction-${r.id}.jpg`, 'reaction').then((fileId) => {
            if (!fileId) return;
            const fresh = ALL_REACTIONS.find((x) => x.id === r.id);
            if (fresh && fresh.dataUrl === newDataUrl) { fresh.driveId = fileId; saveReaction(fresh); }
          });
        }
      }
      for (const hi of ALL_H_IMAGES) {
        if (hi.id === skipHId || !hi.dataUrl || hi.dataUrl === newDataUrl) continue;
        const h = await perceptualHash(hi.dataUrl);
        if (hammingDistance(targetHash, h) <= 2) {
          const fresh = ALL_H_IMAGES.find((x) => x.id === hi.id);
          if (fresh) {
            fresh.dataUrl = newDataUrl; fresh.hash = await hashDataUrl(newDataUrl); fresh.driveId = null;
            await saveHImage(fresh);
            tryUploadImageToDrive(newDataUrl, `h-${fresh.id}.jpg`, 'h').then((fileId) => {
              if (!fileId) return;
              const f2 = ALL_H_IMAGES.find((x) => x.id === fresh.id);
              if (f2 && f2.dataUrl === newDataUrl) { f2.driveId = fileId; saveHImage(f2); }
            });
          }
        }
      }
    }
  }

  migrateImageKeyMetadata(oldDataUrl, newDataUrl);
}

function openCropReactionModal(id) {
  const r = ALL_REACTIONS.find((x) => x.id === id);
  if (!r || !r.dataUrl) return;
  openCropModal(r.dataUrl, async (newDataUrl) => {
    const fresh = ALL_REACTIONS.find((x) => x.id === id);
    if (!fresh) return;
    const oldDataUrl = fresh.dataUrl;
    fresh.dataUrl = newDataUrl;
    fresh.hash = await hashDataUrl(newDataUrl);
    fresh.driveId = null;
    await saveReaction(fresh);
    await propagateCropEverywhere(oldDataUrl, newDataUrl, { skipReactionId: id });
    showToast('Cropped!');
    // The masonry grid behind this modal was rendered with the OLD dataUrl
    // baked into its <img src>— closing/reopening the modal alone doesn't
    // touch it, so the gallery kept showing the pre-crop image until
    // something else forced a full re-render. Re-render before reopening.
    render();
    closeModal();
    openMemeEditModal(id);
    tryUploadImageToDrive(newDataUrl, `reaction-${fresh.id}.jpg`, 'reaction').then((fileId) => {
      if (!fileId) return;
      const f2 = ALL_REACTIONS.find((x) => x.id === id);
      if (!f2) return;
      f2.driveId = fileId;
      saveReaction(f2);
    });
  }, 'Crop reaction');
}

// Images-tab crop: the same dataUrl can live on an entry's semi/uke photo
// and/or its screencaps, and (since the direct-upload fix) may ALSO be a
// standalone reaction or NSFW upload — propagateCropEverywhere() updates
// every place it's found so nothing goes out of sync with a stale,
// uncropped copy.
async function openCropImageModal(dataUrl) {
  openCropModal(dataUrl, async (newDataUrl) => {
    await propagateCropEverywhere(dataUrl, newDataUrl, {});
    showToast('Cropped!');
    render();
    closeModal();
    openImageAttachmentsModal(newDataUrl);
  }, 'Crop image');
}

// H-tab crop: a standalone H upload has its own record to update; an
// entry-sourced H image (just flagged via H_IMAGE_KEYS, no copy of its own)
// gets updated the same way an Images-tab crop would. Either way,
// propagateCropEverywhere() also reaches any sibling Reactions/Images copy.
async function openCropHModal(dataUrl) {
  const upload = ALL_H_IMAGES.find((h) => h.dataUrl === dataUrl);
  openCropModal(dataUrl, async (newDataUrl) => {
    if (upload) {
      const fresh = ALL_H_IMAGES.find((h) => h.id === upload.id);
      if (fresh) {
        fresh.dataUrl = newDataUrl;
        fresh.hash = await hashDataUrl(newDataUrl);
        fresh.driveId = null;
        await saveHImage(fresh);
        tryUploadImageToDrive(newDataUrl, `h-${fresh.id}.jpg`, 'h').then((fileId) => {
          if (!fileId) return;
          const f2 = ALL_H_IMAGES.find((h) => h.id === fresh.id);
          if (f2) { f2.driveId = fileId; saveHImage(f2); }
        });
      }
      await propagateCropEverywhere(dataUrl, newDataUrl, { skipHId: upload.id });
    } else {
      await propagateCropEverywhere(dataUrl, newDataUrl, {});
    }
    showToast('Cropped!');
    render();
    closeModal();
    openHImageModal(newDataUrl);
  }, 'Crop H image');
}

function wireCropStage() {
  const stage = document.getElementById('crop-stage');
  const img = document.getElementById('crop-img');
  const box = document.getElementById('crop-box');
  const handle = document.getElementById('crop-handle-br');
  if (!stage || !img || !box || !handle) return;

  function initBox() {
    const stageRect = stage.getBoundingClientRect();
    const imgRect = img.getBoundingClientRect();
    const left = imgRect.left - stageRect.left;
    const top = imgRect.top - stageRect.top;
    const iw = imgRect.width, ih = imgRect.height;
    box._imgOffset = { left, top, w: iw, h: ih };
    box.style.left = (left + iw * 0.1) + 'px';
    box.style.top = (top + ih * 0.1) + 'px';
    box.style.width = (iw * 0.8) + 'px';
    box.style.height = (ih * 0.8) + 'px';
  }
  if (img.complete && img.naturalWidth) initBox(); else img.onload = initBox;

  function clampBox() {
    const off = box._imgOffset;
    if (!off) return;
    let left = parseFloat(box.style.left), top = parseFloat(box.style.top);
    let w = parseFloat(box.style.width), h = parseFloat(box.style.height);
    w = Math.max(24, Math.min(w, off.w));
    h = Math.max(24, Math.min(h, off.h));
    left = Math.max(off.left, Math.min(left, off.left + off.w - w));
    top = Math.max(off.top, Math.min(top, off.top + off.h - h));
    box.style.left = left + 'px'; box.style.top = top + 'px';
    box.style.width = w + 'px'; box.style.height = h + 'px';
  }

  let dragMode = null;
  let start = null;
  box.onpointerdown = (ev) => {
    if (ev.target === handle) return;
    dragMode = 'move';
    start = { x: ev.clientX, y: ev.clientY, left: parseFloat(box.style.left), top: parseFloat(box.style.top) };
    box.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  };
  handle.onpointerdown = (ev) => {
    dragMode = 'resize';
    start = { x: ev.clientX, y: ev.clientY, w: parseFloat(box.style.width), h: parseFloat(box.style.height) };
    handle.setPointerCapture(ev.pointerId);
    ev.stopPropagation();
    ev.preventDefault();
  };
  function onMove(ev) {
    if (!dragMode) return;
    const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
    if (dragMode === 'move') {
      box.style.left = (start.left + dx) + 'px';
      box.style.top = (start.top + dy) + 'px';
    } else if (dragMode === 'resize') {
      box.style.width = (start.w + dx) + 'px';
      box.style.height = (start.h + dy) + 'px';
    }
    clampBox();
  }
  box.onpointermove = onMove;
  handle.onpointermove = onMove;
  function endDrag() { dragMode = null; }
  box.onpointerup = endDrag;
  handle.onpointerup = endDrag;
  box.onpointercancel = endDrag;
  handle.onpointercancel = endDrag;
}

// Uploads into the standalone meme/reaction library (bottom-nav "Reactions").
// These are never attached to a specific journal entry — just organized by
// mood tag and searched by caption/keywords, Giphy-style.
// Flags an outlier upload before we even try to process it — mainly aimed
// at large animated GIFs, since those skip the usual canvas compression
// (see isAnimated below) and could otherwise silently bloat IndexedDB/Drive
// or blow past Firestore's 1MiB doc cap with no explanation to the user.
const MAX_REACTION_FILE_BYTES = 20 * 1024 * 1024; // 20MB
function showOversizedFilesModal(oversizedFiles) {
  const items = oversizedFiles.map((file) => {
    const url = URL.createObjectURL(file);
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    const preview = file.type.startsWith('video/')
      ? `<video src="${url}" autoplay loop muted controls style="width:100%;max-height:220px;object-fit:contain;border-radius:10px;background:#000;margin-bottom:6px;"></video>`
      : `<img src="${url}" alt="" style="width:100%;max-height:220px;object-fit:contain;border-radius:10px;background:#000;margin-bottom:6px;">`;
    return `<div style="margin-bottom:12px;">${preview}<div style="font-size:13px;">${escapeHtml(file.name)} — ${mb}MB</div></div>`;
  }).join('');
  openModal(`
    <div class="modal-close-corner-wrap">
      <button class="modal-close-x" data-close-modal="1" title="Close">✕</button>
      <h3>File${oversizedFiles.length === 1 ? '' : 's'} too large</h3>
      <p style="color:var(--text-dim);font-size:13px;">${oversizedFiles.length === 1 ? "This file wasn't" : "These weren't"} uploaded — anything over 20MB is too large to save reliably. Try a smaller or compressed version.</p>
      ${items}
      <div class="modal-actions"><button class="btn-primary" data-close-modal="1">OK</button></div>
    </div>
  `);
}
// `source` records which gallery an upload came in through — 'images' (the
// Images tab's own upload, or an entry's reaction picker) vs 'reactions' (the
// standalone Reactions/mood library). This is what lets allAppImages() tell
// the two apart: only 'images'-sourced standalone reactions belong in the
// Images gallery's Unattached pool, while true Reactions-tab uploads (meant
// to live purely by mood tag) stay out of it. Records saved before this
// distinction existed have no `source` at all — those default to 'images' in
// allAppImages() so nothing already visible there disappears retroactively.
async function addReactionFiles(fileList, source = 'images') {
  const added = [];
  const oversized = [];
  const failedFiles299 = [];
  for (const file of fileList) {
    if (file.size > MAX_REACTION_FILE_BYTES) { oversized.push(file); continue; }
    // GIFs (and animated WebP) lose their animation the moment they get
    // redrawn onto a <canvas> and re-encoded — fileToCompressedDataUrl()
    // does exactly that, which is why every reaction used to end up a
    // static single frame. Keep the original bytes untouched for anything
    // animated so the <img> tag can autoplay it natively, both in the
    // gallery grid and in the single-reaction edit view; only flatten/
    // downscale the normal static-image case.
    const isAnimated = file.type === 'image/gif' || file.type === 'image/webp';
    // Video clips get the same "leave the original bytes alone" treatment as
    // animated GIF/WebP — canvas re-encoding only makes sense for a static
    // image, and would silently mangle a video into a single frame.
    const isVideo = file.type.startsWith('video/');
    let dataUrl;
    try {
      dataUrl = (isAnimated || isVideo) ? await fileToDataUrl(file) : await fileToCompressedDataUrl(file, 800);
    } catch (err) {
      failedFiles299.push(file.name);
      continue;
    }
    // Used to block here with a confirm() popup on a possible-duplicate
    // hash match — per her request, uploads always go through now instead;
    // the Possible Duplicates scan (scanForMemeDuplicates/etc.) is the
    // dedicated place to find and clean up real dupes after the fact.
    const hash = await hashDataUrl(dataUrl);
    const reaction = { id: uid('reaction'), dataUrl, hash, moodTags: [], note: '', source, createdAt: new Date().toISOString() };
    await saveReaction(reaction);
    added.push(reaction);
    const ext = isVideo ? (file.type.split('/')[1] || 'mp4') : (isAnimated ? (file.type === 'image/gif' ? 'gif' : 'webp') : 'jpg');
    tryUploadImageToDrive(dataUrl, `reaction-${reaction.id}.${ext}`, 'reaction').then((fileId) => {
      if (!fileId) return;
      const fresh = ALL_REACTIONS.find((r) => r.id === reaction.id);
      if (!fresh) return;
      fresh.driveId = fileId;
      saveReaction(fresh);
    });
  }
  if (oversized.length) showOversizedFilesModal(oversized);
  if (failedFiles299.length) showToast(`Couldn't read ${failedFiles299.join(', ')} — try saving as JPG or PNG and re-uploading.`);
  return added;
}

function openReactionPickerModal(entryId) {
  const items = ALL_REACTIONS.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  openModal(`
    <h3>🖼️ Add from Images</h3>
    <p style="font-size:12px;color:var(--text-dim);">Tap to select, then Add. Or upload a brand-new one straight into this entry.</p>
    <label class="upload-btn" style="margin-bottom:10px;">📎 Upload new<input type="file" accept="image/*,video/*" multiple id="reaction-picker-upload"></label>
    <div class="reaction-picker-grid" id="reaction-picker-grid">
      ${items.length ? items.map((r) => `<div class="reaction-thumb pickable" data-pick-reaction="${r.id}">${isVideoUrl(r.dataUrl) ? `<video src="${r.dataUrl}" autoplay loop muted playsinline></video>` : `<img src="${r.dataUrl}" alt="">`}</div>`).join('') : '<div class="empty-state">No images saved yet — upload one above.</div>'}
    </div>
    <div class="modal-actions">
      <button class="btn-ghost" data-close-modal="1">Cancel</button>
      <button class="btn-primary" data-add-picked-reactions="${entryId}">Add Selected</button>
    </div>
  `);
  const grid = document.getElementById('reaction-picker-grid');
  const selected = new Set();
  if (grid) {
    grid.querySelectorAll('[data-pick-reaction]').forEach((el) => {
      el.onclick = () => {
        const id = el.getAttribute('data-pick-reaction');
        if (selected.has(id)) { selected.delete(id); el.classList.remove('selected'); }
        else { selected.add(id); el.classList.add('selected'); }
      };
    });
  }
  const uploadInput = document.getElementById('reaction-picker-upload');
  if (uploadInput) uploadInput.onchange = async () => {
    if (!uploadInput.files.length) return;
    // Bug fix: this used to fall through to addReactionFiles' default
    // source ('images'), which is wrong here — this upload happens inside
    // the Reactions picker, not the Images tab. An 'images'-sourced record
    // stays permanently miscategorized into Images > Unattached unless she
    // happens to click "Add Selected" for it (which attaches it to the
    // entry and only then removes it from that bucket). Tagging it
    // 'reactions' up front, same as every other path into this pool, keeps
    // it out of Images entirely unless/until it's actually attached.
    const added = await addReactionFiles(uploadInput.files, 'reactions');
    added.forEach((r) => selected.add(r.id));
    openReactionPickerModal(entryId); // re-render with the new uploads visible
    added.forEach((r) => {
      const el = document.querySelector(`[data-pick-reaction="${r.id}"]`);
      if (el) el.classList.add('selected');
    });
  };
  const addBtn = document.querySelector('[data-add-picked-reactions]');
  if (addBtn) addBtn.onclick = async () => {
    const e = getEntry(entryId);
    e.screencaps = e.screencaps || [];
    selected.forEach((id) => {
      const r = ALL_REACTIONS.find((x) => x.id === id);
      if (r) e.screencaps.push(r.dataUrl);
    });
    await saveEntry(e);
    closeModal();
    showToast(`Added ${selected.size} image${selected.size === 1 ? '' : 's'}`);
    render();
  };
}

/* ---------------------------------------------------------------------- */
/* H / HENTAI LIBRARY (bottom-nav "H")                                    */
/* A separate, standalone gallery for NSFW/hentai images, kept out of the  */
/* normal Images tab entirely. Populated two ways, per her spec: (1)       */
/* "pulling" an existing entry-sourced image in (flags it via H_IMAGE_KEYS */
/* — same imageKey() lookup technique as the Images tab's own group tags — */
/* without duplicating the underlying image data), or (2) uploading        */
/* straight into this tab (a genuinely standalone image, stored in its own */
/* ALL_H_IMAGES collection, mirroring ALL_REACTIONS/STORE_REACTIONS end to */
/* end: its own IndexedDB store, Drive subfolder, and Firestore            */
/* subcollection + live listener). Set up like the Images tab throughout — */
/* masonry gallery, groups, select mode, an edit/attachments modal.        */
/* ---------------------------------------------------------------------- */

async function loadAllHImages() {
  ALL_H_IMAGES = await idbGetAll(STORE_H_IMAGES);
}
function findHImageByHash(hash) {
  return ALL_H_IMAGES.find((h) => h.hash === hash);
}
async function saveHImage(hImage) {
  hImage.updatedAt = new Date().toISOString();
  await idbPut(STORE_H_IMAGES, hImage);
  const idx = ALL_H_IMAGES.findIndex((h) => h.id === hImage.id);
  if (idx > -1) ALL_H_IMAGES[idx] = hImage; else ALL_H_IMAGES.push(hImage);
  pushHImageToFirestore(hImage);
}
// One-time repair for the downloadFromDrive bug (see the comment on that
// function): before the fix, a Drive file that 404'd (most likely an H
// upload orphaned by the still-pending account migration, see task
// "Migrate existing data to new Google-auth account") got its JSON error
// body base64-encoded and saved as a "successful" dataUrl — permanently,
// since a truthy dataUrl meant hydrateMissingHImages() never retried it.
// That's what made 21 NSFW uploads render as blank/broken tiles while
// still counting as "untagged" (they have *a* dataUrl, just not a real
// image). Clearing it back to null here lets them fall back into the
// normal pending-hydration path — where they'll either recover once Drive
// is reconnected and the file is found, or stay a clearly-pending "⏳"
// placeholder instead of a silent miscount.
async function repairCorruptedHDataUrls() {
  const marker = 'data:application/json;base64,';
  const bad = ALL_H_IMAGES.filter((h) => h.dataUrl && h.dataUrl.indexOf(marker) === 0);
  if (!bad.length) return;
  for (const h of bad) {
    h.dataUrl = null;
    await saveHImage(h);
  }
  console.warn(`Repaired ${bad.length} NSFW image(s) with a corrupted (failed-download) dataUrl.`);
  if (STATE.view === 'h') render();
}
async function deleteHImage(id) {
  const h = ALL_H_IMAGES.find((x) => x.id === id);
  await idbDelete(STORE_H_IMAGES, id);
  ALL_H_IMAGES = ALL_H_IMAGES.filter((x) => x.id !== id);
  deleteHImageFromFirestore(id);
  if (h && h.driveId) deleteFromDrive(h.driveId);
}
function userHImagesCol() {
  if (!CURRENT_USER) return null;
  return fbStore.collection('users').doc(CURRENT_USER.uid).collection('hImages');
}
function hImageSafeForFirestore(h) {
  return (h.driveId && h.dataUrl) ? { ...h, dataUrl: null } : h;
}
function pushHImageToFirestore(hImage) {
  const col = userHImagesCol();
  if (!col) return;
  const safe = hImageSafeForFirestore(hImage);
  const json = JSON.stringify(safe);
  if (json.length > 900 * 1024) {
    console.error('H image too large to sync to Firestore (kept locally on this device only).');
    showToast('That H image is too big to back up to the cloud — kept on this device only.');
    return;
  }
  col.doc(hImage.id).set(safe).catch((err) => {
    console.error('H image sync failed:', err);
    showToast("Couldn't back up that H image to the cloud — saved locally, will retry later.");
  });
}
function deleteHImageFromFirestore(id) {
  const col = userHImagesCol();
  if (!col) return;
  col.doc(id).delete().catch((err) => console.error('H image delete sync failed:', err));
}
// Same last-write-wins merge philosophy as syncReactionsWithFirestore.
async function syncHImagesWithFirestore(user) {
  const col = fbStore.collection('users').doc(user.uid).collection('hImages');
  const snap = await col.get({ source: 'server' }).catch(() => col.get());
  if (snap.empty) {
    if (ALL_H_IMAGES.length) {
      const batch = fbStore.batch();
      ALL_H_IMAGES.forEach((h) => {
        const safe = hImageSafeForFirestore(h);
        if (JSON.stringify(safe).length <= 900 * 1024) batch.set(col.doc(h.id), safe);
      });
      await batch.commit();
    }
    return;
  }
  const remote = snap.docs.map((d) => d.data());
  const localById = new Map(ALL_H_IMAGES.map((h) => [h.id, h]));
  const merged = [];
  const toLocal = [];
  const toRemote = [];
  remote.forEach((rh) => {
    const lh = localById.get(rh.id);
    if (!lh) { merged.push(rh); toLocal.push(rh); }
    else {
      const rt = new Date(rh.updatedAt || 0).getTime();
      const lt = new Date(lh.updatedAt || 0).getTime();
      merged.push(rt > lt ? rh : lh);
      if (rt > lt) toLocal.push(rh);
      else if (lt > rt) toRemote.push(lh);
    }
    localById.delete(rh.id);
  });
  localById.forEach((lh) => { merged.push(lh); toRemote.push(lh); });
  if (toLocal.length) await idbBulkPut(STORE_H_IMAGES, toLocal);
  if (toRemote.length) {
    const batch = fbStore.batch();
    let anySkipped = false;
    toRemote.forEach((h) => {
      const safe = hImageSafeForFirestore(h);
      if (JSON.stringify(safe).length <= 900 * 1024) batch.set(col.doc(h.id), safe);
      else anySkipped = true;
    });
    await batch.commit().catch((err) => console.error('H image bulk sync failed:', err));
    if (anySkipped) showToast('Some H images are too large to back up to the cloud — kept on this device only.');
  }
  ALL_H_IMAGES = merged;
  toLocal.forEach((h) => { hydrateDriveHImage(h).catch(() => {}); });
}
function startHImagesFirestoreListener(user) {
  if (H_FIRESTORE_UNSUB) { H_FIRESTORE_UNSUB(); H_FIRESTORE_UNSUB = null; }
  const col = fbStore.collection('users').doc(user.uid).collection('hImages');
  let skippedFirst = false;
  H_FIRESTORE_UNSUB = col.onSnapshot((snap) => {
    if (!skippedFirst) { skippedFirst = true; return; }
    let changed = false;
    snap.docChanges().forEach((change) => {
      const data = change.doc.data();
      if (change.type === 'removed') {
        if (ALL_H_IMAGES.some((h) => h.id === data.id)) {
          ALL_H_IMAGES = ALL_H_IMAGES.filter((h) => h.id !== data.id);
          idbDelete(STORE_H_IMAGES, data.id).catch(() => {});
          changed = true;
        }
        return;
      }
      const idx = ALL_H_IMAGES.findIndex((h) => h.id === data.id);
      const local = idx > -1 ? ALL_H_IMAGES[idx] : null;
      const rt = new Date(data.updatedAt || data.createdAt || 0).getTime();
      const lt = local ? new Date(local.updatedAt || local.createdAt || 0).getTime() : -1;
      if (rt >= lt) {
        const patched = { ...data };
        if (!patched.dataUrl && local && local.dataUrl) patched.dataUrl = local.dataUrl;
        if (idx > -1) ALL_H_IMAGES[idx] = patched; else ALL_H_IMAGES.push(patched);
        idbPut(STORE_H_IMAGES, patched).catch(() => {});
        hydrateDriveHImage(patched).catch(() => {});
        changed = true;
      }
    });
    if (changed && STATE.view === 'h') render();
  }, (err) => console.error('H images listener error:', err));
}
async function hydrateDriveHImage(hImage) {
  if (!hImage || !hImage.driveId || hImage.dataUrl) return;
  try {
    hImage.dataUrl = await downloadFromDrive(hImage.driveId);
    await idbPut(STORE_H_IMAGES, hImage);
    const idx = ALL_H_IMAGES.findIndex((h) => h.id === hImage.id);
    if (idx > -1) ALL_H_IMAGES[idx] = hImage;
    if (STATE.view === 'h') render();
  } catch (err) {
    console.error('H image hydrate failed:', err);
  }
}
// Same retry-path reasoning as hydrateMissingReactions() — catches anything
// still stuck as a "?" placeholder because Drive wasn't reachable the one
// time it would otherwise have hydrated.
let H_IMAGE_HYDRATE_BUSY = false;
async function hydrateMissingHImages() {
  if (H_IMAGE_HYDRATE_BUSY) return;
  const missing = ALL_H_IMAGES.filter((h) => h.driveId && !h.dataUrl);
  if (!missing.length) return;
  if (!driveTokenValid()) { DRIVE_NEEDS_RECONNECT = true; return; }
  H_IMAGE_HYDRATE_BUSY = true;
  let lastRender = 0;
  for (const h of missing) {
    if (!driveTokenValid()) break;
    try {
      h.dataUrl = await downloadFromDrive(h.driveId);
      await idbPut(STORE_H_IMAGES, h);
      const idx = ALL_H_IMAGES.findIndex((x) => x.id === h.id);
      if (idx > -1) ALL_H_IMAGES[idx] = h;
    } catch (err) {
      console.error('H image hydrate failed:', err);
    }
    if (STATE.view === 'h' && Date.now() - lastRender > 400) {
      renderOrDefer();
      lastRender = Date.now();
    }
  }
  H_IMAGE_HYDRATE_BUSY = false;
  if (STATE.view === 'h') renderOrDefer();
}

// Uploads straight into the standalone H library — never attached to any
// journal entry, same "add image(s)" pattern as Reactions/Images.
async function addHImageFiles(fileList) {
  const added = [];
  const oversized = [];
  for (const file of fileList) {
    if (file.size > MAX_REACTION_FILE_BYTES) { oversized.push(file); continue; }
    const isAnimated = file.type === 'image/gif' || file.type === 'image/webp';
    const isVideo = file.type.startsWith('video/');
    const dataUrl = (isAnimated || isVideo) ? await fileToDataUrl(file) : await fileToCompressedDataUrl(file, 900);
    // Used to block here with a confirm() popup on a possible-duplicate
    // hash match — per her request, uploads always go through now instead;
    // the Possible Duplicates (H) scan is the dedicated place to find and
    // clean up real dupes after the fact.
    const hash = await hashDataUrl(dataUrl);
    const hImage = { id: uid('h'), dataUrl, hash, createdAt: new Date().toISOString() };
    await saveHImage(hImage);
    added.push(hImage);
    const ext = isVideo ? (file.type.split('/')[1] || 'mp4') : (isAnimated ? (file.type === 'image/gif' ? 'gif' : 'webp') : 'jpg');
    tryUploadImageToDrive(dataUrl, `h-${hImage.id}.${ext}`, 'h').then((fileId) => {
      if (!fileId) return;
      const fresh = ALL_H_IMAGES.find((x) => x.id === hImage.id);
      if (!fresh) return;
      fresh.driveId = fileId;
      saveHImage(fresh);
    });
  }
  if (oversized.length) showOversizedFilesModal(oversized);
  return added;
}

// Groups, same idea/shape as IMAGE_GROUPS/IMAGE_TAG_MAP but a separate
// namespace — H groups (e.g. "favorites") stay independent of regular
// Images-tab groups.
let H_GROUPS = new Set();
let H_TAG_MAP = {}; // { [imageKey]: string[] group names }
// Per-KEY LWW timestamps, not one whole-map timestamp — same fix and same
// reasoning as IMAGE_TAG_MAP_TS above (a whole-map timestamp let one
// device's tag edit to image A silently overwrite another device's edit to
// unrelated image B, just because it happened to save more recently).
let H_TAG_MAP_TS = {}; // { [imageKey]: ms epoch of last change to that key }
// Same hide/delete lifecycle as the shared Images/Reactions groups above,
// but its own separate copy — H's groups were deliberately kept out of that
// shared set, so hiding/deleting one here has no effect on the other two
// galleries and vice versa.
let H_HIDDEN_GROUP_KEYS = new Set();
let H_DELETED_GROUP_KEYS = new Set();
let H_GROUP_MGR_TAB = 'active'; // 'active' | 'hidden'
function persistHGroups() {
  idbPut(STORE_META, { key: 'hGroups', value: Array.from(H_GROUPS) });
  pushMetaField('hGroups', Array.from(H_GROUPS));
}
function persistHTagMap(touchedKeys) {
  const now = Date.now();
  const keys = touchedKeys ? (Array.isArray(touchedKeys) ? touchedKeys : [touchedKeys]) : Object.keys(H_TAG_MAP);
  keys.forEach((k) => { H_TAG_MAP_TS[k] = now; });
  idbPut(STORE_META, { key: 'hTagMap', value: H_TAG_MAP });
  idbPut(STORE_META, { key: 'hTagMapTs', value: H_TAG_MAP_TS });
  pushMetaFields({ hTagMap: H_TAG_MAP, hTagMapTs: H_TAG_MAP_TS });
}
function isHiddenHGroup(name) {
  return H_HIDDEN_GROUP_KEYS.has(name) || H_DELETED_GROUP_KEYS.has(name);
}
async function setHGroupSoftHidden(name, hidden) {
  if (hidden) H_HIDDEN_GROUP_KEYS.add(name); else H_HIDDEN_GROUP_KEYS.delete(name);
  const arr = Array.from(H_HIDDEN_GROUP_KEYS);
  await idbPut(STORE_META, { key: 'hHiddenGroupKeys', value: arr });
  pushMetaField('hHiddenGroupKeys', arr);
}
async function recordDeletedHGroup(name) {
  H_DELETED_GROUP_KEYS.add(name);
  const arr = Array.from(H_DELETED_GROUP_KEYS);
  await idbPut(STORE_META, { key: 'hDeletedGroupKeys', value: arr });
  pushMetaField('hDeletedGroupKeys', arr);
}
async function restoreDeletedHGroup(name) {
  H_DELETED_GROUP_KEYS.delete(name);
  const arr = Array.from(H_DELETED_GROUP_KEYS);
  await idbPut(STORE_META, { key: 'hDeletedGroupKeys', value: arr });
  pushMetaField('hDeletedGroupKeys', arr);
}
function hGroupUsageCount(key) {
  const urls = new Set();
  Object.keys(H_TAG_MAP).forEach((imgKey) => { if ((H_TAG_MAP[imgKey] || []).includes(key)) urls.add(imgKey); });
  return urls.size;
}
function visibleHGroupList() {
  return Array.from(H_GROUPS).filter((k) => !isHiddenHGroup(k)).sort((a, b) => moodSortKey(a).localeCompare(moodSortKey(b)));
}
function addHGroup(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;
  const deleted = Array.from(H_DELETED_GROUP_KEYS).find((k) => k.toLowerCase() === name.toLowerCase());
  if (deleted) { showToast(`"${deleted}" was deleted — restore it from Manage > Hidden first`); return null; }
  const existing = Array.from(H_GROUPS).find((k) => k.toLowerCase() === name.toLowerCase());
  const key = existing || name;
  if (!existing) { H_GROUPS.add(key); persistHGroups(); }
  return key;
}
function renameHGroup(oldKey, rawNewName) {
  const newName = String(rawNewName || '').trim();
  if (!newName || newName === oldKey) return;
  H_GROUPS.delete(oldKey);
  const mergedInto = Array.from(H_GROUPS).find((k) => k.toLowerCase() === newName.toLowerCase());
  const finalKey = mergedInto || newName;
  if (!mergedInto) H_GROUPS.add(finalKey);
  persistHGroups();
  const touched = [];
  Object.keys(H_TAG_MAP).forEach((k) => {
    if (H_TAG_MAP[k].includes(oldKey)) {
      const tags = new Set(H_TAG_MAP[k].filter((t) => t !== oldKey));
      tags.add(finalKey);
      H_TAG_MAP[k] = Array.from(tags);
      touched.push(k);
    }
  });
  if (touched.length) persistHTagMap(touched);
  if (H_GROUP_FILTER === oldKey) H_GROUP_FILTER = finalKey;
}
function deleteHGroup(key) {
  H_GROUPS.delete(key);
  persistHGroups();
  const touched = [];
  Object.keys(H_TAG_MAP).forEach((k) => {
    if (H_TAG_MAP[k].includes(key)) { H_TAG_MAP[k] = H_TAG_MAP[k].filter((t) => t !== key); touched.push(k); }
  });
  if (touched.length) persistHTagMap(touched);
  recordDeletedHGroup(key);
  if (H_GROUP_FILTER === key) H_GROUP_FILTER = null;
}
function getHTags(dataUrl) {
  return H_TAG_MAP[imageKey(dataUrl)] || [];
}
function toggleHTag(dataUrl, tag) {
  const key = imageKey(dataUrl);
  const tags = new Set(H_TAG_MAP[key] || []);
  if (tags.has(tag)) tags.delete(tag); else tags.add(tag);
  H_TAG_MAP[key] = Array.from(tags);
  persistHTagMap(key);
}
// Free-text caption/keywords per image, same idea as a reaction's `note`
// field (and searched the same way) — kept as a lookup map rather than a
// field on a record, since an H image can be either a standalone upload OR
// a live reference to an entry's photo, and only the map approach works for
// both uniformly (mirrors H_TAG_MAP for the same reason).
let H_NOTE_MAP = {};
// Per-KEY LWW timestamps — same reasoning as H_TAG_MAP_TS/IMAGE_TAG_MAP_TS.
let H_NOTE_MAP_TS = {}; // { [imageKey]: ms epoch of last change to that key }
function persistHNoteMap(touchedKeys) {
  const now = Date.now();
  const keys = touchedKeys ? (Array.isArray(touchedKeys) ? touchedKeys : [touchedKeys]) : Object.keys(H_NOTE_MAP);
  keys.forEach((k) => { H_NOTE_MAP_TS[k] = now; });
  idbPut(STORE_META, { key: 'hNoteMap', value: H_NOTE_MAP });
  idbPut(STORE_META, { key: 'hNoteMapTs', value: H_NOTE_MAP_TS });
  pushMetaFields({ hNoteMap: H_NOTE_MAP, hNoteMapTs: H_NOTE_MAP_TS });
}
function getHNote(dataUrl) {
  return H_NOTE_MAP[imageKey(dataUrl)] || '';
}
function setHNote(dataUrl, note) {
  const key = imageKey(dataUrl);
  H_NOTE_MAP[key] = note;
  persistHNoteMap(key);
}
// Same tag-style row layout as renderSharedGroupManagerModal (Images/
// Reactions) — count, hide toggle, merge, rename, delete — just backed by
// H's own separate H_GROUPS/H_TAG_MAP instead of the shared set.
function renderHGroupManagerModal() {
  const allNames = Array.from(H_GROUPS).sort((a, b) => a.localeCompare(b));
  const activeNames = allNames.filter((k) => !isHiddenHGroup(k));
  const hiddenActiveNames = allNames.filter((k) => H_HIDDEN_GROUP_KEYS.has(k) && !H_DELETED_GROUP_KEYS.has(k));
  const names = H_GROUP_MGR_TAB === 'active' ? activeNames : hiddenActiveNames;
  const rows = H_GROUP_MGR_TAB === 'active'
    ? names.map((name) => `
        <div class="tagmgr-row">
          <div class="tagmgr-click-area" style="cursor:default;">
            <div class="tagmgr-name">${escapeHtml(name)}</div>
            <div class="tagmgr-count">${hGroupUsageCount(name)} item${hGroupUsageCount(name) === 1 ? '' : 's'}</div>
          </div>
          <div class="tagmgr-actions">
            <button class="toggle-switch on" data-hgroupmgr-hide="${escapeHtml(name)}" title="Hide from filters (keeps the data)" role="switch" aria-checked="true"><span class="toggle-knob"></span></button>
            <button class="icon-btn-inline" data-hgroupmgr-merge="${escapeHtml(name)}" title="Merge into another group">🔀</button>
            <button class="icon-btn-inline" data-hgroupmgr-rename="${escapeHtml(name)}" title="Rename this group everywhere">✏️</button>
            <button class="icon-btn-inline" data-hgroupmgr-delete="${escapeHtml(name)}" title="Delete this group everywhere">🗑️</button>
          </div>
        </div>`).join('')
    : names.map((name) => `
        <div class="tagmgr-row">
          <div class="tagmgr-click-area" style="cursor:default;">
            <div class="tagmgr-name">${escapeHtml(name)}</div>
            <div class="tagmgr-count">${hGroupUsageCount(name)} item${hGroupUsageCount(name) === 1 ? '' : 's'}</div>
          </div>
          <div class="tagmgr-actions">
            <button class="toggle-switch" data-hgroupmgr-hide="${escapeHtml(name)}" title="Show in filters again" role="switch" aria-checked="false"><span class="toggle-knob"></span></button>
          </div>
        </div>`).join('');
  const deletedRows = H_GROUP_MGR_TAB === 'hidden' && H_DELETED_GROUP_KEYS.size ? `
    <div class="panel-title" style="margin:16px 0 8px;">Permanently deleted</div>
    <div style="color:var(--text-dim);font-size:12px;margin-bottom:8px;">These had their tag removed from every image — restoring just allows the name to be used again; old images won't get it back.</div>
    ${Array.from(H_DELETED_GROUP_KEYS).sort().map((key) => `
      <div class="tagmgr-row">
        <div class="tagmgr-name" style="flex:1;">${escapeHtml(key)}</div>
        <button class="ref-btn" data-restore-h-group="${escapeHtml(key)}">Allow again</button>
      </div>`).join('')}
  ` : '';
  const tabsHtml = `
    <div class="tagmgr-tabs" style="margin-bottom:8px;">
      <button class="tagmgr-tab ${H_GROUP_MGR_TAB === 'active' ? 'active' : ''}" data-hgroupmgr-tab="active">Active (${activeNames.length})</button>
      <button class="tagmgr-tab ${H_GROUP_MGR_TAB === 'hidden' ? 'active' : ''}" data-hgroupmgr-tab="hidden">Hidden (${hiddenActiveNames.length + H_DELETED_GROUP_KEYS.size})</button>
    </div>`;
  openModal(`
    <h3>Manage groups</h3>
    <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">NSFW's own groups — kept separate from Images/Reactions. Hiding keeps a group's tags intact but off the chip rows; deleting removes it everywhere.</div>
    ${tabsHtml}
    <div style="max-height:400px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
      ${rows || `<div class="empty-state">${H_GROUP_MGR_TAB === 'hidden' ? 'No hidden groups.' : 'No groups yet.'}</div>`}
    </div>
    ${deletedRows}
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Done</button></div>
  `);
}
function openManageHGroupsModal() {
  renderHGroupManagerModal();
}

// Flags/unflags an existing entry-sourced image into H without duplicating
// its data anywhere — see H_IMAGE_KEYS and the allAppImages() filter above.
function persistHImageKeys() {
  idbPut(STORE_META, { key: 'hImageKeys', value: Array.from(H_IMAGE_KEYS) });
  pushMetaField('hImageKeys', Array.from(H_IMAGE_KEYS));
}
function pullImageIntoH(dataUrl) {
  H_IMAGE_KEYS.add(imageKey(dataUrl));
  persistHImageKeys();
}
// Removing an image from H means different things depending on where it
// came from: a standalone upload has no other home, so it's deleted outright;
// an entry-sourced image just gets un-flagged (the entry keeps its photo,
// it's just no longer hidden from the Images tab).
async function removeFromH(dataUrl) {
  const upload = ALL_H_IMAGES.find((h) => h.dataUrl === dataUrl);
  if (upload) {
    await deleteHImage(upload.id);
  } else {
    H_IMAGE_KEYS.delete(imageKey(dataUrl));
    persistHImageKeys();
  }
}

// H-flagged entry-sourced images UNION standalone H uploads, in a shape
// compatible with the same masonry-item rendering used by the Images tab.
function allHImages() {
  const map = new Map();
  ALL_ENTRIES.forEach((e) => {
    if (e.semi && e.semi.photo && H_IMAGE_KEYS.has(imageKey(e.semi.photo))) {
      map.set(e.semi.photo, { dataUrl: e.semi.photo, source: 'entry', createdAt: e.updatedAt || e.createdAt });
    }
    if (e.uke && e.uke.photo && H_IMAGE_KEYS.has(imageKey(e.uke.photo))) {
      map.set(e.uke.photo, { dataUrl: e.uke.photo, source: 'entry', createdAt: e.updatedAt || e.createdAt });
    }
    (e.screencaps || []).forEach((src) => {
      if (H_IMAGE_KEYS.has(imageKey(src))) {
        map.set(src, { dataUrl: src, source: 'entry', createdAt: e.updatedAt || e.createdAt });
      }
    });
  });
  const entryItems = Array.from(map.values());
  const uploadItems = ALL_H_IMAGES.map((h) => ({ dataUrl: h.dataUrl, source: 'upload', id: h.id, createdAt: h.createdAt }));
  return [...entryItems, ...uploadItems].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

let H_GROUP_FILTER = null;
// Same shape/behavior as MEME_STATE, so the H gallery's search/untagged
// filtering works exactly like the Reactions gallery's.
let H_STATE = { search: '', untaggedOnly: false };
let H_SELECT_MODE = false;
let H_SELECTED = new Set();
// Same purpose as IMAGES_NAV_LIST/MEME_NAV_LIST above, for the NSFW grid —
// updated on every hMainBody() call.
let H_NAV_LIST = [];
// Same purpose as IMAGES_FILTERS_COLLAPSED above, for the NSFW group chip row.
let H_FILTERS_COLLAPSED = false;

function hFilteredItems() {
  const q = H_STATE.search.trim().toLowerCase();
  // Uploads still waiting on a Drive download (see hydrateMissingHImages())
  // have no dataUrl locally yet — there's no image to show and no way to
  // know their real tag status until they hydrate, so they'd otherwise all
  // collapse into imageKey('') and get miscounted as "untagged" together.
  // Drop them here rather than let them pollute the count/filter/gallery
  // with broken tiles; they'll reappear on their own once hydrated.
  let items = allHImages().filter((i) => i.dataUrl).slice().sort((a, b) => {
    const aUntagged = !getHTags(a.dataUrl).length;
    const bUntagged = !getHTags(b.dataUrl).length;
    if (aUntagged !== bUntagged) return aUntagged ? -1 : 1;
    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
  });
  if (H_GROUP_FILTER) items = items.filter((i) => getHTags(i.dataUrl).includes(H_GROUP_FILTER));
  if (H_STATE.untaggedOnly) items = items.filter((i) => !getHTags(i.dataUrl).length);
  if (q) items = items.filter((i) => getHNote(i.dataUrl).toLowerCase().includes(q));
  return items;
}

// `forceDel` mirrors the Images/Reactions masonryItem — only passed true
// from the Possible Duplicates tab, where tapping the whole card deletes it
// (see attachHGridHandlers' data-h-item handler) and this big centered ✕ is
// just the visual cue, same pattern as the other two galleries now use.
// #486: `attachedEntries` is only passed from the Possible Duplicates view
// (forceDel is true there too) -- images pulled into H stay attached to
// whatever read they came from under the hood (see H_IMAGE_KEYS's own
// comment: pulling into H only hides it from the normal gallery, it doesn't
// detach it), so this note still applies here, same as Images/Reactions.
function hMasonryItem(img, forceDel, attachedEntries) {
  return `
    <div class="masonry-item ${H_SELECT_MODE ? 'selectable' : ''} ${H_SELECTED.has(img.dataUrl) ? 'selected' : ''}" data-h-item="${escapeHtml(img.dataUrl)}">
      ${isVideoUrl(img.dataUrl) ? `<video src="${img.dataUrl}" autoplay loop muted playsinline></video>` : `<img src="${img.dataUrl}" alt="" loading="lazy">`}
      ${H_SELECT_MODE ? `<span class="select-check">${H_SELECTED.has(img.dataUrl) ? '✅' : '⬜'}</span>` : (forceDel ? `<span class="dup-del-hint" title="Tap to delete">✕</span>` : (!getHTags(img.dataUrl).length ? `<span class="untagged-badge">Untagged</span>` : ''))}
      ${forceDel ? attachedNoteHtml(attachedEntries) : ''}
    </div>`;
}

// Possible-Duplicates for H — same perceptual-hash approach as the
// Reactions/Images scanners, just scoped to allHImages().
let H_DUP_GROUPS = null;
let H_DUP_SCANNING = false;
let H_SHOWING_DUPLICATES = false;
function hDupSignature(group) {
  return group.map((i) => i.id || i.dataUrl).sort().join('|');
}
function persistIgnoredHDupGroups() {
  idbPut(STORE_META, { key: 'ignoredHDupGroups', value: Array.from(IGNORED_H_DUP_GROUPS) });
  pushMetaField('ignoredHDupGroups', Array.from(IGNORED_H_DUP_GROUPS));
}
function dismissHDupGroup(idx) {
  if (!H_DUP_GROUPS || !H_DUP_GROUPS[idx]) return;
  IGNORED_H_DUP_GROUPS.add(hDupSignature(H_DUP_GROUPS[idx]));
  persistIgnoredHDupGroups();
  H_DUP_GROUPS = H_DUP_GROUPS.filter((_, i) => i !== idx);
  render();
}
async function resetDismissedHDupGroups() {
  if (!IGNORED_H_DUP_GROUPS.size) return;
  if (!await confirmModal(`Forget ${IGNORED_H_DUP_GROUPS.size} dismissed duplicate pair(s)? They'll be re-checked (and may reappear) the next time you scan.`)) return;
  IGNORED_H_DUP_GROUPS = new Set();
  persistIgnoredHDupGroups();
  showToast('Dismissed duplicates forgotten — scan again to re-check them.');
  render();
}
async function scanForHDuplicates() {
  H_DUP_SCANNING = true;
  render();
  const items = allHImages().filter((i) => i.dataUrl);
  // Same carry-forward as Images/Reactions (see scanForImageDuplicates) — a
  // group of 3+ can be held together by one "hub" image that's close to
  // both of the others without those two being close to each other, so
  // deleting the hub used to make a fresh rescan silently drop the pair.
  const validKeys = new Set(items.map((i) => i.id || i.dataUrl));
  const carriedGroups = (H_DUP_GROUPS || [])
    .map((g) => g.filter((i) => (i.id || i.dataUrl) && validKeys.has(i.id || i.dataUrl)))
    .filter((g) => g.length > 1);
  const withHashes = [];
  for (const i of items) {
    const hash = await perceptualHash(i.dataUrl);
    withHashes.push({ i, hash });
  }
  const groups = [];
  const clusters = clusterByHammingDistance(withHashes.map((x) => x.hash), 6);
  for (const idxs of clusters) {
    const group = idxs.map((idx) => withHashes[idx].i);
    if (!IGNORED_H_DUP_GROUPS.has(hDupSignature(group))) groups.push(group);
  }
  const coveredSets = groups.map((g) => new Set(g.map((i) => i.id || i.dataUrl)));
  carriedGroups.forEach((cg) => {
    if (IGNORED_H_DUP_GROUPS.has(hDupSignature(cg))) return;
    const keys = cg.map((i) => i.id || i.dataUrl);
    if (!coveredSets.some((s) => keys.every((k) => s.has(k)))) groups.push(cg);
  });
  H_DUP_GROUPS = groups;
  H_DUP_SCANNING = false;
  render();
}

function hMainBody() {
  if (H_SHOWING_DUPLICATES) {
    H_NAV_LIST = []; // no coherent "browse order" while comparing duplicate groups
    if (H_DUP_SCANNING) return `<div class="empty-state">Scanning ${allHImages().length} H images for duplicates…</div>`;
    const resetDismissedHLink = IGNORED_H_DUP_GROUPS.size
      ? `<button class="ref-btn" style="width:100%;margin-bottom:10px;font-size:11.5px;color:var(--text-dim);" data-reset-dismissed-h-dups="1">🔄 Forget ${IGNORED_H_DUP_GROUPS.size} dismissed pair${IGNORED_H_DUP_GROUPS.size === 1 ? '' : 's'} (re-check them on next scan)</button>`
      : '';
    if (H_DUP_GROUPS === null) return `<div style="padding:8px 0;"><button class="btn-primary" style="width:100%;margin-bottom:8px;" data-scan-h-duplicates="1">🔍 Scan for possible duplicates</button>${resetDismissedHLink}</div>`;
    if (!H_DUP_GROUPS.length) return `<div class="empty-state">No possible duplicates found. 🎉</div><button class="ref-btn" style="width:100%;margin-bottom:8px;" data-scan-h-duplicates="1">Scan again</button>${resetDismissedHLink}`;
    // #486: same shared lookup as Reactions -- built fresh once per render
    // of this tab, not once per image (see entryImageAttachmentIndex's
    // comment).
    const hAttachIndex = entryImageAttachmentIndex();
    return `<button class="ref-btn" style="width:100%;margin-bottom:10px;" data-scan-h-duplicates="1">Scan again</button>` + resetDismissedHLink +
      H_DUP_GROUPS.map((group, idx) => `
        <div class="panel">
          <div class="panel-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span>Possible duplicate (${group.length} images)</span>
            <button class="ref-btn" style="flex:0 0 auto;padding:4px 10px;font-size:12px;" data-dismiss-h-dup-group="${idx}">Not duplicates</button>
          </div>
          <div class="image-masonry">${group.map((img) => hMasonryItem(img, true, hAttachIndex.get(img.dataUrl))).join('')}</div>
        </div>`).join('');
  }
  const items = hFilteredItems();
  H_NAV_LIST = items.map((img) => img.dataUrl);
  return items.length
    ? `<div class="image-masonry">${items.map((img) => hMasonryItem(img)).join('')}</div>`
    : `<div class="empty-state">${H_GROUP_FILTER || H_STATE.search || H_STATE.untaggedOnly ? 'No NSFW images match. Try clearing the filter/search.' : 'No NSFW images yet. Pull some in from Images or Reactions (open one → 🔴 Pull into NSFW), or upload directly above.'}</div>`;
}

function renderHLibraryInPlace() {
  const main = document.querySelector('#view-root main');
  if (main) main.innerHTML = hMainBody();
  attachHGridHandlers();
}

function renderHLibrary() {
  // Excludes uploads still waiting on a Drive download (no dataUrl yet) —
  // see hFilteredItems() for why those can't be counted as untagged.
  const untaggedCount = allHImages().filter((i) => i.dataUrl && !getHTags(i.dataUrl).length).length;
  const groupList = visibleHGroupList();
  // No 🏷️ prefix here, same as the Reactions mood-chip row — matches how
  // she wanted the top controls of H to read like the Reactions tab's.
  const groupChips = groupList.map((name) => `<button class="mood-chip ${H_GROUP_FILTER === name ? 'active' : ''}" data-h-group-filter="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join('');
  return `
    <main>
    <div class="app-header">
      <div class="brand-row"><h1>💦 NSFW</h1></div>
      <div style="color:var(--text-dim);font-size:12px;margin:0 0 10px;">${allHImages().length} image${allHImages().length === 1 ? '' : 's'} saved${untaggedCount ? ` · ${untaggedCount} untagged` : ''} — kept separate from the rest of the app.</div>
      <div class="export-row" style="margin-bottom:10px;">
        <label class="upload-btn" style="flex:1;">📎 Add image(s)<input type="file" accept="image/*,video/*" multiple id="h-upload-input"></label>
        <button class="ref-btn" data-h-toggle-select="1">${H_SELECT_MODE ? '✕ Cancel select' : '☑️ Select'}</button>
      </div>
      ${H_SELECT_MODE ? `
        <div class="export-row" style="margin-bottom:10px;background:var(--card);border:1px solid var(--purple);border-radius:var(--radius-sm);padding:8px;">
          <div style="flex:1;font-size:12.5px;color:var(--text-dim);align-self:center;">${H_SELECTED.size} selected</div>
          <button class="ref-btn" data-h-tag-selected="1" ${H_SELECTED.size ? '' : 'disabled'}>🏷️ Add to group…</button>
          <button class="btn-ghost" data-h-delete-selected="1" ${H_SELECTED.size ? '' : 'disabled'}>🗑️ Delete selected</button>
        </div>
      ` : ''}
      <div class="tagmgr-tabs" style="margin-bottom:8px;">
        <button class="tagmgr-tab ${!H_SHOWING_DUPLICATES ? 'active' : ''}" data-h-tab="grid">Gallery</button>
        <button class="tagmgr-tab ${H_SHOWING_DUPLICATES ? 'active' : ''}" data-h-tab="duplicates">Possible Duplicates${H_DUP_GROUPS !== null ? ` (${H_DUP_GROUPS.length})` : ''}</button>
        <button class="ref-btn ${H_STATE.untaggedOnly ? 'active' : ''}" style="flex:0 0 auto;padding:8px 12px;white-space:nowrap;${H_STATE.untaggedOnly ? 'background:var(--purple);color:#fff;' : ''}" data-h-untagged-only="1" title="Show only untagged H images">${untaggedCount} untagged</button>
        <button class="ref-btn" style="flex:0 0 auto;padding:8px 12px;white-space:nowrap;" data-h-manage-groups="1" title="Manage H groups (rename/delete)">✏️ Manage</button>
      </div>
      ${!H_SHOWING_DUPLICATES ? `
        <div class="panel" style="margin-bottom:16px;">
          <div class="panel-title-row" data-h-toggle-filters="1" style="margin-bottom:12px;">
            <div class="panel-title" style="margin:0;">Mood Tags</div>
          </div>
          <div class="filters-collapsible" id="h-filters-collapsible">
            <div class="group-chip-row">
              ${groupChips}
              <button class="mood-chip" data-h-add-group="1">➕ New group</button>
            </div>
          </div>
        </div>
      ` : ''}
    </div>
    <div class="panel"><div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;"><div class="panel-title" style="margin:0;">NSFW</div></div><div class="gallery-dropzone" style="margin:0;">${hMainBody()}</div></div>
    </main>
    ${renderBottomNav('h')}
  `;
}

// Bulk group tagging for multi-selected NSFW images — same gap Images
// already had closed, now closed for NSFW too. Always adds, never toggles
// off (see tagImagesWithGroup/tagMemesWithMood for the same reasoning).
function tagHImagesWithGroup(dataUrls, tag) {
  const touched = dataUrls.map((dataUrl) => {
    const key = imageKey(dataUrl);
    const tags = new Set(H_TAG_MAP[key] || []);
    tags.add(tag);
    H_TAG_MAP[key] = Array.from(tags);
    return key;
  });
  persistHTagMap(touched);
}
function openTagSelectedHModal(dataUrls) {
  const groupList = visibleHGroupList();
  openModal(`
    <h3>Add ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to a group…</h3>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
      ${groupList.map((name) => `<button class="mood-chip" data-tag-selected-h-with="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join('')}
      <button class="mood-chip" data-tag-selected-h-new-group="1">➕ New group</button>
    </div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>
  `);
  document.querySelectorAll('[data-tag-selected-h-with]').forEach((el) => {
    el.onclick = () => {
      const tag = el.getAttribute('data-tag-selected-h-with');
      tagHImagesWithGroup(dataUrls, tag);
      closeModal();
      H_SELECT_MODE = false;
      H_SELECTED = new Set();
      showToast(`Added ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to "${tag}"`);
      render();
    };
  });
  const newGroupBtn = document.querySelector('[data-tag-selected-h-new-group]');
  if (newGroupBtn) newGroupBtn.onclick = () => {
    const key = addHGroup(prompt('Name this new group:'));
    if (!key) return;
    tagHImagesWithGroup(dataUrls, key);
    closeModal();
    H_SELECT_MODE = false;
    H_SELECTED = new Set();
    showToast(`Added ${dataUrls.length} image${dataUrls.length === 1 ? '' : 's'} to "${key}"`);
    render();
  };
}

async function openHImageModal(dataUrl) {
  const upload = ALL_H_IMAGES.find((h) => h.dataUrl === dataUrl);
  const groupList = visibleHGroupList();
  const currentTags = getHTags(dataUrl);
  const entries = upload ? [] : ALL_ENTRIES.filter((e) => entryImageUrls(e).includes(dataUrl));
  const inReactions = await isDataUrlInReactions(dataUrl);
  const croppable = isCroppableDataUrl(dataUrl);
  const { prev, next } = mediaModalNavNeighbors(H_NAV_LIST, dataUrl);
  openModal(`
    <div class="modal-close-corner-wrap">
      <button class="modal-close-x" data-close-modal="1" title="Close">✕</button>
      <h3>💦 NSFW image</h3>
      <div class="modal-media-nav" id="modal-media-nav" style="margin-bottom:10px;">
        ${mediaModalNavArrowsHtml('h', prev, next)}
        ${dataUrl
          ? (isVideoUrl(dataUrl)
              ? `<video src="${dataUrl}" autoplay loop muted controls playsinline style="width:100%;max-height:60vh;object-fit:contain;border-radius:10px;background:#000;"></video>`
              : `<img src="${dataUrl}" alt="" style="width:100%;max-height:60vh;object-fit:contain;border-radius:10px;background:#000;">`)
          : `<div class="cover-placeholder" style="height:180px;">⏳ Still downloading from Drive…</div>`}
      </div>
      ${entries.length ? `<div style="font-size:12px;color:var(--text-dim);margin-bottom:10px;">Pulled from: ${entries.map((e) => escapeHtml(e.title)).join(', ')}</div>` : ''}
      <div class="field-row">
        <label>Groups</label>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
          ${groupList.map((name) => `<button class="mood-chip ${currentTags.includes(name) ? 'active' : ''}" data-toggle-h-tag="${escapeHtml(name)}" data-h-url="${escapeHtml(dataUrl)}">${escapeHtml(name)}</button>`).join('')}
          <button class="mood-chip" data-h-add-group-for="${escapeHtml(dataUrl)}">➕ New group</button>
        </div>
      </div>
      <div class="field-row">
        <label>Also in</label>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
          ${mediaToggleButtonsHtml(dataUrl, inReactions, true, false, { type: 'h', id: dataUrl })}
        </div>
        ${upload ? `<div style="font-size:11px;color:var(--text-dim);margin-top:6px;">Deleting removes this image entirely — it has no entry or other library to fall back to.</div>` : `<div style="font-size:11px;color:var(--text-dim);margin-top:6px;">Deleting removes it from H only — the entry it came from keeps its photo.</div>`}
      </div>
      <div class="modal-actions">
        <button class="btn-ghost" data-delete-h-image="${escapeHtml(dataUrl)}">🗑️ Delete</button>
        ${croppable ? `<button class="btn-ghost" data-crop-h="${escapeHtml(dataUrl)}">✂️ Crop</button>` : ''}
        ${dataUrl ? `<button class="btn-ghost" data-save-image="${escapeHtml(dataUrl)}">⬇️ Save</button>` : ''}
        <button class="btn-primary" data-close-modal="1">Done</button>
      </div>
    </div>
  `, { centered: true });
  wireModalSwipeNav(prev ? () => openHImageModal(prev) : null, next ? () => openHImageModal(next) : null);
}

function attachHGridHandlers() {
  document.querySelectorAll('[data-h-item]').forEach((el) => {
    el.onclick = async () => {
      const url = el.getAttribute('data-h-item');
      if (H_SELECT_MODE) {
        if (H_SELECTED.has(url)) H_SELECTED.delete(url); else H_SELECTED.add(url);
        render();
      } else if (H_SHOWING_DUPLICATES) {
        // Same fast tap-to-delete triage flow as Images/Reactions duplicates.
        const hDupGroup = (H_DUP_GROUPS || []).find((g) => g.some((i) => i.dataUrl === url));
        if (hDupGroup) {
          const survivorHUrls = hDupGroup.filter((i) => i.dataUrl !== url).map((i) => i.dataUrl);
          await transferDuplicateTagsOnDelete(url, survivorHUrls);
          await transferEntryAttachmentOnDuplicateDelete(url, survivorHUrls);
        }
        await removeFromH(url);
        if (H_DUP_GROUPS) {
          H_DUP_GROUPS = H_DUP_GROUPS
            .map((g) => g.filter((i) => i.dataUrl !== url))
            .filter((g) => g.length > 1);
        }
        showToast('Deleted');
        render();
      } else {
        openHImageModal(url);
      }
    };
  });
  document.querySelectorAll('[data-h-tab]').forEach((el) => {
    el.onclick = () => { H_SHOWING_DUPLICATES = el.getAttribute('data-h-tab') === 'duplicates'; render(); };
  });
  const toggleHSelectBtn = document.querySelector('[data-h-toggle-select]');
  if (toggleHSelectBtn) toggleHSelectBtn.onclick = () => { H_SELECT_MODE = !H_SELECT_MODE; H_SELECTED = new Set(); render(); };
  const hFiltersToggleBtn = document.querySelector('[data-h-toggle-filters]');
  const hFiltersToggleRow = hFiltersToggleBtn ? hFiltersToggleBtn.closest('.panel-title-row') : null;
  if (hFiltersToggleRow) {
    hFiltersToggleRow.style.cursor = 'pointer';
    hFiltersToggleRow.onclick = () => {
    H_FILTERS_COLLAPSED = !H_FILTERS_COLLAPSED;
    const el = document.getElementById('h-filters-collapsible');
    // #311: see images toggle handler above for why this cancel is needed.
    if (el) {
      el.getAnimations().forEach((a) => a.cancel());
      el.classList.toggle('collapsed', H_FILTERS_COLLAPSED);
      // #311: on this box specifically (nested inside the sticky .app-header)
      // a freshly-started CSS transition can also come out of the gate stuck
      // -- the transition object exists (playState "running") but its
      // timeline never ticks past localTime 0, so it never visually reaches
      // its target size. If it's still sitting at progress 0 well past when
      // a normal .25s transition would be done, force-cancel so it snaps to
      // the correct resting value instead of staying stuck open forever.
      setTimeout(() => {
        const stuck = el.getAnimations().some((a) => a.effect && a.effect.getComputedTiming().progress === 0);
        if (stuck) el.getAnimations().forEach((a) => a.cancel());
      }, 300);
    }
    };
  }
  const tagSelectedHBtn = document.querySelector('[data-h-tag-selected]');
  if (tagSelectedHBtn) tagSelectedHBtn.onclick = () => {
    if (H_SELECTED.size) openTagSelectedHModal(Array.from(H_SELECTED));
  };
  const deleteSelectedHBtn = document.querySelector('[data-h-delete-selected]');
  if (deleteSelectedHBtn) deleteSelectedHBtn.onclick = async () => {
    const urls = Array.from(H_SELECTED);
    if (!urls.length) return;
    if (!await confirmModal(`Delete ${urls.length} image${urls.length === 1 ? '' : 's'}? This can't be undone.`)) return;
    for (const url of urls) await removeFromH(url);
    if (H_DUP_GROUPS) {
      H_DUP_GROUPS = H_DUP_GROUPS
        .map((g) => g.filter((i) => !urls.includes(i.dataUrl)))
        .filter((g) => g.length > 1);
    }
    H_SELECT_MODE = false;
    H_SELECTED = new Set();
    showToast('Deleted');
    render();
  };
  const scanHDupBtn = document.querySelector('[data-scan-h-duplicates]');
  if (scanHDupBtn) scanHDupBtn.onclick = () => scanForHDuplicates();
  const resetDismissedHDupsBtn = document.querySelector('[data-reset-dismissed-h-dups]');
  if (resetDismissedHDupsBtn) resetDismissedHDupsBtn.onclick = () => resetDismissedHDupGroups();
  document.querySelectorAll('[data-dismiss-h-dup-group]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); dismissHDupGroup(Number(el.getAttribute('data-dismiss-h-dup-group'))); };
  });
  document.querySelectorAll('[data-h-group-filter]').forEach((el) => {
    el.onclick = () => { const g = el.getAttribute('data-h-group-filter'); H_GROUP_FILTER = H_GROUP_FILTER === g ? null : g; render(); };
  });
  const addGroupBtn = document.querySelector('[data-h-add-group]');
  if (addGroupBtn) addGroupBtn.onclick = () => {
    const key = addHGroup(prompt('Name this new H group:'));
    if (key) { H_GROUP_FILTER = key; render(); }
  };
  const manageGroupsBtn = document.querySelector('[data-h-manage-groups]');
  if (manageGroupsBtn) manageGroupsBtn.onclick = openManageHGroupsModal;
  const untaggedOnlyBtn = document.querySelector('[data-h-untagged-only]');
  if (untaggedOnlyBtn) untaggedOnlyBtn.onclick = () => { H_STATE.untaggedOnly = !H_STATE.untaggedOnly; render(); };
  // Note: [data-delete-h-image] is deliberately NOT wired here — it only
  // ever exists inside the individual-item modal (openHImageModal), which
  // is injected into #modal-sheet well after this function last ran (it's
  // only called on a full grid render/attach, not every time a modal opens).
  // Binding it here meant the button rendered with no click handler at all,
  // so Delete silently did nothing. It's wired via the global document click
  // delegation instead (see [data-delete-h-image] below), same as every
  // other modal-only button (crop, tag toggles, etc).
  const uploadInput = document.querySelector('#h-upload-input');
  if (uploadInput) uploadInput.onchange = async () => {
    if (!uploadInput.files.length) return;
    await addHImageFiles(uploadInput.files);
    render();
  };
}

/* ---------------------------------------------------------------------- */
/* DETAIL / JOURNAL VIEW                                                  */
/* ---------------------------------------------------------------------- */

// #458: her mockup -- numbered circles (1-5) instead of blank filled boxes;
// the heart glyph this used to take (and hide via font-size:0) is gone, the
// number itself is now the visible content.
function renderRatingIcons(value, max = 5) {
  let out = '';
  for (let i = 1; i <= max; i++) out += `<span class="${i <= value ? 'filled' : ''}" data-rate="${i}">${i}</span>`;
  return out;
}

function renderFlagPicker(current, who) {
  // Labeled pink buttons (Black/Red/Green) instead of low-contrast dot icons —
  // easier to see at a glance, single-select toggle same as before.
  return FLAG_COLORS.map((c) => `<button type="button" class="lead-flag-btn ${current === c ? 'active' : ''}" data-flag-pick="${who}:${c}" title="${c[0].toUpperCase()}${c.slice(1)} flag">${c[0].toUpperCase()}${c.slice(1)}</button>`).join('');
}
// #394: Top/Bottom/Verse and Twink/Buff pickers -- same markup/button class
// as renderFlagPicker (just a different data attribute for the click
// handler to key off of), so they're visually identical to the flag row.
// #397: both rows are multi-select (e.g. Top + Verse, or Twink + Pretty can
// all be on at once) -- unlike the single-select color flags. Stored as an
// array on e.semi.position/e.semi.bodyType (and e.uke.*). toPickArray()
// also accepts a legacy single-string value from before this change (or
// null), so old saved entries still render/toggle correctly.
function toPickArray(current) {
  if (Array.isArray(current)) return current;
  return current ? [current] : [];
}
// Shared by every multi-select lead-attribute row (position, bodyType,
// dynamic, temperament, archetype) -- same .lead-flag-btn markup/class as
// the color flags, just a generic data attribute so one click-handler loop
// in attachRootHandlers can cover all of them instead of one block each.
// #400: options can be plain strings (auto-capitalized label, the original
// rows) or {value, label} objects (for multi-word labels like Energy's
// "Black Cat Energy", where auto-capitalizing just the first letter of the
// whole string wouldn't title-case correctly).
function renderMultiPicker(options, current, who, dataAttr) {
  const arr = toPickArray(current);
  return options.map((opt) => {
    const value = typeof opt === 'string' ? opt : opt.value;
    const label = typeof opt === 'string' ? `${opt[0].toUpperCase()}${opt.slice(1)}` : opt.label;
    // #402/#403: label wrapped in its own <span> so fitFlagButtonRows() below
    // can measure and shrink it -- per her explicit rule, these buttons never
    // truncate with an ellipsis; the font just shrinks until the full label
    // fits on one line.
    return `<button type="button" class="lead-flag-btn ${arr.includes(value) ? 'active' : ''}" data-${dataAttr}="${who}:${value}" title="${label}"><span>${label}</span></button>`;
  }).join('');
}
// #403: her standing rule -- a row of buttons filling a line item (any
// .flag-picker-h row in the Notes container) must never show "..." on a
// label; the full text always has to be visible. Since button count/labels
// here vary (and will keep changing as she rearranges rows), font-size is
// fit dynamically instead of relying on a hand-picked size per row. Shrinks
// the whole row together (not per-button) so every button in a row reads at
// the same size, resets to the CSS base size first so repeated renders don't
// ratchet it down further each time, and floors at 6px as a sanity limit.
function fitFlagButtonRows(root) {
  if (!root) return;
  root.querySelectorAll('.flag-picker-h').forEach((row) => {
    const spans = Array.from(row.querySelectorAll('.lead-flag-btn span'));
    if (!spans.length) return;
    spans.forEach((s) => { s.style.fontSize = ''; });
    let size = Math.min(...spans.map((s) => parseFloat(getComputedStyle(s).fontSize)));
    const fits = () => spans.every((s) => s.scrollWidth <= s.parentElement.clientWidth - 4);
    let guard = 0;
    while (!fits() && size > 6 && guard < 40) {
      size -= 0.5;
      spans.forEach((s) => { s.style.fontSize = size + 'px'; });
      guard++;
    }
  });
}
function renderPositionPicker(current, who) { return renderMultiPicker(LEAD_POSITIONS, current, who, 'position-pick'); }
function renderBodyTypePicker(current, who) { return renderMultiPicker(LEAD_BODY_TYPES, current, who, 'bodytype-pick'); }
function renderDynamicPicker(current, who) { return renderMultiPicker(LEAD_DYNAMICS, current, who, 'dynamic-pick'); }
function renderTemperamentPicker(current, who) { return renderMultiPicker(LEAD_TEMPERAMENTS, current, who, 'temperament-pick'); }
function renderArchetypePicker(current, who) { return renderMultiPicker(LEAD_ARCHETYPES, current, who, 'archetype-pick'); }
function renderEnergyPicker(current, who) { return renderMultiPicker(LEAD_ENERGY, current, who, 'energy-pick'); }

// #405/#410/#411: Notes container's lead-attribute button rows condensed
// into dropdowns to save space (especially on mobile), now sharing the
// exact same renderDropdownToggle component as every other dropdown in the
// app. The closed toggle shows the category title (e.g. "Flag") until
// something's picked, then shows that pick instead -- blank-when-empty is
// deliberately OFF here (unlike the Stats container), so these keep
// reading as labeled fields rather than going empty. Personality merges
// Temperament+Archetype+Energy into one dropdown (all three read as
// "personality" to her) and so can rack up several picks at once -- once
// there's more than one, they show as chips filling the toggle box itself
// (not a separate row underneath, per her "show up in the blue dropdown
// box" follow-up). `groups` is normally a single {options,current,
// dataAttr} entry, but Personality passes all three so they pool/
// summarize together under one toggle -- each option still carries its
// original data attribute, so the existing per-attribute click-handler
// loop (wired by attribute name, not by which dropdown rendered it) and
// the dedicated flag-pick handler both keep working completely unchanged.
// Flag is the only strictly single-select one here (closeOnPick: true);
// Position/2nd Gender/Physique/Personality can all hold several picks at
// once and so stay open after a pick, same as Playlist/Award/Flags.
function renderLeadPickDropdown(who, title, groups, openKeySuffix) {
  const openKey = `lead:${who}:${openKeySuffix}`;
  const items = [];
  groups.forEach((g) => {
    const arr = toPickArray(g.current);
    g.options.forEach((opt) => {
      const value = typeof opt === 'string' ? opt : opt.value;
      // #445: this used to only capitalize the very first letter of the whole
      // string (opt[0].toUpperCase()+opt.slice(1)), so a custom Personality
      // word typed in lowercase -- like "unrequited love" -- rendered as
      // "Unrequited love" instead of "Unrequited Love". The word wasn't
      // hidden or missing at all; it just didn't read as the thing she was
      // scanning for. capTag() is the same word-by-word title-caser the rest
      // of the app's tags already use, so Personality pool labels now match.
      const label = typeof opt === 'string' ? capTag(opt) : opt.label;
      items.push({ value, label, on: arr.includes(value), dataAttr: `data-${g.dataAttr}="${who}:${value}"` });
    });
  });
  // #416: Personality gets the Tags-container's own look (pink section-
  // header block + plain chip box), per her reference image, instead of
  // the generic cyan dd-toggle -- Flag/Position/2nd Gender/Physique above
  // keep the regular cyan dropdown toggle unchanged. The box shows the
  // current picks as clickable chips (clicking one toggles it off, reusing
  // the exact same data attribute the add-panel pool below uses to toggle
  // it on -- so this is still the same dataAttr-based click delegation as
  // before, just styled differently), and the pink header button opens
  // that same add-panel pool everything else here already uses.
  if (openKeySuffix === 'personality') {
    const isOpen = OPEN_DROPDOWN_ID === openKey;
    const selected = items.filter((i) => i.on);
    const chips = selected.map((i) => `<div class="tag-chip" ${i.dataAttr} title="Tap to remove">${escapeHtml(i.label)}</div>`).join('');
    // #425: alphabetized (same ask as Playlist) + a search box that also
    // doubles as "type a new word and press Enter" -- same shape as the
    // Tags container's own add panel, since Personality words are now a
    // growable, manageable list instead of a fixed 9-word preset.
    const sortedItems = items.slice().sort((a, b) => a.label.localeCompare(b.label));
    const pool = sortedItems.map((i) => `<span class="tag-pool-chip ${i.on ? 'active' : ''}" data-pick-label="${escapeHtml(i.label.toLowerCase())}" ${i.dataAttr}>${escapeHtml(i.label)}</span>`).join('');
    const who = openKey.split(':')[1];
    return `<div class="tag-section-row dd-wrap">
      <button type="button" class="tag-section-header tag-section-header-toggle ${isOpen ? 'active' : ''}" data-dd-toggle="${escapeHtml(openKey)}">${escapeHtml(title)}</button>
      <div class="tag-section-tags">${chips}</div>
      ${isOpen ? `<div class="dd-panel">
        <div class="tag-picker-box"><input type="text" id="personality-input-${escapeHtml(who)}" class="tag-picker-input" data-personality-who="${escapeHtml(who)}" placeholder="Type a word and press Enter..." autocomplete="off"></div>
        <div class="tag-pool" id="personality-pool-${escapeHtml(who)}">${pool}</div>
      </div>` : ''}
    </div>`;
  }
  return renderDropdownToggle(openKey, title, items, { blankWhenEmpty: false, closeOnPick: openKeySuffix === 'flag' });
}

// #454: consolidated replacement for the old per-row renderLeadPickDropdown
// calls (Flag/Position/2nd Gender/Physique/Personality, each its own
// click-to-open dropdown) -- her aesthetic overhaul asked for ALL of a
// lead's attributes, custom Personality words included, flattened into one
// always-visible pill list. Every pill keeps the exact same data-*-pick
// attribute the existing generic click-delegation (wired in bindDetailPage)
// already listens for, so toggling a pill here needs no new wiring at all --
// only the markup changed. Custom Personality pills also carry the
// tag-pool-chip-style data-pick-label + the live "pool" wrapper id so the
// existing type-to-filter/Enter-to-add box still works unchanged.
function renderLeadAttributePills(who, e) {
  // #456: her correction -- "they should be like any other hyperlinked tag.
  // they are now tags." The fixed Position/Body Type/Dynamic/Temperament/
  // Archetype/Energy presets now get the exact same closed/open treatment
  // the custom Personality words already got in #455 and the Tags container
  // got in #456: collapsed to one dot-separated line of teal hyperlink text
  // (linking to every entry with that value, via the same data-tagmgr-view
  // nav Tags uses) while idle, and a single combined pool of active/inactive
  // pills -- grouped by attribute -- while the "+ Edit" toggle is open.
  // Flag stays a separate always-visible pill: it's a single NSFW-only status
  // marker, not a multi-pick attribute with its own "view all entries" page.
  // #456: Position/Body Type/Dynamic's displayed label must match the exact
  // standalone tag string syncComboTags()/leadStandaloneAttrTags() writes to
  // e.customTags (comboPositionLabel/comboBodyTypeLabel/comboDynamicLabel --
  // notably "buff" -> "Muscle", not a capitalized "Buff"), or the hyperlink
  // text and the data-tagmgr-view navigation target would silently diverge.
  const groups = [
    { key: 'position', dataAttr: 'position-pick', label: 'Position', current: e[who].position, options: LEAD_POSITIONS, labelFn: comboPositionLabel },
    { key: 'dynamic', dataAttr: 'dynamic-pick', label: 'Dynamic', current: e[who].dynamic, options: LEAD_DYNAMICS, labelFn: comboDynamicLabel },
    { key: 'bodyType', dataAttr: 'bodytype-pick', label: 'Body Type', current: e[who].bodyType, options: LEAD_BODY_TYPES, labelFn: comboBodyTypeLabel },
    { key: 'temperament', dataAttr: 'temperament-pick', label: 'Temperament', current: e[who].temperament, options: LEAD_TEMPERAMENTS, labelFn: capTag },
    { key: 'archetype', dataAttr: 'archetype-pick', label: 'Archetype', current: e[who].archetype, options: LEAD_ARCHETYPES, labelFn: capTag },
    { key: 'energy', dataAttr: 'energy-pick', label: 'Energy', current: e[who].energy, options: LEAD_ENERGY, labelFn: (opt) => opt.label },
  ];
  const valueForOpt = (opt) => (typeof opt === 'string' ? opt : opt.value);

  // #459: her feedback -- the flag buttons should spell out "Green Flag" /
  // "Red Flag" / "Black Flag", not just the color, so it's clear at a
  // glance what they are.
  const flagPill = !isSFW() ? (() => {
    const arr = toPickArray(e[who].flag);
    return FLAG_COLORS.map((opt) => {
      const on = arr.includes(opt);
      return `<span class="lead-attr-pill ${on ? 'active' : ''}" data-flag-pick="${who}:${escapeHtml(opt)}">${escapeHtml(capTag(opt))} Flag</span>`;
    }).join('');
  })() : '';

  // #436: same hidden/deleted-word guard as before -- a hidden custom word
  // still shows if it's the one currently applied to this lead, so an
  // already-picked word never silently vanishes out from under her.
  // #467: converting her existing Position/Body Type/Dynamic tags (Top,
  // Muscle, Alpha...) into regular CUSTOM_PERSONALITY_WORDS means that exact
  // label can now also show up here, duplicating the fixed-group pill above
  // that's still bound to the lead's own field -- same word, two separate
  // pills with two separate on/off states. The fixed pickers stay the
  // source of truth for those single-word labels, so a custom word matching
  // one is skipped here rather than shown a second time.
  const fixedGroupLabelsLower = new Set(groups.flatMap((g) => g.options.map((opt) => g.labelFn(opt).toLowerCase())));
  // #470: her catch -- Cute and Gay Awakening Shock kept showing up here
  // under Personality > Unassigned even after she'd correctly re-sorted them
  // to General/Romance in Manage Tags, because this pool was built from
  // CUSTOM_PERSONALITY_WORDS membership alone and never checked what section
  // Manage Tags actually has the word filed under now. Manage Tags is the
  // one source of truth for a tag's section, so a word only gets offered as
  // a personality pick when sectionForTag() still says Personality -- move a
  // word to a different section there and it disappears from this picker
  // for every lead going forward. Same carve-out as the isHiddenTag() check
  // right below it: a word already toggled on for THIS lead still shows (so
  // it doesn't silently vanish out from under her with no way to turn it
  // back off here), it just won't be offered to newly turn on elsewhere.
  const customOptions = Array.from(CUSTOM_PERSONALITY_WORDS)
    .filter((w) => !fixedGroupLabelsLower.has(w.toLowerCase()))
    .filter((w) => !isHiddenTag(w) || toPickArray(e[who].customPersonality).includes(w))
    .filter((w) => sectionForTag(w) === 'Personality' || toPickArray(e[who].customPersonality).includes(w))
    .sort((a, b) => a.localeCompare(b));
  const customArr = toPickArray(e[who].customPersonality);

  const addKey = `lead-attr-add:${who}`;
  const isAddOpen = OPEN_DROPDOWN_ID === addKey;

  // Closed state: one combined dot-separated hyperlink line, in a fixed
  // attribute order, across every group plus the custom words.
  const activeLinks = [];
  groups.forEach((g) => {
    const arr = toPickArray(g.current);
    g.options.forEach((opt) => {
      const value = valueForOpt(opt);
      if (arr.includes(value)) activeLinks.push(g.labelFn(opt));
    });
  });
  customOptions.forEach((w) => { if (customArr.includes(w)) activeLinks.push(w); });
  const activeLinksHtml = activeLinks.map((label) => `<span class="tag-hyperlink" data-tagmgr-view="${escapeHtml(label)}">${escapeHtml(capTag(label))}</span>`).join(' · ');
  const activeLinksRow = activeLinksHtml ? `<div class="tag-hyperlink-row">${activeLinksHtml}</div>` : '<div class="tag-hyperlink-row" style="color:var(--text-dim);">No tags yet.</div>';

  // #457: her follow-up -- this panel should look and behave exactly like
  // the Tags container's own "Search or add a tag" panel: a search-bar-
  // styled toggle (not a plain "+ Edit" pill), one search box at the top of
  // the panel that filters every section at once (reusing the existing
  // [data-personality-who] input-filter wiring, which matches on each
  // chip's data-pick-label -- now added to every chip, not just the custom
  // ones), and a sectioned pool underneath (teal/filled = active). Typing a
  // brand-new word and pressing Enter still only ever creates a new CUSTOM
  // word (the fixed Position/Dynamic/Body Type/Temperament/Archetype/Energy
  // options can't be invented) -- same as before, just reusing one shared
  // box instead of a second one buried inside the Custom section.
  // #463: her correction -- this pool must be grouped exactly like her own
  // Personality organization on the Manage Tags page (PERSONALITY_SUBSECTIONS/
  // PERSONALITY_TAG_SUBSECTION), not a fixed hardcoded Position/Dynamic/Body
  // Type/Temperament/Archetype/Energy breakdown that ignores how she's
  // actually filed these tags there. Every fixed-attribute option and every
  // custom word is now one flat list of pickable chips, each looked up by its
  // exact displayed label (normalizeTagKey'd, same as renderPersonalityBody()
  // does on the Manage Tags page) to find which inner section -- if any --
  // it's filed into. Items with no inner-section pick land in "Unassigned",
  // same as there.
  const flatPickItems = [];
  groups.forEach((g) => {
    const arr = toPickArray(g.current);
    g.options.forEach((opt) => {
      const value = valueForOpt(opt);
      const label = g.labelFn(opt);
      const on = arr.includes(value);
      flatPickItems.push({
        label, on,
        html: `<span class="tag-pool-chip ${on ? 'active' : ''}" data-pick-label="${escapeHtml(label.toLowerCase())}" data-${g.dataAttr}="${who}:${escapeHtml(value)}">${escapeHtml(label)}</span>`,
      });
    });
  });
  customOptions.forEach((w) => {
    const on = customArr.includes(w);
    const label = capTag(w);
    flatPickItems.push({
      label, on,
      html: `<span class="tag-pool-chip ${on ? 'active' : ''}" data-pick-label="${escapeHtml(w.toLowerCase())}" data-custompers-pick="${who}:${escapeHtml(w)}">${escapeHtml(label)}</span>`,
    });
  });
  const byInnerPick = {};
  const innerUnassignedPicks = [];
  flatPickItems.forEach((item) => {
    const inner = PERSONALITY_TAG_SUBSECTION[normalizeTagKey(item.label)];
    if (inner && PERSONALITY_SUBSECTIONS.some((s) => s.toLowerCase() === inner.toLowerCase())) {
      (byInnerPick[inner] = byInnerPick[inner] || []).push(item);
    } else innerUnassignedPicks.push(item);
  });
  const pickPoolSectionHtml = (title, items) => `<div class="tag-pool-section" data-tag-pool-section="${escapeHtml(title)}">
      <div class="tag-pool-section-divider">${escapeHtml(title)}</div>
      ${items.length ? items.map((i) => i.html).join('') : '<div style="color:var(--text-dim);font-size:12px;padding:4px;">Nothing here yet.</div>'}
    </div>`;
  const groupSectionsHtml = [
    innerUnassignedPicks.length ? pickPoolSectionHtml('Unassigned', innerUnassignedPicks) : '',
    ...PERSONALITY_SUBSECTIONS.map((inner) => pickPoolSectionHtml(inner, byInnerPick[inner] || [])),
  ].join('');

  // #461: her feedback -- the dropdown panel itself needs to span the FULL
  // container width, not just the width of its own toggle's flexed column
  // (which is only the leftover space after the 3 flag buttons). Moving the
  // dd-wrap positioning context up to the outer row (lead-attr-pills) means
  // the panel's left:0/right:0 (set below, .lead-attr-add-wrap .dd-panel)
  // resolve against that full-width row instead of the narrower toggle.
  // #483: her follow-up -- bring this fully in line with the Tags
  // container's own final design (renderTagChipsInline/
  // renderTagAddPanelForSection): the #478 "selected" chip row is gone for
  // good (that's the "green pills of activated tags" she flagged), and the
  // hyperlink row is now always visible above the search bar, open or
  // closed, instead of only showing while closed.
  const addToggleHtml = `<span class="lead-attr-add-wrap">
      <button type="button" class="tag-add-search-toggle ${isAddOpen ? 'active' : ''}" data-dd-toggle="${escapeHtml(addKey)}">🔍 Search or add a tag…</button>
      ${isAddOpen ? `<div class="dd-panel">
        <div class="tag-picker-box"><input type="text" id="personality-input-${escapeHtml(who)}" class="tag-picker-input" data-personality-who="${escapeHtml(who)}" placeholder="Search or type a new word and press Enter..." autocomplete="off"></div>
        <div class="tag-pool tag-pool-pills" id="personality-pool-${escapeHtml(who)}">${groupSectionsHtml}</div>
      </div>` : ''}
    </span>`;

  return `${activeLinksRow}<div class="lead-attr-pills dd-wrap">
    ${addToggleHtml}
    ${flagPill}
  </div>`;
}

function renderCharPhoto(photo) {
  return photo ? `<img src="${photo}" alt="">` : '📷';
}

// #471: her catch -- "there is no image in the read item but when i pull
// from the reference site, it doesn't pull in the cover." Every one of the
// three "accept a match" paths below used to just point e.coverUrl straight
// at the reference site's own image URL -- a cross-origin hotlink, and
// plenty of these quietly fail to load once they're not being requested
// from the source site's own page (the broken-image <img onerror> just
// hides it, so nothing ever surfaced the failure). Fix, per her request:
// download the actual image bytes through the Apps Script proxy (no CORS/
// hotlink restriction server-side, since it's a server fetch, not a
// browser one) and store the result exactly the way a manually-uploaded
// cover is -- compressed data: URL first, then hand off to Drive in the
// background -- instead of a link that can rot. Falls back to the old
// hotlink behavior if the download fails for any reason (no proxy
// configured, image too large, network hiccup) so a cover is never worse
// off than before this fix.
async function applyReferenceCover(e, coverUrl) {
  if (!coverUrl || e.coverUrl) return;
  const proxy = getProxyUrl();
  if (proxy) {
    try {
      const resp = await fetch(proxy + '?action=fetchImage&url=' + encodeURIComponent(coverUrl));
      const json = await resp.json();
      if (json && json.dataUrl) {
        const compressed = await compressDataUrlHarder(json.dataUrl, 700, 0.82);
        e.coverUrl = compressed;
        tryUploadImageToDrive(compressed, `${e.id}-cover.jpg`).then((fileId) => {
          if (!fileId) return;
          const fresh = getEntry(e.id);
          if (!fresh) return;
          fresh.coverDriveId = fileId;
          saveEntry(fresh);
        });
        return;
      }
    } catch (err) {
      console.error('Cover embed failed, falling back to hotlink:', err);
    }
  }
  e.coverUrl = coverUrl;
}

// Yaoi/BL titles are notorious for having several names (English, romanized,
// native-script) floating around. When a reference-platform match gives us a
// different (usually more "official") title, keep every prior name around by
// folding them into Alt Title instead of just discarding them.
function applyTitleSwap(e, sm) {
  if (sm.title && sm.title.trim() && sm.title.trim() !== e.title) {
    const parts = [e.altTitle, e.title, sm.altTitle].map((t) => (t || '').trim()).filter(Boolean);
    e.altTitle = Array.from(new Set(parts)).join(' / ');
    e.title = sm.title.trim();
  } else if (sm.altTitle && !e.altTitle) {
    e.altTitle = sm.altTitle;
  }
}

// Shared by the detail page's own "Use match"/"Dismiss" buttons and the
// quick-review carousel (openMatchReviewCarousel) — takes an entryId
// directly instead of always implicitly acting on STATE.entryId, so the
// carousel can apply/dismiss without navigating to each entry's full page.
async function applySuggestedMatch(entryId) {
  const e = getEntry(entryId);
  const sm = e && e.suggestedMatch;
  if (!sm) return false;
  // #355: was gated on coverIsUserUploaded (only set by the manual file-
  // upload path), so any cover fixed a different way -- e.g. by accepting
  // an earlier match -- had no protection and got silently clobbered by a
  // later re-match/re-confirm (including bad placeholder art some
  // reference sites serve for licensed/delisted titles). Now: once ANY
  // cover exists, only a deliberate re-upload can replace it.
  await applyReferenceCover(e, sm.coverUrl);
  if (sm.url) { e.referenceUrl = sm.url; e.referenceSite = sm.site || 'Anime-Planet'; e.referenceStatus = 'confirmed'; }
  if (sm.summary) e.summaryCache = sm.summary;
  if (sm.tags && sm.tags.length) {
    const merged = new Set([...(e.tags || []), ...sanitizeIncomingTags(sm.tags)]);
    e.tags = Array.from(merged);
  }
  if (!e.author && sm.author) e.author = sm.author;
  if (!e.artist && sm.artist) e.artist = sm.artist;
  applyTitleSwap(e, sm);
  e.suggestedMatch = null;
  e.suggestedMatchDismissed = false;
  await saveEntry(e);
  return true;
}
// Marks the entry so the nightly/manual auto-match sweep won't just turn
// around and re-suggest the exact same match again (this used to be the
// cause of "why do I keep seeing the same suggested match" on other
// devices — the sweep only checked `!e.suggestedMatch`, which a dismissal
// satisfies, so it re-searched and found the same result next time it ran).
async function dismissSuggestedMatch(entryId) {
  const e = getEntry(entryId);
  if (!e) return;
  e.suggestedMatch = null;
  e.suggestedMatchDismissed = true;
  await saveEntry(e);
}

/* ---------------------------------------------------------------------- */
/* Quick-review carousel — a single modal that steps through a queue of    */
/* entries one at a time (Suggested Matches on the homepage, or "missing   */
/* cover/reference" entries in Database review) so you can confirm/reject  */
/* or cross-reference each one and move straight to the next without       */
/* opening and closing each entry's full detail page.                     */
/* ---------------------------------------------------------------------- */
let MATCH_REVIEW_QUEUE = [];
let MATCH_REVIEW_INDEX = 0;

function openMatchReviewCarousel(startEntryId) {
  MATCH_REVIEW_QUEUE = ALL_ENTRIES.filter((e) => e.suggestedMatch).map((e) => e.id);
  if (!MATCH_REVIEW_QUEUE.length) { showToast('No suggested matches to review'); return; }
  const startIdx = MATCH_REVIEW_QUEUE.indexOf(startEntryId);
  MATCH_REVIEW_INDEX = startIdx > -1 ? startIdx : 0;
  renderMatchReviewModal();
}

function renderMatchReviewModal() {
  if (!MATCH_REVIEW_QUEUE.length) { closeModal(); render(); return; }
  if (MATCH_REVIEW_INDEX >= MATCH_REVIEW_QUEUE.length) MATCH_REVIEW_INDEX = MATCH_REVIEW_QUEUE.length - 1;
  const entryId = MATCH_REVIEW_QUEUE[MATCH_REVIEW_INDEX];
  const e = getEntry(entryId);
  if (!e || !e.suggestedMatch) {
    // Handled elsewhere already (or deleted) since the queue was built — drop it and move on.
    MATCH_REVIEW_QUEUE.splice(MATCH_REVIEW_INDEX, 1);
    renderMatchReviewModal();
    return;
  }
  const sm = e.suggestedMatch;
  openModal(`
    <div style="font-size:11px;color:var(--text-dim);margin-bottom:6px;text-transform:uppercase;letter-spacing:.04em;">Suggested Match Review — ${MATCH_REVIEW_INDEX + 1} of ${MATCH_REVIEW_QUEUE.length}</div>
    <h3 style="margin:0 0 8px;">${escapeHtml(e.title)}</h3>
    <div class="match-preview compact">
      ${sm.coverUrl ? `<img src="${escapeHtml(sm.coverUrl)}" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
      <div class="info">
        <strong>${escapeHtml(sm.title || e.title)}</strong>
        ${sm.altTitle ? escapeHtml(sm.altTitle) + '<br>' : ''}
        ${sm.author ? 'By ' + escapeHtml(sm.author) + '<br>' : ''}
        <p style="margin:6px 0 0;">${escapeHtml((sm.summary || '').slice(0, 200))}${(sm.summary || '').length > 200 ? '…' : ''}</p>
      </div>
    </div>
    ${sm.url ? `<div style="margin:6px 0;"><a href="${escapeHtml(sm.url)}" target="_blank" style="font-size:11px;">View on ${escapeHtml(sm.site || 'Anime-Planet')} ↗</a></div>` : ''}
    <div class="modal-actions">
      <button class="btn-ghost" data-carousel-dismiss="1">✗ Dismiss</button>
      <button class="btn-primary" data-carousel-use="1">✓ Use match</button>
    </div>
    <div style="display:flex;justify-content:space-between;gap:6px;margin-top:10px;">
      <button class="ref-btn" data-carousel-prev="1" ${MATCH_REVIEW_INDEX === 0 ? 'disabled' : ''}>‹ Prev</button>
      <button class="ref-btn" data-carousel-open-full="${e.id}">Open full page</button>
      <button class="ref-btn" data-carousel-next="1" ${MATCH_REVIEW_INDEX >= MATCH_REVIEW_QUEUE.length - 1 ? 'disabled' : ''}>Next ›</button>
    </div>
  `);
}

// Pending (unsaved) tag edits for whichever entry is currently open. Clicking a
// tag just toggles it here; nothing is written to the entry until Save Tags.
let TAG_EDIT_STATE = { entryId: null, removed: new Set(), added: [] };
function getTagEditState(entryId) {
  if (TAG_EDIT_STATE.entryId !== entryId) {
    TAG_EDIT_STATE = { entryId, removed: new Set(), added: [] };
  }
  return TAG_EDIT_STATE;
}

function renderTagCloud(e) {
  const ts = getTagEditState(e.id);
  const existing = (e.tags || []).filter((t) => !isHiddenTag(t)).map((t) => ({ t, custom: false }))
    .concat((e.customTags || []).filter((t) => !isHiddenTag(t)).map((t) => ({ t, custom: true })));
  const existingChips = existing.map(({ t, custom }) => {
    const removed = ts.removed.has(t);
    return `<div class="tag-chip ${custom ? 'custom' : ''} ${removed ? 'tag-removed' : ''}" data-toggle-tag="${escapeHtml(t)}" title="Tap to ${removed ? 'keep' : 'remove'}">${escapeHtml(capTag(t))}</div>`;
  });
  const addedChips = ts.added.map((t) => `<div class="tag-chip custom" data-toggle-added="${escapeHtml(t)}" title="Tap to undo">${escapeHtml(capTag(t))} ✕</div>`);
  return existingChips.concat(addedChips).join('') || '<span style="color:var(--text-dim);font-size:12.5px;">No tags yet.</span>';
}

// Plain, non-interactive tag display shown when the Tags panel isn't in edit mode.
// Full alphabetical pool of every known tag, shown as tappable pills so existing
// tags are easy to browse/select on mobile without relying on a fragile autocomplete.
function renderTagPool(e) {
  const ts = getTagEditState(e.id);
  const counts = allTagCounts();
  const allNames = Object.keys(counts).filter((t) => !isHiddenTag(t)).sort((a, b) => a.localeCompare(b));
  if (!allNames.length) return '<span style="color:var(--text-dim);font-size:12.5px;">No tags yet — type one above and press Enter.</span>';
  return allNames.map((t) => {
    const isOriginal = (e.tags || []).includes(t) || (e.customTags || []).includes(t);
    const selected = isOriginal ? !ts.removed.has(t) : ts.added.includes(t);
    return `<span class="tag-pool-chip ${selected ? 'active' : ''}" data-toggle-pool-tag="${escapeHtml(t)}">${escapeHtml(t)}</span>`;
  }).join('');
}

function renderTagCloudReadOnly(e) {
  const all = (e.tags || []).filter((t) => !isHiddenTag(t)).map((t) => ({ t, custom: false }))
    .concat((e.customTags || []).filter((t) => !isHiddenTag(t)).map((t) => ({ t, custom: true })));
  if (!all.length) return '<span style="color:var(--text-dim);font-size:12.5px;">No tags yet.</span>';
  return all.map(({ t, custom }) => `<div class="tag-chip readonly ${custom ? 'custom' : ''}">${escapeHtml(t)}</div>`).join('');
}

// #449: she no longer wants to have to know/open the right section just to
// add a tag ("the user can just start typing the tags they know...they
// don't need to know sections") -- so the per-section "+ add" dropdown
// (one pool per section, filtered to that section's own tags) is replaced
// by ONE shared search+dropdown covering every tag at once, alphabetical,
// full list visible the moment it opens, narrowing live as she types --
// same interaction every other searchable dropdown in the app already
// uses. The shared picker opens off its own dedicated row (TAG_ADD_ALL_KEY)
// placed first, so it reads as "search bar, then the dropdown".
// #450: the already-applied tags below it were still grouped into their
// own per-section pink-header rows at first, per her original "keep the
// sections" request -- but seeing it rendered, she asked to drop that too:
// the left column of section headers was eating most of the width and
// leaving the actual tags cramped into a narrow strip (see her mockup).
// Sections still exist on the backend exactly as before -- sectionForTag/
// TAG_SECTION_OVERRIDES/Manage Sections are all untouched, so organizing
// tags into sections there is still exactly as useful as it was -- this
// function just no longer groups its OWN display by them. Already-applied
// tags now render as one flat, alphabetical row filling the whole width.
const TAG_ADD_ALL_KEY = 'tag:__ALL__';
function renderTagChipsInline(e) {
  const all = (e.tags || []).filter((t) => !isHiddenTag(t)).map((t) => ({ t, custom: false }))
    .concat((e.customTags || []).filter((t) => !isHiddenTag(t)).map((t) => ({ t, custom: true })))
    // #431/#450: Personality tags stay excluded from this container -- they're
    // their own tag bank, already shown under Main Character/Main Lead in
    // Notes, so they shouldn't also show up (flattening the display doesn't
    // change that; Manage Sections still lists Personality tags via
    // tagSectionOrder() directly, unfiltered, so she can still manage them).
    .filter((item) => sectionForTag(item.t) !== 'Personality')
    .sort((a, b) => a.t.localeCompare(b.t));
  const isAddOpen = OPEN_DROPDOWN_ID === TAG_ADD_ALL_KEY;
  // #479: her final word on this -- scrap the chip row from #478 entirely.
  // Order top to bottom, every time (open or closed): header (outside this
  // function) -> this same plain dot-separated hyperlink line of applied
  // tags (always visible now, not just when closed) -> the search/add bar
  // at the very bottom. No standing pool of every tag underneath anymore --
  // see renderTagAddPanelForSection for what replaces it.
  const links = all.map(({ t }) => `<span class="tag-hyperlink" data-tagmgr-view="${escapeHtml(t)}">${escapeHtml(capTag(t))}</span>`).join(' · ');
  const flatRow = `<div class="tag-hyperlink-row">${links || '<span style="color:var(--text-dim);font-size:12.5px;">No tags yet.</span>'}</div>`;
  // #451: styled like an actual search bar now (not a solid pink "+ Add
  // Tag" block) per her follow-up, so it reads as something to click into
  // and start typing right away -- same white/bordered look as the real
  // search input that appears once it's open (.tag-picker-input), just a
  // <button> until then since clicking it is what opens the dropdown. The
  // document-level [data-dd-toggle] click handler flags TAG_ADD_AUTOFOCUS
  // when THIS key is the one being opened, so the real input underneath
  // gets focus() the instant it exists -- no second click needed to start
  // typing, matching "when the user clicks in that space they can start
  // adding tags".
  const addRow = `<div class="tag-section-row dd-wrap">
      ${isAddOpen ? renderTagAddPanelForSection(e, null) : `<button type="button" class="tag-add-search-toggle" data-dd-toggle="${escapeHtml(TAG_ADD_ALL_KEY)}">🔍 Search or add a tag…</button>`}
    </div>`;
  return flatRow + addRow;
}

// #369/#449: the "+ Add Tag" panel -- `sec` null (the only way this is
// called now) means the shared, unsectioned pool: every tag in the app
// except Personality's (those stay in their own bank -- see
// renderDetailTagPool), grouped into its Manage-Sections categories (#452),
// searchable. A brand-new tag typed here (one that doesn't exist anywhere
// yet) is intentionally left unassigned rather than guessed into a section
// -- see the new-tag-input-inline handler's comment -- so it shows up
// flagged in Manage Sections' "Unassigned" bucket for her to sort into a
// real section whenever she gets to it.
// #480: her correction -- the pool stays visible and browsable the moment
// the search bar is clicked/opened, same as it's always worked; #479's only
// actual request was moving the applied-tags hyperlink line to sit above
// the search bar (see renderTagChipsInline), not hiding this pool until she
// types. Typing still narrows it down to matches, same as before.
function renderTagAddPanelForSection(e, sec) {
  return `
    <div class="dd-panel">
      <div class="tag-picker-box">
        <input type="text" id="new-tag-input-inline" class="tag-picker-input" placeholder="Type a tag and press Enter..." autocomplete="off">
      </div>
      <div class="tag-pool" id="detail-tag-pool">
        ${renderDetailTagPool(e, sec) || '<div style="color:var(--text-dim);font-size:12px;padding:4px;">No tags yet.</div>'}
      </div>
    </div>`;
}

// #452: per her request, the shared "all tags" pool (sec === null) is now
// grouped into its Manage-Sections categories with a plain-text divider
// between them -- no header button/dropdown-within-a-dropdown, just a
// label row, same as a native grouped <select>. Sections themselves are
// completely unchanged on the backend (sectionForTag/TAG_SECTION_OVERRIDES/
// Manage Sections) -- this only changes how this one pool displays them.
// Within each section/divider, tags sort by tagAddedOrder() (when she first
// added that tag) instead of alphabetically, also per her request.
function renderDetailTagPool(e, sec) {
  const existingLower = new Set([...(e.tags || []), ...(e.customTags || [])].map((t) => t.toLowerCase()));
  const chipHtml = (t) => `<span class="tag-pool-chip ${existingLower.has(t.toLowerCase()) ? 'active' : ''}" data-toggle-detail-tag="${escapeHtml(t)}">${escapeHtml(capTag(t))}</span>`;
  const all = Object.keys(allTagCounts())
    .filter((t) => !isHiddenTag(t))
    // A specific section (no longer used by the Tags container itself, but
    // still here for anything else that calls this with a real section
    // name) filters to just that section's tags, same as before; the
    // shared "all tags" pool (sec === null) still always excludes
    // Personality -- its own separate tag bank, never mixed in here
    // regardless of section filtering.
    .filter((t) => (sec ? sectionForTag(t) === sec : sectionForTag(t) !== 'Personality'));
  if (sec) {
    return all.sort((a, b) => tagAddedOrder(a) - tagAddedOrder(b)).map(chipHtml).join('');
  }
  const bySection = {};
  all.forEach((t) => { const s = sectionForTag(t); (bySection[s] = bySection[s] || []).push(t); });
  return tagSectionOrder()
    .filter((s) => s !== 'Personality' && bySection[s] && bySection[s].length)
    .map((s) => {
      const tags = bySection[s].slice().sort((a, b) => tagAddedOrder(a) - tagAddedOrder(b));
      return `<div class="tag-pool-section" data-tag-pool-section="${escapeHtml(s)}">
          <div class="tag-pool-section-divider">${escapeHtml(s)}</div>
          ${tags.map(chipHtml).join('')}
        </div>`;
    }).join('');
}

// One-time, per-entry migration: the old per-character semi/uke note
// fields are gone (replaced by a simple name text field under each lead's
// photo in the new combined Notes panel) -- any notes already typed into
// them get folded into the single combined Notes textarea (semi's lines,
// then uke's, then whatever was already in the combined box), each
// merged in as plain lines -- no leading bullet marker. #413: this used to
// re-bullet every line with a "›" marker (replacing the even older 💦 one),
// but that whole leading-glyph convention is retired now that there's a
// real bullet-list button in the notes toolbar, so lines merge in plain,
// with no marker added. Runs silently the first time this entry is opened
// after the redesign; a harmless no-op on every render after that (both
// old fields are blank).
function migrateCharNotesToCombined(e) {
  const oldSemi = (e.semi && e.semi.notes) ? e.semi.notes.trim() : '';
  const oldUke = (e.uke && e.uke.notes) ? e.uke.notes.trim() : '';
  if (!oldSemi && !oldUke) return;
  const toLines = (s) => s.split('\n').map((l) => l.replace(/^[💦›]\s*/u, '').trim()).filter(Boolean);
  const merged = [...toLines(oldSemi), ...toLines(oldUke), ...toLines(e.notes || '')];
  e.notes = merged.join('\n');
  if (e.semi) e.semi.notes = '';
  if (e.uke) e.uke.notes = '';
  saveEntry(e, { silent: true });
}

// One-time, per-entry migration: folds the old single-line "Notes (legacy)"
// text field (only ever shown on non-reading/TV entries) into the combined
// rich-text Notes box above it, then clears the legacy field. Goes in
// BEFORE whatever's already in the combined box, matching the same
// precedent as migrateCharNotesToCombined() above. Runs silently the first
// time this entry is opened after the legacy field is removed; a harmless
// no-op on every render after that (e.legacyNote is blank).
function migrateLegacyNoteToCombined(e) {
  const legacy = (e.legacyNote || '').trim();
  if (!legacy) return;
  // #413: no leading "›" marker anymore -- see migrateCharNotesToCombined's
  // comment just above, same retired convention.
  const legacyHtml = '<div>' + escapeHtml(legacy) + '</div>';
  e.notes = legacyHtml + notesToEditorHtml(e.notes);
  e.legacyNote = '';
  saveEntry(e, { silent: true });
}

function renderDetail(e) {
  if (!e) return `<div class="empty-state">Entry not found.</div>${renderBottomNav('home')}`;
  const isReading = isBookFormat(e);
  migrateCharNotesToCombined(e);
  migrateLegacyNoteToCombined(e);

  // Unconfirmed matching workflow (suggested-match preview, or the plain
  // "not linked yet" cross-reference prompt) lives with the cover image.
  // Once a match is confirmed, that same information becomes the Summary
  // block and moves into the head/details column instead.
  let matchColumnHtml = '';
  let confirmedSummaryHtml = '';
  let crossRefRowHtml = '';
  if (e.referenceUrl && e.referenceStatus === 'confirmed') {
    confirmedSummaryHtml = `
      <div class="field-row" style="margin-top:12px;margin-bottom:18px;">
        <label>Summary</label>
        <div class="summary-text">${escapeHtml(e.summaryCache) || '<em>No summary cached — tap refresh.</em>'}</div>
      </div>`;
  
    crossRefRowHtml = `<div class="cross-ref-row cross-ref-row-compact">
          <a class="ref-btn" href="${escapeHtml(e.referenceUrl)}" target="_blank" rel="noopener noreferrer" title="Open ${escapeHtml(e.referenceSite || 'source')}">↗</a>
          <button class="ref-btn" data-refresh-ref="1" title="Refresh">↻</button>
          <button class="ref-btn" data-open-crossref="1">Change link</button></div>`;
  } else if (e.suggestedMatch) {
    const sm = e.suggestedMatch;
    matchColumnHtml = `
      <div class="match-suggest-box">
        <button class="ref-btn" style="width:100%;margin-bottom:8px;" data-generate-match="1">🔎 Generate Suggested Match</button>
        <div style="font-size:10.5px;color:var(--yellow);text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px;">🔎 Suggested match (${escapeHtml(sm.confidence || 'unconfirmed')})${sm.site ? ' — ' + escapeHtml(sm.site) : ''}</div>
        <div class="match-preview compact">
          ${sm.coverUrl ? `<img src="${escapeHtml(sm.coverUrl)}" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
          <div class="info">
            <strong>${escapeHtml(sm.title || e.title)}</strong>
            ${sm.altTitle ? escapeHtml(sm.altTitle) + '<br>' : ''}
            ${sm.author ? 'By ' + escapeHtml(sm.author) + '<br>' : ''}
            <p style="margin:6px 0 0;">${escapeHtml((sm.summary || '').slice(0, 160))}${(sm.summary || '').length > 160 ? '…' : ''}</p>
          </div>
        </div>
        ${sm.notes ? `<div style="font-size:10.5px;color:var(--text-dim);margin-bottom:6px;">${escapeHtml(sm.notes)}</div>` : ''}
        <div class="modal-actions" style="margin-top:0;">
          <button class="btn-ghost" data-dismiss-suggested="1">Dismiss</button>
          <button class="btn-primary" data-use-suggested="1">✓ Use match</button>
        </div>
        ${sm.url ? `<div style="margin-top:6px;"><a href="${escapeHtml(sm.url)}" target="_blank" style="font-size:11px;">View on ${escapeHtml(sm.site || 'Anime-Planet')} ↗</a></div>` : ''}
      </div>`;
  } else {
    matchColumnHtml = `
      <div class="match-suggest-box">
        <button class="ref-btn" style="width:100%;margin-bottom:8px;" data-generate-match="1">🔎 Generate Suggested Match</button>
        <div style="color:var(--text-dim);font-size:11.5px;margin-bottom:8px;">Not linked to a reference page yet.</div>
        <button class="ref-btn" data-open-crossref="1">🔗 Cross-reference manually</button>
      </div>`;
  }

  // Computed up here (rather than after topFieldsHtml, where it used to
  // live) so the display-mode branch below can drop it directly under the
  // Status pill instead of under the cover thumbnail — per her mockup, the
  // "Currently Read" shelf picker belongs next to Status, not the cover.
  // Used to only render for reading (manhwa/manga) entries — now shared with
  // watching (anime/tv) entries too, just relabeled "Viewing Status" there
  // (see topFieldsHtml below); the underlying shelf options are the same.
  // #411: Shelf/Story Status/Format/Style all converted from native
  // <select>s to the same shared dropdown as everything else in this
  // container, per her "make the information for dropdowns the same
  // across the board" follow-up -- a native <select>'s own text can't be
  // made to match a custom button's font-size/case/alignment reliably
  // across browsers, so sharing one real component is what actually gets
  // them all to look and act identically. Each is strictly single-select
  // (closeOnPick: true) and Shelf always has a value so blankWhenEmpty
  // never actually triggers for it; Status/Format/Style replace their old
  // "—" placeholder option with the same blank-when-empty her Flags rule
  // already established for this container.
  // #454: Shelf/Format/Playlist are now always-visible pill rows instead of
  // click-to-open dropdowns (her aesthetic overhaul). Style dropdown is gone
  // entirely -- B&W/Color are now plain tags under the Format tag-section
  // (see TAG_SECTIONS/TAG_MGR_EXCLUDED_KEYS). Status + Overall rating moved
  // out of Stats and into the Details panel (see topFieldsHtml below).
  const shelfSelect = renderPillRow(SHELVES_READING.map((s) => ({
    value: s, label: shelfLabelForEntry(s, isReading), on: e.shelf === s, dataAttr: `data-shelf-pick="${escapeHtml(s)}"`,
  })));

  // Media type pill row (Manhwa/Manhua/Manga/Novel/Doujinshi/TV Show/Movie) —
  // separate from e.format's Reading/Watching split.
  const mediaFormatSelect = renderPillRow(MEDIA_FORMATS.map((f) => ({
    value: f.value, label: f.label, on: e.mediaFormat === f.value, dataAttr: `data-format-pick="${escapeHtml(f.value)}"`,
  })));

  // #454: Story Status (relocated out of Stats) + Overall rating (relocated
  // out of Stats), now living under the merge/delete buttons here instead.
  // Status is a single-select pill row across one line, same 3 options as
  // before (WIP/Finished/Discontinued), still backed by e.status and the
  // same data-status-pick wiring.
  // #460: her feedback -- the Status row should span the full line item
  // (like Merge/Delete below), not sit at its natural auto-width.
  const statusPillRow = renderPillRow(['WIP', 'Finished', 'Discontinued'].map((s) => ({
    value: s, label: s, on: e.status === s, dataAttr: `data-status-pick="${escapeHtml(s)}"`,
  })), { fullWidth: true });
  // #458: her mockup for this panel -- Status/Rating read as plain bold
  // underlined dark-red text (not the usual filled Stats-style box), and the
  // quality score field is relabeled "Rating" (was "Overall"), rendered as
  // numbered circles instead of blank filled boxes (see renderRatingIcons/
  // .rating-icons below). Order now matches her mockup: fields, then
  // Status/Rating, then the Merge/Delete action buttons last.
  const statusAndRatingHtml = `
      <div class="field-row"><div class="field-plain-label" style="margin-bottom:6px;">Status</div>${statusPillRow}</div>
      <div class="field-row"><div class="field-plain-label" style="margin-bottom:6px;">Rating</div><div class="rating-icons" data-rating="qualityRating">${renderRatingIcons(e.qualityRating)}</div></div>
    `;
  const mergeDeleteHtml = `
      <div class="field-row"><button class="detail-action-pill" data-merge-entry="${e.id}">Merge duplicate</button></div>
      <div class="field-row"><button class="detail-action-pill" data-delete-entry="${e.id}">Delete this entry</button></div>
    `;

  // Display vs. edit mode for the top fields (Title, Alt Title, Novel, Author,
  // Artist, Chapters/Seasons, Status) — toggled by the pencil icon.
  // #458: Title/Alt Title/Novel/Author/Artist read as a plain underlined
  // fill-in-the-blank line (label + line, inline) instead of a boxed input --
  // see .field-line-row/.field-line-input.
  let topFieldsHtml;
  // #460: her feedback -- an <input> can never wrap, so overflow text just
  // scrolled off past the edge instead of dropping to a second line. These
  // are now single-row textareas that auto-grow to a second row when the
  // text doesn't fit (see autosizeFieldLineTextareas, wired after render).
  const fieldLineField = (id, label, value, placeholder) => `<div class="field-row field-line-row"><label>${escapeHtml(label)}</label><textarea rows="1" class="field-line-input" id="${escapeHtml(id)}"${placeholder ? ` placeholder="${escapeHtml(placeholder)}"` : ''}>${escapeHtml(value)}</textarea></div>`;
  topFieldsHtml = isReading ? `
      ${fieldLineField('edit-title', 'Title', e.title)}
      ${fieldLineField('edit-altTitle', 'Alt title', e.altTitle || '', 'Other names this goes by...')}
      ${fieldLineField('edit-novelAuthor', 'Novel (author)', e.novelAuthor || '')}
      ${fieldLineField('edit-author', 'Author', e.author || '')}
      ${fieldLineField('edit-artist', 'Artist', e.artist || '')}
      ${statusAndRatingHtml}
      ${mergeDeleteHtml}
    ` : `
      ${fieldLineField('edit-title', 'Title', e.title)}
      ${fieldLineField('edit-altTitle', 'Alt title', e.altTitle || '', 'Other names this goes by...')}
      ${statusAndRatingHtml}
      ${mergeDeleteHtml}
    `;


  const detailNeighbors = detailBrowseNeighbors(e.id);

  return `
    ${detailNeighbors.prev ? `<button class="detail-nav-arrow detail-nav-prev" data-open-entry="${escapeHtml(detailNeighbors.prev)}" title="Previous result">‹</button>` : ''}
    ${detailNeighbors.next ? `<button class="detail-nav-arrow detail-nav-next" data-open-entry="${escapeHtml(detailNeighbors.next)}" title="Next result">›</button>` : ''}
    <div class="detail-header">
      <div class="detail-header-row">

        <h2>${escapeHtml(e.title)}</h2>
        <span id="save-status-indicator" class="save-status-indicator ${SAVE_STATUS}">${SAVE_STATUS === 'saving' ? '💾 Saving…' : SAVE_STATUS === 'saved' ? '✅ Saved' : ''}</span>
      </div>
      <div class="detail-actions-row">
        </div>
      </div>
    </div>
    <div class="journal">

      <!-- 1. Cover + details -->
      <div class="panel">
        <div class="panel-title-row" data-collapsible="1" style="margin-bottom:8px;">
          <div class="panel-title" style="margin:0;">Rating</div>
        </div>
        <div class="split-row">
          <div>
            <label style="cursor:pointer;display:block;">
              <div class="cover-slot">${e.coverUrl ? `<img src="${escapeHtml(e.coverUrl)}" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='${themeIcon()}'">` : themeIcon()}</div>
              <input type="file" accept="image/*" style="display:none" id="cover-upload-input">
            </label>
            ${crossRefRowHtml}
          </div>
          <div>
            ${topFieldsHtml}
          </div>
        </div>
        <div class="details-summary-full" style="margin-top:12px;">
            ${confirmedSummaryHtml}
            ${matchColumnHtml ? `<div class="field-row" style="margin-top:12px;margin-bottom:18px;"><label>Summary</label>${matchColumnHtml}</div>` : ''}
        </div>
        <div class="reading-link-row reading-link-row-full">
          <div class="reading-chapter-col">
            <label>Chapter</label>
            <input type="text" class="chapter-pill-input" id="current-chapter-input" placeholder="—" value="${escapeHtml(e.currentChapter || '')}">
          </div>
          <div class="field-row" style="flex:1;min-width:0;margin-bottom:0;">
            ${e.readingLink
              ? `<a href="${escapeHtml(e.readingLink)}" target="_blank" rel="noopener noreferrer" class="reading-link-value">${escapeHtml(e.readingLink)}</a>`
              : `<input type="text" id="reading-link-input" placeholder="Paste the link where you're ${isReading ? 'reading' : 'viewing'} this...">`}
          </div>
          ${e.readingLink ? `<button class="icon-btn-inline reading-link-clear" data-clear-reading-link="1" title="Remove link">✕</button>` : ''}
        </div>
        </div>

      <!-- 1c. Stats -->
      <div class="panel">
        <div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;">
          <div class="panel-title" style="margin:0;">Stats</div>
        </div>
        <div class="stats-rows">
        <!-- #454: Shelf/Format/Playlist are now always-visible pill rows.
             Story Status and Overall rating moved into the Details panel
             (below merge/delete); Style dropdown is gone -- B&W/Color are
             plain tags under the Format tag-section now. #457: styled like
             a Manage Tags section (title/divider/pills), dividers between
             each the same way Manage Tags separates its own sections. -->
        ${statsPillRowHtml('Shelf', shelfSelect)}
        <div class="stats-section-divider"></div>
        ${statsPillRowHtml('Format', mediaFormatSelect)}
        <div class="stats-section-divider"></div>
        ${statsCollectionRowHtml(e, 'playlist')}
        </div>
      </div>

      <!-- 3. Notes -->
      <div class="panel">
        <div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;">
          <div class="panel-title" style="margin:0;">Notes</div>
        </div>
        <!-- #457: her follow-up -- back to the pre-#432 stacked "landscape"
             orientation (full-width blocks, photo+title on the left, the
             rest of the row to its right), Main Lead on top and Main
             Character below, to give the now much busier Personality
             hyperlink/pill area (#456) the full container width to wrap in
             instead of being squeezed into a half-width column. Reuses the
             original .notes-lead-cols-h/-block-h/-top-row/-body-h/-title-h/
             -nameage-row-h/-photo-h/-buttons-h classes from the #402-era
             layout (never removed from the CSS) -- only the attribute
             content inside .notes-lead-buttons-h is new (renderLeadAttributePills,
             #454/#456's pill+hyperlink UI, in place of the old
             renderLeadPickDropdown rows that layout used to hold). -->
        <div class="notes-lead-cols-h">
          <!-- #469: her call -- Main Character on top, Main Lead underneath
               (was the reverse). -->
          <div class="notes-lead-block-h" data-flag="${e.uke.flag || ''}">
            <div class="notes-lead-top-row">
              <div class="notes-lead-title-h">MAIN CHARACTER</div>
              <div class="notes-lead-nameage-row-h">
                <input type="text" class="lead-name-input" placeholder="name text field" data-lead-name="uke" value="${escapeHtml(e.uke.name || '')}">
                <input type="text" class="lead-age-input" placeholder="age" data-lead-age="uke" value="${escapeHtml(e.uke.age || '')}">
              </div>
            </div>
            <div class="notes-lead-body-h">
              <label class="char-photo-slot polaroid-frame notes-lead-photo-h" style="cursor:pointer;">
                ${renderCharPhoto(e.uke.photo)}
                <input type="file" accept="image/*" style="display:none" data-char-photo="uke">
              </label>
              <div class="notes-lead-buttons-h">
                ${renderLeadAttributePills('uke', e)}
              </div>
            </div>
          </div>
          <div class="notes-lead-block-h" data-flag="${e.semi.flag || ''}">
            <div class="notes-lead-top-row">
              <div class="notes-lead-title-h">MAIN LEAD</div>
              <div class="notes-lead-nameage-row-h">
                <input type="text" class="lead-name-input" placeholder="name text field" data-lead-name="semi" value="${escapeHtml(e.semi.name || '')}">
                <input type="text" class="lead-age-input" placeholder="age" data-lead-age="semi" value="${escapeHtml(e.semi.age || '')}">
              </div>
            </div>
            <div class="notes-lead-body-h">
              <label class="char-photo-slot polaroid-frame notes-lead-photo-h" style="cursor:pointer;">
                ${renderCharPhoto(e.semi.photo)}
                <input type="file" accept="image/*" style="display:none" data-char-photo="semi">
              </label>
              <div class="notes-lead-buttons-h">
                ${renderLeadAttributePills('semi', e)}
              </div>
            </div>
          </div>
        </div>

        <!-- #472: her follow-up -- the standalone Tags panel (previously
             "1a2. Tags" above) retired entirely; its search bar + applied-
             tags display move in here instead, right above the notes
             toolbar/editor, under their own centered/underlined sub-header.
             Always visible (no collapse toggle, unlike the old panel's
             title row) -- same .tag-sections markup/width (100%) as before,
             just a new home for it. -->
        <div class="notes-tags-section">
          <div class="notes-tags-title">Tags</div>
          <div class="tag-sections">${renderTagChipsInline(e)}</div>
        </div>

        <div class="notes-toolbar">
          <button type="button" class="notes-fmt-btn" data-notes-cmd="bold" title="Bold"><b>B</b></button>
          <button type="button" class="notes-fmt-btn" data-notes-cmd="italic" title="Italic"><i>I</i></button>
          <button type="button" class="notes-fmt-btn" data-notes-cmd="underline" title="Underline"><u>U</u></button>
          <button type="button" class="notes-fmt-btn" data-notes-cmd="insertUnorderedList" title="Bullet list">• List</button>
        </div>
        <div id="user-notes" class="notes-editor" contenteditable="true" data-placeholder="Your thoughts...">${notesToEditorHtml(e.notes)}</div>
      </div>

      <!-- 7. Images (screencaps, character photos — always attached to this read) -->
      <div class="panel">
        <div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;">
          <div class="panel-title" style="margin:0;">Images</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
          <label class="upload-btn" style="flex:1;">📎 Add photo(s)<input type="file" accept="image/*" multiple id="screencap-input"></label>
        </div>
        ${(() => {
          const capsList = e.screencaps || [];
          const missingCount = capsList.filter((s) => !s).length;
          const hint = missingCount > 0
            ? `<div style="font-size:12px;opacity:0.75;margin-bottom:8px;">⏳ Restoring ${missingCount} of ${capsList.length} image(s) from Google Drive — this happens automatically in the background and can take anywhere from a few seconds to a couple minutes per image depending on your connection.</div>`
            : "";
          return hint;
        })()}
        <div class="image-masonry screencap-dropzone" id="screencap-dropzone">
          ${(e.screencaps || []).map((src, i) => src
            ? `<div class="masonry-item"><img src="${src}" data-view-screencap="${i}" loading="lazy"><button class="del" data-del-screencap="${i}">✕</button></div>`
            : `<div class="masonry-item" title="Restoring from Google Drive — usually resolves within a couple minutes."><div class="cover-placeholder" style="height:100%;">⏳</div></div>`
          ).join("")}
        </div>
        ${!(e.screencaps || []).length ? `<div class="empty-state" style="padding:16px 0;">No images yet — drag and drop, or tap "Add photo(s)".</div>` : ''}
      </div>

      <div class="panel">
        <div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;">
          <div class="panel-title" style="margin:0;">Similar</div>
        </div>
        <div style="position:relative;margin-bottom:10px;">
          <input type="text" id="similar-search-input" class="tag-picker-input" placeholder="Search your library to link a similar read..." autocomplete="off">
          <div id="similar-search-results" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:5;background:var(--bg-card);border:2px solid var(--pink-mid);border-top:none;border-radius:0 0 10px 10px;max-height:280px;overflow-y:auto;padding:8px;box-sizing:border-box;"></div>
        </div>
        <div class="cover-grid" id="similar-grid">
          ${(e.similarIds || []).map((sid) => {
            const s = getEntry(sid);
            if (!s) return '';
            const coverSrc = s.coverUrl || (s.suggestedMatch ? s.suggestedMatch.coverUrl : null);
            const cover = coverSrc
              ? `<img src="${escapeHtml(coverSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='<div class=\'cover-placeholder\'>${themeIcon()}</div>'">`
              : `<div class="cover-placeholder">${themeIcon()}</div>`;
            return `<div class="cover-card">
              <div class="cover-thumb" data-view-similar="${escapeHtml(sid)}">
                ${cover}
                <button data-remove-similar="${escapeHtml(sid)}" title="Remove from Similar" style="position:absolute;top:5px;right:5px;width:22px;height:22px;border-radius:0;background:rgba(0,0,0,.6);color:#fff;border:none;font-size:12px;z-index:3;cursor:pointer;">✕</button>
              </div>
              <div class="cover-title">${escapeHtml(s.title)}</div>
              ${s.author ? `<div class="cover-sub">${escapeHtml(formatNames(s.author))}</div>` : ''}
            </div>`;
          }).join('') || '<div class="empty-state" style="grid-column:1 / -1;padding:16px 0;">No similar reads linked yet.</div>'}
        </div>
      </div>

    </div>
    ${renderBottomNav('home')}
  `;
}

/* ---------------------------------------------------------------------- */
/* DATABASE / REFERENCE VIEW                                              */
/* ---------------------------------------------------------------------- */

function needsReview(e) {
  // Anything missing both a real cover and a confirmed reference link should be
  // looked at, whether or not a suggested match already exists for it.
  return !e.coverUrl && !e.referenceUrl;
}

function renderDatabase() {
  const rows = ALL_ENTRIES.slice().sort((a, b) => a.title.localeCompare(b.title));
  const dupCount = findDuplicateGroups().length;

  return `
    <div class="app-header">
      <div class="brand-row">
        <h1>🗂️ Database Mode</h1>
      </div>
    </div>
    <main>
      ${renderHistoryPanel()}
      <div class="panel" style="margin-bottom:14px;">
        <div class="panel-title-row" data-collapsible="1" style="margin-bottom:10px;">
          <div class="panel-title" style="margin:0;">Account Information</div>
        </div>
        <div class="account-panel" style="border:none;box-shadow:none;padding:0;background:none;">
        <div class="account-info">
          <div class="account-label">Synced account</div>
          <div class="account-email">${escapeHtml(CURRENT_USER ? CURRENT_USER.email : '')}</div>
        </div>
        <button class="icon-btn-inline" data-sign-out="1" title="Sign out">Sign Out</button>
      </div>
      <div class="account-panel" style="border:none;box-shadow:none;padding:0;background:none;flex-direction:column;align-items:stretch;gap:8px;">
        <div class="account-label">Theme</div>
        ${THEME_MODE
          ? `<div style="font-size:14px;">${THEME_MODE === 'sfw' ? '💕 SFW' : '💦 NSFW'}</div>`
          : `<button class="ref-btn" data-open-theme-picker="1">🎨 Choose your theme (one-time)</button>`}
        ${isAdmin() ? `<button class="ref-btn" data-preview-theme-picker="1">🔍 Preview new-user theme screen</button>` : ''}
        ${isAdmin() ? `<button class="ref-btn" data-preview-crossref-modal="1">🔍 Preview cross-reference popup</button>` : ''}
        <!-- #454: removed the Page Background color-picker chip row per her
             aesthetic-overhaul instructions -- there's one fixed palette
             now, not a user-selectable background. -->
      <div class="field-row">
        <label>Google Drive</label>
        <div style="display:flex;align-items:center;gap:8px;">
          ${(DRIVE_NEEDS_RECONNECT || (CURRENT_USER && !driveTokenValid()))
            ? `<span style="color:var(--red-flag);font-weight:600;">⚠️ Disconnected</span><button type="button" data-reconnect-drive-account="1" class="ref-btn">Reconnect</button>`
            : `<span style="color:var(--green-flag);font-weight:600;">✅ Connected</span>`}
        </div>
      </div>
      </div>
      
      </div>
      <div class="panel" style="margin-bottom:14px;">
        <div class="panel-title">Data Cleanup Tools</div>
        <div class="export-row">
          <button class="ref-btn" data-nav="missingInfo">🖼️ Missing cover/summary (${missingInfoEntries().length})</button>
          <button class="ref-btn" data-nav="duplicates">🧬 Review duplicates (${dupCount})</button>
        </div>
        <p style="font-size:11px;color:var(--text-dim);margin:6px 0 0;">Missing cover/summary: every read with no cover or no summary yet — open one and use the side arrows to step through them while you fill them in (Cross-reference on the read does the lookup). Duplicates: possible duplicate titles, flagged automatically.</p>
        ${IMAGE_BACKFILL.running ? `
          <div class="export-row" style="margin-top:8px;">
            <div style="flex:1;font-size:12.5px;color:var(--text-dim);">☁️ Uploading ${IMAGE_BACKFILL.checked}/${IMAGE_BACKFILL.total} — ${IMAGE_BACKFILL.uploaded} sent to Drive so far</div>
            <button class="ref-btn" data-stop-image-backfill="1">Stop</button>
          </div>
        ` : `
          <div class="export-row" style="margin-top:8px;">
            <button class="ref-btn" data-run-image-backfill="1">☁️ Upload local-only images to Drive (${imageBackfillCandidates().length} pending)</button>
          </div>
          <p style="font-size:11px;color:var(--text-dim);margin:6px 0 0;">Images added before Drive was hooked up (or while it was disconnected) only ever saved on the device that added them. This pushes anything still local-only up to your Drive so other devices can finally pull it down. Requires Google Drive to be connected.</p>
        `}
      </div>
      ${(() => {
        const failedUploads = imageBackfillCandidates();
        if (!failedUploads.length) return '';
        return `
      <div class="panel" style="margin-bottom:14px;">
        <div class="panel-title">📤 Failed Uploads (${failedUploads.length})</div>
        <p style="font-size:11px;color:var(--text-dim);margin:0 0 8px;">These are only saved on this device — usually because the file was too large to back up to Google Drive/the cloud on the first try. Compress & Retry shrinks it down and tries again.</p>
        <div style="display:flex;flex-wrap:wrap;gap:10px;">
          ${failedUploads.map(renderFailedUploadCard).join('')}
        </div>
      </div>
        `;
      })()}
      ${renderSettingsPanel()}
      <!-- #454: the full export/import data table UI is gone per her
           aesthetic-overhaul instructions -- just the two buttons remain. -->
      <div class="export-row">
        <button class="ref-btn" data-export-csv="1">⬇ Export CSV</button>
        <button class="ref-btn" data-import-csv="1">⬆ Import CSV</button>
        <input type="file" id="import-csv-file" accept=".csv,text/csv" style="display:none;">
        <span style="color:var(--text-dim);font-size:12.5px;align-self:center;">${rows.length} total entries</span>
      </div>
    </main>
    ${renderBottomNav('database')}
  `;
}

// #481: her request -- a new "History" container in Database mode: pick a
// date range and pull up everything finished (Completed or Discontinued,
// per her answer -- see FINISHED_SHELVES) in that window, newest-first.
// Built retroactively on top of entry.completedAt, which already existed
// for ordering the homepage's Completed shelf -- runCompletedAtBackfillOnce()
// (run once at boot, see its own comment) stamps a sensible fallback value
// onto every already-finished read that predates this feature, so her
// existing library shows up here without her having to re-save anything by
// hand. No results render until both ends of the range are picked -- this
// is a lookup tool, not a feed of her whole history by default.
// #482: her follow-up -- display it the same way the homepage's own shelf
// containers do (collapsible panel header, cover-image grid), not the
// Database page's plain text-row list style used for things like Duplicate
// Review. Mirrors homeSectionHtml()'s exact markup/classes (panel,
// home-section-title/-body, home-section-chevron) so the collapse/expand
// toggle and its persistence (HOME_COLLAPSED_SECTIONS, [data-toggle-home-
// section] -- wired generically, not view-gated) work exactly like every
// homepage section's. Written out separately rather than calling
// homeSectionHtml() directly because that helper always wraps its whole
// body in `.cover-grid` -- fine for a pure grid of covers, but this panel's
// body also has the date-range inputs and status text sitting above the
// grid, which would otherwise get squeezed in as grid cells themselves.
function renderHistoryPanel() {
  const rowId = 'row-db-history';
  const collapsed = HOME_COLLAPSED_SECTIONS.has(rowId);
  const hasRange = !!(HISTORY_FROM && HISTORY_TO);
  const items = hasRange ? historyMatchingEntries() : [];
  // #485: her follow-up -- the in-place "Show all" expansion (#483) still
  // got clipped, because expanding inside this same .home-section-body
  // doesn't change that it has a fixed max-height/overflow:hidden (the real
  // ceiling turned out to be that CSS, not HOME_SECTION_CAP). Same fix she
  // already uses for Playlists: a capped preview in the container, with a
  // "View all results" link that takes her to its own dedicated page
  // (renderHistoryFullPage) that isn't boxed into the collapsible panel at
  // all -- same shape as renderCollectionPage's cover-grid page. The old
  // HISTORY_EXPANDED in-place flag is no longer used for this.
  const shown = items.slice(0, HOME_SECTION_CAP);
  const viewAllBtn = items.length > HOME_SECTION_CAP
    ? `<button type="button" class="ref-btn home-show-all-btn" data-history-view-all="1">View all ${items.length} results ›</button>`
    : '';
  return `
    <div class='panel home-section-panel'>
      <div class='panel-title-row home-section-title' data-toggle-home-section='${rowId}' style='cursor:pointer;'>
        <div class='panel-title'><span class='home-section-chevron'>${collapsed ? '▸' : '▾'}</span> 📜 History <span style='opacity:.7;font-weight:600;'>(${items.length})</span></div>
      </div>
      <div class='home-section-body ${collapsed ? 'collapsed' : ''}' id='${rowId}'>
        <p style="font-size:11px;color:var(--text-dim);margin:0 0 8px;">Pick a date range to see everything you finished (Completed or Discontinued) in that window, newest first.</p>
        <div class="export-row">
          <input type="date" id="history-from-input" value="${escapeHtml(HISTORY_FROM)}" style="flex:1;">
          <input type="date" id="history-to-input" value="${escapeHtml(HISTORY_TO)}" style="flex:1;">
        </div>
        ${hasRange ? renderHistoryFilterRow() : ''}
        ${!hasRange
          ? '<p style="font-size:12px;color:var(--text-dim);margin:10px 0 0;">Pick both a start and end date above to see your reading history for that range.</p>'
          : !items.length
            ? '<p style="font-size:12px;color:var(--text-dim);margin:10px 0 0;">Nothing finished in that range (with the current filters).</p>'
            : `<div class='cover-grid' style="margin-top:10px;">${shown.map(renderHistoryCoverCard).join('')}</div>${viewAllBtn}`}
      </div>
    </div>`;
}

// #485: her request -- "View all results" takes her to a dedicated page with
// every filtered History result, not boxed into the Database panel's fixed-
// height collapsible body (which is what was still clipping the in-place
// "Show all" expansion). Same shape as renderCollectionPage: full-width
// cover-grid under its own header, reached via navigate('history').
function renderHistoryFullPage() {
  const items = HISTORY_FROM && HISTORY_TO ? historyMatchingEntries() : [];
  DETAIL_NAV_LIST = items.map((e) => e.id);
  const rangeLabel = HISTORY_FROM && HISTORY_TO
    ? `${new Date(HISTORY_FROM + 'T00:00:00').toLocaleDateString()} – ${new Date(HISTORY_TO + 'T00:00:00').toLocaleDateString()}`
    : '';
  const body = items.length
    ? `<div class="cover-grid">${items.map(renderHistoryCoverCard).join('')}</div>`
    : `<div class="empty-state">Nothing finished in that range (with the current filters).</div>`;
  return `
    <div class="app-header">
      <div class="brand-row"><h1>📜 History</h1></div>
      <div style="color:var(--text-dim);font-size:12px;padding:0 2px;">${items.length} read${items.length === 1 ? '' : 's'}${rangeLabel ? ' · ' + escapeHtml(rangeLabel) : ''}</div>
    </div>
    <main>${body}</main>
    ${renderBottomNav('database')}`;
}

// #483: her request -- filter History's results the same way the homepage
// filters its shelves. Same renderDropdownToggle/renderSearchablePickDropdown
// components the homepage uses (so it looks and behaves identically), just
// reading/writing HISTORY_FILTERS and its own dd-wrap keys (hist-*) instead
// of STATE and the homepage's home-* keys -- see HISTORY_FILTERS' own
// comment for why this is a separate, independent set of picks.
function renderHistoryFilterRow() {
  const shelfChips = `<div class="filter-dropdown-col">${renderDropdownToggle('hist-shelf', 'Shelf', SHELVES_READING.map((s) => ({
    value: s, label: shelfLabel(s), on: HISTORY_FILTERS.shelf === s, dataAttr: `data-hist-shelf-pick="${escapeHtml(s)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  const storyStatusChips = `<div class="filter-dropdown-col">${renderDropdownToggle('hist-status', 'Story Status', ['WIP', 'Finished', 'Discontinued'].map((s) => ({
    value: s, label: s, on: HISTORY_FILTERS.storyStatus === s, dataAttr: `data-hist-status-pick="${escapeHtml(s)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  const mediaFormatChips = `<div class="filter-dropdown-col">${renderDropdownToggle('hist-format', 'Format', MEDIA_FORMATS.map((f) => ({
    value: f.value, label: f.label, on: HISTORY_FILTERS.mediaFormat === f.value, dataAttr: `data-hist-format-pick="${escapeHtml(f.value)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  const histTagsOpen = OPEN_DROPDOWN_ID === 'hist-tags';
  const allTags = topTags(ALL_ENTRIES);
  const tagMsPanel = allTags.map((t) => `<span class="tag-pool-chip ${HISTORY_FILTERS.tagFilters.includes(t) ? 'active' : ''}" data-toggle-hist-tag="${escapeHtml(t)}">${escapeHtml(capTag(t))}</span>`).join('');
  const tagMultiselect = `
    <div class="filter-dropdown-col tag-multiselect dd-wrap">
      <button type="button" class="tag-ms-toggle cyan-ms-toggle dd-toggle ${histTagsOpen ? 'active' : ''}" data-dd-toggle="hist-tags">🏷️ Tags${HISTORY_FILTERS.tagFilters.length ? ` (${HISTORY_FILTERS.tagFilters.length})` : ''} <span class="chevron">${histTagsOpen ? '▴' : '▾'}</span></button>
      ${histTagsOpen ? `<div class="dd-panel" id="hist-tag-ms-panel">
        <div class="tag-picker-box">
          <input type="text" id="hist-tag-filter-search" class="tag-picker-input" placeholder="Search tags...">
        </div>
        <div class="tag-pool" id="hist-tag-pool">
          ${tagMsPanel || '<div style="color:var(--text-dim);font-size:12px;padding:4px;">No tags yet.</div>'}
        </div>
        ${HISTORY_FILTERS.tagFilters.length ? `<button class="ref-btn" style="width:100%;margin-top:6px;" data-hist-tag-ms-clear="1">Clear selected</button>` : ''}
      </div>` : ''}
    </div>`;
  const playlistOptions = activeCollectionsOfKind('playlist').slice().sort((a, b) => a.name.localeCompare(b.name));
  const playlistChips = `<div class="filter-dropdown-col">${renderSearchablePickDropdown('hist-playlist', 'Playlist', playlistOptions.map((c) => ({
    value: c.id, label: c.name, on: HISTORY_FILTERS.playlistFilter === c.id, dataAttr: `data-hist-playlist-pick="${escapeHtml(c.id)}"`,
  })), { blankWhenEmpty: false, closeOnPick: true, searchInputId: 'hist-playlist-search', poolId: 'hist-playlist-pool', placeholder: 'Type to find a playlist…' })}</div>`;
  const linkStatusChip = `<div class="filter-dropdown-col">${renderDropdownToggle('hist-linkstatus', 'Link Status', [
    { value: 'linked', label: 'Linked', on: HISTORY_FILTERS.linkFilter, dataAttr: 'data-hist-linkstatus-pick="linked"' },
    { value: 'unlinked', label: 'Unlinked', on: HISTORY_FILTERS.noLinkFilter, dataAttr: 'data-hist-linkstatus-pick="unlinked"' },
  ], { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  // #484: her request -- same Rating dropdown as the homepage, same spot
  // (Tags' old position on this row), with Tags bumped to its own row below.
  const ratingChips = `<div class="filter-dropdown-col">${renderDropdownToggle('hist-rating', 'Rating', [1, 2, 3, 4, 5].map((n) => ({
    value: n, label: n === 5 ? '5' : `${n}+`, on: HISTORY_FILTERS.rating === n, dataAttr: `data-hist-rating-pick="${n}"`,
  })), { blankWhenEmpty: false, closeOnPick: true })}</div>`;
  return `
    <div style="text-align:center;margin-top:10px;">
      <button class="filters-toggle-btn" data-toggle-history-filters="1">${HISTORY_FILTERS_COLLAPSED ? '▸ Show Filters' : '▴ Hide Filters'}</button>
      <div class="filters-collapsible ${HISTORY_FILTERS_COLLAPSED ? 'collapsed' : ''}" id="history-filters-collapsible">
        <div class="filter-dropdown-row">${shelfChips}${storyStatusChips}${mediaFormatChips}</div>
        <div class="filter-dropdown-row">${ratingChips}${linkStatusChip}${playlistChips}</div>
        <div class="filter-dropdown-row">${tagMultiselect}</div>
      </div>
    </div>`;
}

function historyMatchingEntries() {
  const fromTime = new Date(HISTORY_FROM + 'T00:00:00').getTime();
  const toTime = new Date(HISTORY_TO + 'T23:59:59.999').getTime();
  if (isNaN(fromTime) || isNaN(toTime)) return [];
  const playlistColl = HISTORY_FILTERS.playlistFilter ? COLLECTIONS[HISTORY_FILTERS.playlistFilter] : null;
  const playlistIds = playlistColl ? new Set(collectionMembers(playlistColl).map((e) => e.id)) : null;
  return ALL_ENTRIES
    .filter((e) => FINISHED_SHELVES.includes(e.shelf) && e.completedAt)
    .map((e) => ({ e, t: new Date(e.completedAt).getTime() }))
    .filter(({ t }) => !isNaN(t) && t >= fromTime && t <= toTime)
    .filter(({ e }) => {
      if (HISTORY_FILTERS.shelf !== 'ALL' && e.shelf !== HISTORY_FILTERS.shelf) return false;
      if (HISTORY_FILTERS.storyStatus && e.status !== HISTORY_FILTERS.storyStatus) return false;
      if (HISTORY_FILTERS.mediaFormat && e.mediaFormat !== HISTORY_FILTERS.mediaFormat) return false;
      if (HISTORY_FILTERS.tagFilters.length) {
        const allTags = [...(e.tags || []), ...(e.customTags || [])];
        if (!HISTORY_FILTERS.tagFilters.some((t) => allTags.includes(t))) return false;
      }
      if (HISTORY_FILTERS.linkFilter && !e.readingLink) return false;
      if (HISTORY_FILTERS.noLinkFilter && e.readingLink) return false;
      if (HISTORY_FILTERS.rating && (e.qualityRating || 0) < HISTORY_FILTERS.rating) return false;
      if (playlistIds && !playlistIds.has(e.id)) return false;
      return true;
    })
    .sort((a, b) => b.t - a.t)
    .map(({ e }) => e);
}

// Same card shape as renderCoverCard() (homepage/database cover grids), with
// one addition per her correction: the date it was finished sits below both
// the cover image AND the title (not between them) -- cover, then title,
// then the completed date as its own line underneath.
function renderHistoryCoverCard(e) {
  const cover = e.coverUrl
    ? `<img src="${escapeHtml(e.coverUrl)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='<div class=\\'cover-placeholder\\'>${themeIcon()}</div>'">`
    : `<div class="cover-placeholder">${themeIcon()}</div>`;
  const dateStr = new Date(e.completedAt).toLocaleDateString();
  return `
    <div class="cover-card" data-open-entry="${escapeHtml(e.id)}">
      <div class="cover-thumb">${cover}</div>
      <div class="cover-title">${escapeHtml(e.title)}</div>
      <div class="cover-sub">${dateStr} · ${escapeHtml(shelfLabel(e.shelf))}</div>
    </div>`;
}

// Pulled out of the old ⚙️ gear-icon modal into its own always-visible panel
// in Database mode, per user request — it was easy to forget the gear icon
// existed at all, and this settings content (proxy URL, Get Info bookmarklet)
// is squarely a "data cleanup tools" adjacent concern anyway.
// #454: redesigned to match her Settings mockup -- one bold header LINE
// holding both "Cross Reference Proxy URL" and the "Get Info" button label,
// with everything else (the explanatory copy, setup steps) as plain,
// non-bold text underneath. Same fields/behavior, just restyled.
function renderSettingsPanel() {
  return `
    <div class="panel" style="margin-bottom:14px;">
      <div class="panel-title">⚙️ Settings</div>
      <div class="settings-bold-header">Cross Reference Proxy URL &nbsp;·&nbsp; Get Info</div>
      <div class="field-row">
        <label>Your Apps Script web app URL</label>
        <input type="text" id="proxy-url-input" value="${escapeHtml(getProxyUrl())}" placeholder="https://script.google.com/macros/s/.../exec">
      </div>
      <p style="font-weight:300;font-size:11.5px;color:var(--text-dim);margin:0 0 12px;">This is only used when you tap "Cross-reference" on an entry — it fetches the Anime-Planet page server-side so the app can read the summary/cover. No reading data is ever sent out.</p>
      <div style="border-top:1px solid var(--border);padding-top:12px;">
        <p style="font-weight:300;font-size:11.5px;color:var(--text-dim);margin:0 0 10px;">You'll only need the Get Info button occasionally — mainly when adding a brand-new title, or when cleaning up entries in Database mode. It's a free workaround for when the automatic fetch fails.</p>
        <p style="font-weight:300;font-size:12px;margin:0 0 4px;">Set up once:</p>
        <p style="font-weight:300;font-size:11.5px;color:var(--text-dim);margin:0 0 4px;">On a computer: drag this button up to your bookmarks bar. <a href="${bookmarkletHref()}" class="ref-btn" style="display:inline-block;text-decoration:none;">💾 Get Info</a></p>
        <p style="font-weight:300;font-size:11.5px;color:var(--text-dim);margin:0 0 8px;">On a phone: save any page as a bookmark, then open that bookmark's settings and paste the code below over its URL.</p>
        <textarea readonly style="width:100%;height:60px;font-size:10px;font-family:monospace;" onclick="this.select()">${escapeHtml(bookmarkletHref())}</textarea>
        <p style="font-weight:300;font-size:12px;margin:10px 0 4px;">Each time you need it:</p>
        <ol style="font-weight:300;font-size:11.5px;color:var(--text-dim);margin:0 0 0 18px;padding:0;">
          <li>Open the title's page on Anime-Planet, MangaGo, or Dramadex (for AI BL titles).</li>
          <li>Tap your "Get Info" bookmark.</li>
          <li>Come back to Yaoi Journal, open that entry, tap Cross-reference → Paste from clipboard.</li>
        </ol>
      </div>
    </div>
  `;
}

/* ---------------------------------------------------------------------- */
/* BULK SUGGESTED-MATCH REVIEW                                            */
/* ---------------------------------------------------------------------- */

function renderReviewCard(e) {
  const sm = e.suggestedMatch;
  const cover = (sm && sm.coverUrl)
    ? `<img src="${escapeHtml(sm.coverUrl)}" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='<div class=\\'cover-placeholder\\'>${themeIcon()}</div>'">`
    : `<div class="cover-placeholder">${themeIcon()}</div>`;
  return `
    <div class="panel review-card" data-entry="${e.id}">
      <div class="review-card-row">
        <div class="cover-thumb" style="width:78px;flex:0 0 78px;">${cover}</div>
        <div class="review-card-info">
          <strong>${escapeHtml(e.title)}</strong>
          <div style="font-size:11px;color:var(--text-dim);margin:2px 0 4px;">${isBookFormat(e) ? '📖' : '📺'} ${escapeHtml(e.shelf)}${e.author ? ' · ' + escapeHtml(formatNames(e.author)) : ''}</div>
          ${sm ? `
            <div style="font-size:11.5px;color:var(--yellow);">Suggested: ${escapeHtml(sm.title || '')} <span style="opacity:.7">(${escapeHtml(sm.confidence || 'unconfirmed')})</span></div>
            ${sm.tags && sm.tags.length ? `<div style="font-size:11px;color:var(--text-dim);">${escapeHtml(sm.tags.slice(0, 5).join(', '))}</div>` : ''}
          ` : `<div style="font-size:11.5px;color:var(--text-dim);">No suggested match found — needs a manual cross-reference.</div>`}
        </div>
      </div>
      <div class="modal-actions" style="margin-top:10px;">
        <button class="ref-btn" data-open-entry="${e.id}">Open</button>
        ${sm ? `
          <button class="btn-ghost" data-review-dismiss="${e.id}">Dismiss</button>
          <button class="btn-primary" data-review-use="${e.id}">✓ Use this match</button>
        ` : `<button class="ref-btn" data-review-crossref="${e.id}">🔗 Cross-reference manually</button>`}
      </div>
    </div>`;
}

function renderReviewQueue() {
  const items = ALL_ENTRIES.filter(needsReview).sort((a, b) => a.title.localeCompare(b.title));
  const body = items.length
    ? items.map(renderReviewCard).join('')
    : `<div class="empty-state">Everything has a cover or reference link. 🎉</div>`;
  return `
    <div class="app-header">
      <div class="brand-row">
        
        <h1>Review Missing Cover/Reference</h1>
      </div>
      <div style="color:var(--text-dim);font-size:12px;padding:0 2px;">${items.length} item${items.length === 1 ? '' : 's'} to check. Approving applies the suggested cover, tags, author, and reference link to your journal entry.</div>
    </div>
    <main>${body}</main>
    ${renderBottomNav('database')}
  `;
}

/* ---------------------------------------------------------------------- */
/* DUPLICATE REVIEW                                                       */
/* ---------------------------------------------------------------------- */

function duplicateKey(title) {
  const stop = new Set(['the', 'a', 'an', 'of', 'and']);
  return (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((w) => w && !stop.has(w))
    .sort()
    .join(' ');
}

// Stable signature for a duplicate group (sorted entry ids) — used to
// remember "not a duplicate, keep both" decisions across visits/re-scans.
function dupGroupSignature(group) {
  return group.map((e) => e.id).sort().join('|');
}

function mergeText(a, b) {
  a = (a || '').trim(); b = (b || '').trim();
  if (!a) return b;
  if (!b || a === b) return a;
  return a + '\n\n— merged from duplicate —\n' + b;
}

// Fills in anything missing on `target` using data from `source`, before
// `source` gets deleted as a duplicate. Never overwrites data target already
// has — only fills gaps, unions lists, and merges free-text notes.
function mergeEntryData(target, source) {
  const preferTarget = ['title', 'altTitle', 'novelAuthor', 'author', 'artist', 'officialLink', 'status',
    'currentlyReadingRaw', 'downloaded', 'currentChapter', 'shelf', 'coverUrl', 'referenceUrl', 'referenceSite', 'referenceStatus', 'pdfLink', 'mediaFormat'];
  const _coverFromSource = !target.coverUrl && source.coverUrl;
  preferTarget.forEach((k) => { if (!target[k] && source[k]) target[k] = source[k]; });
  if (_coverFromSource) {
    if (source.coverDriveId) target.coverDriveId = source.coverDriveId;
    if (source.coverIsUserUploaded) target.coverIsUserUploaded = source.coverIsUserUploaded;
    if (source.coverTooLargeForSync) target.coverTooLargeForSync = source.coverTooLargeForSync;
  }

  if (!target.totalSeasons && source.totalSeasons) target.totalSeasons = source.totalSeasons;
  if (!target.totalChapters && source.totalChapters) target.totalChapters = source.totalChapters;
  if (!target.epilogue && source.epilogue) target.epilogue = source.epilogue;
  if (!target.released && source.released) target.released = source.released;
  if (!target.isNovel && source.isNovel) target.isNovel = source.isNovel;
  if (!target.suggestedMatch && source.suggestedMatch) target.suggestedMatch = source.suggestedMatch;
  if (!target.summaryCache && source.summaryCache) { target.summaryCache = source.summaryCache; target.summaryCachedAt = source.summaryCachedAt; }

  target.favorite = !!(target.favorite || source.favorite);
  target.smutRating = Math.max(target.smutRating || 0, source.smutRating || 0);
  target.qualityRating = Math.max(target.qualityRating || 0, source.qualityRating || 0);
  target.lolRating = Math.max(target.lolRating || 0, source.lolRating || 0);
  target.cryRating = Math.max(target.cryRating || 0, source.cryRating || 0);
  target.wtfRating = Math.max(target.wtfRating || 0, source.wtfRating || 0);
  target.darknessRating = Math.max(target.darknessRating || 0, source.darknessRating || 0); target.visualsRating = Math.max(target.visualsRating || 0, source.visualsRating || 0); target.plotRating = Math.max(target.plotRating || 0, source.plotRating || 0); target.endingRating = Math.max(target.endingRating || 0, source.endingRating || 0); target.romanceRating = Math.max(target.romanceRating || 0, source.romanceRating || 0);
  target.notes = mergeText(target.notes, source.notes);

  ['semi', 'uke'].forEach((k) => {
    target[k] = target[k] || { flag: null, notes: '', photo: null };
    const s = source[k] || {};
    if (!target[k].flag && s.flag) target[k].flag = s.flag;
    // #397: position/bodyType are multi-select arrays now -- union the two
    // entries' picks instead of only filling in when target's is empty.
    if (s.position) target[k].position = [...new Set([...toPickArray(target[k].position), ...toPickArray(s.position)])];
    if (s.bodyType) target[k].bodyType = [...new Set([...toPickArray(target[k].bodyType), ...toPickArray(s.bodyType)])];
    if (s.dynamic) target[k].dynamic = [...new Set([...toPickArray(target[k].dynamic), ...toPickArray(s.dynamic)])];
    if (s.temperament) target[k].temperament = [...new Set([...toPickArray(target[k].temperament), ...toPickArray(s.temperament)])];
    if (s.archetype) target[k].archetype = [...new Set([...toPickArray(target[k].archetype), ...toPickArray(s.archetype)])];
    if (s.energy) target[k].energy = [...new Set([...toPickArray(target[k].energy), ...toPickArray(s.energy)])];
    if (!target[k].name && s.name) target[k].name = s.name;
    if (!target[k].age && s.age) target[k].age = s.age;
    if (!target[k].photo && s.photo) {
      target[k].photo = s.photo;
      if (s.photoDriveId) target[k].photoDriveId = s.photoDriveId;
      if (source[k + 'PhotoTooLargeForSync']) target[k + 'PhotoTooLargeForSync'] = true;
    } else if (target[k].photo && s.photo && target[k].photo !== s.photo) {
      s.photoHistory = [...(s.photoHistory || []), s.photo];
    }
    if (Array.isArray(s.photoHistory) && s.photoHistory.length) {
      target[k].photoHistory = Array.from(new Set([...(target[k].photoHistory || []), ...s.photoHistory]));
    }
    target[k].notes = mergeText(target[k].notes, s.notes);
  });

  // #476: her catch -- "I don't want to run into this casing issue again."
  // This used to be a plain case-SENSITIVE Set union: merging two duplicate
  // entries where one had "Jealous" and the other "jealous" left BOTH
  // sitting on the combined entry as separate tags -- the same underlying
  // bug as the Personality word-pool sync fixed elsewhere this session, but
  // via a completely different path (merging duplicate entries together,
  // not multi-device sync). Fixed the same way the existing "+ Add Tag" box
  // already handles this (see its onkeydown handler): look for a
  // case-insensitive match among the target's current tags/customTags AND
  // every tag used anywhere else in the journal, reuse that exact casing if
  // found, and skip adding it again if the target already has it under any
  // casing.
  {
    const allGlobalTags = Object.keys(allTagCounts());
    const addCanonical = (list, val) => {
      const existing = [...(target.tags || []), ...(target.customTags || [])];
      if (existing.some((t) => t.toLowerCase() === val.toLowerCase())) return list;
      const canonical = [...existing, ...allGlobalTags].find((t) => t.toLowerCase() === val.toLowerCase());
      return [...list, canonical || val];
    };
    (source.tags || []).forEach((t) => { target.tags = addCanonical(target.tags || [], t); });
    (source.customTags || []).forEach((t) => { target.customTags = addCanonical(target.customTags || [], t); });
  }
  // #442: regular (non-system) playlist/award membership lives in e.collections
  // -- a plain array of collection ids, same field used for both kinds (see
  // collectionMembers/entryCollections) -- and this merge never touched it at
  // all, so a source entry's playlist/award memberships were silently dropped
  // the moment it got merged into another entry and deleted. System playlists
  // (Artwork/Favorites/On HD/etc.) are tag-backed, not array-backed, so those
  // were already safe via the tags/customTags union right above; this is the
  // same safety net for her own custom playlists and awards.
  target.collections = Array.from(new Set([...(target.collections || []), ...(source.collections || [])]));
  // Screenshots: keep each image paired with its Drive id (arrays are index-aligned).
  {
    const caps = (target.screencaps || []).slice();
    const ids = caps.map((_, i) => (target.screencapDriveIds && target.screencapDriveIds[i]) || null);
    (source.screencaps || []).forEach((cap, i) => {
      if (!cap) return;
      const sid = (source.screencapDriveIds && source.screencapDriveIds[i]) || null;
      const k = caps.indexOf(cap);
      if (k === -1) { caps.push(cap); ids.push(sid); }
      else if (!ids[k] && sid) ids[k] = sid;
    });
    target.screencaps = caps;
    if (ids.some(Boolean)) target.screencapDriveIds = ids;
    if (source.screencapsTooLargeForSync) target.screencapsTooLargeForSync = true;
  }
  // Fields the original merge skipped. The other read's title is kept as an
  // alt title so it isn't lost.
  {
    const nk = (x) => normalizeTagKey(x || '');
    const pieces = [target.altTitle, source.title, source.altTitle]
      .map((x) => String(x || '').split(' / ')).reduce((a, b) => a.concat(b), [])
      .map((x) => x.trim()).filter(Boolean);
    const seen = new Set([nk(target.title)]);
    const out = [];
    pieces.forEach((p) => { const key = nk(p); if (key && !seen.has(key)) { seen.add(key); out.push(p); } });
    target.altTitle = out.join(' / ');
  }
  if (!target.readingLink && source.readingLink) target.readingLink = source.readingLink;
  if (!target.completedAt && source.completedAt) target.completedAt = source.completedAt;
  if (source.legacyNote) target.legacyNote = mergeText(target.legacyNote, source.legacyNote);
  target.similarIds = Array.from(new Set([...(target.similarIds || []), ...(source.similarIds || [])]))
    .filter((id) => id !== target.id && id !== source.id);
  if (!target.similarIds.length) delete target.similarIds;
  return target;
}

// Manual "mark as duplicate" picker, reachable from any entry's own header
// (the 🔀 icon) — distinct from the automatic duplicate-review queue. Lets
// you pick which OTHER entry is the one to keep; the current entry's data
// gets folded into it via mergeEntryData before being deleted.
let MERGE_SOURCE_ID = null;
function openMergePickerModal(entryId) {
  const entry = getEntry(entryId);
  if (!entry) return;
  MERGE_SOURCE_ID = entryId;
  const candidates = ALL_ENTRIES.filter((x) => x.id !== entryId).sort((a, b) => a.title.localeCompare(b.title));
  const renderList = (list) => list.length
    ? list.slice(0, 40).map((c) => `<button class="ref-btn" style="width:100%;text-align:left;" data-merge-pick-target="${c.id}">${escapeHtml(c.title)}</button>`).join('')
    : '<div class="empty-state">No matches.</div>';
  openModal(`
    <h3>Mark as duplicate of…</h3>
    <p style="font-size:12px;color:var(--text-dim);">Pick the entry to keep. "${escapeHtml(entry.title)}"'s notes, ratings, tags, flags, and images will be merged into it, then this entry is deleted.</p>
    <input type="text" id="merge-pick-search" placeholder="Search titles..." style="width:100%;margin-bottom:10px;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--navy-2);color:var(--text);box-sizing:border-box;">
    <div id="merge-pick-list" style="max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">${renderList(candidates)}</div>
    <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>
  `);
  const searchEl = document.getElementById('merge-pick-search');
  const listEl = document.getElementById('merge-pick-list');
  if (searchEl) {
    searchEl.oninput = () => {
      const q = searchEl.value.trim().toLowerCase();
      const filtered = q ? candidates.filter((c) => c.title.toLowerCase().includes(q)) : candidates;
      listEl.innerHTML = renderList(filtered);
    };
    searchEl.focus();
  }
}

async function mergeIntoTarget(sourceId, targetId) {
  const source = getEntry(sourceId);
  const target = getEntry(targetId);
  if (!source || !target) return;
  mergeEntryData(target, source);
  await saveEntry(target);
  await deleteEntry(sourceId);
  showToast('Merged and deleted');
  closeModal();
  navigate('detail', targetId);
}

// Merge triggered from inside a duplicate-group comparison (Database >
// Review Duplicates). Two differences from the generic mergeIntoTarget()
// above: no picker (the target is already known — it's the other item in
// the comparison), and it stays on the Review Duplicates list afterward
// instead of jumping to the surviving entry's detail page, since the whole
// point is to keep working through the rest of the list.
async function mergeDuplicateGroupItem(sourceId, targetId) {
  const source = getEntry(sourceId);
  const target = getEntry(targetId);
  if (!source || !target) return;
  if (!await confirmModal(`Merge "${source.title}" into "${target.title}"? Its notes/ratings/tags/images are combined in, then "${source.title}" is deleted.`)) return;
  mergeEntryData(target, source);
  await saveEntry(target);
  await deleteEntry(sourceId);
  showToast('Merged and deleted');
  render();
}

// #482: her catch -- a TV show and a manhwa with a similar/matching title
// were being suggested as duplicates of each other. This used to key
// purely off the legacy e.format field (the broad Reading/Watching split),
// but per the #330 note above, e.format itself can be stale/wrong once
// mediaFormat exists -- changing the Format dropdown never touches e.format,
// so two entries can share the same (stale) e.format value while actually
// being completely different media types. mediaFormat (Manhwa/Manga/TV
// Show/etc.) is the real source of truth now, so group by that when it's
// set, and only fall back to the coarser book-vs-TV split (isBookFormat)
// for older entries that predate mediaFormat entirely -- never by raw
// e.format directly, which is exactly what let this slip through.
function findDuplicateGroups() {
  const groups = {};
  ALL_ENTRIES.forEach((e) => {
    const key = duplicateKey(e.title);
    if (!key) return;
    const typeKey = e.mediaFormat || (isBookFormat(e) ? 'book' : 'tv');
    const groupKey = typeKey + '::' + key;
    (groups[groupKey] = groups[groupKey] || []).push(e);
  });
  return Object.values(groups).filter((g) => g.length > 1 && !IGNORED_DUP_GROUPS.has(dupGroupSignature(g)));
}

// What actually differs between the entries in a possible-duplicate group —
// this is the piece that was missing before: seeing "Author" and "Shelf"
// tells you nothing about whether one copy has notes/ratings/tags the other
// doesn't, which is exactly the information you need before deciding whether
// to delete one outright or merge them instead.
function duplicateFieldDiffs(group) {
  const fields = [
    { label: 'Shelf', get: (e) => e.shelf || '—' },
    { label: 'Status', get: (e) => e.status || '—' },
    { label: 'Author', get: (e) => formatNames(e.author) || '—' },
    { label: isSFW() ? 'SFW' : 'Smut Level', get: (e) => String(e.smutRating || 0) },
    { label: 'Overall', get: (e) => String(e.qualityRating || 0) },
    { label: 'Favorite', get: (e) => (e.favorite ? 'Yes' : 'No') },
    { label: 'Tags', get: (e) => (e.tags || []).concat(e.customTags || []).filter((t) => !isHiddenTag(t)).join(', ') || '—' },
    // Semi/Uke flags are an SFW-hidden feature (see the detail page) — no
    // point surfacing them in a duplicate comparison for an account that
    // can never see or set them.
    ...(isSFW() ? [] : [
      { label: 'Semi flag', get: (e) => (e.semi && e.semi.flag) || '—' },
      { label: 'Uke flag', get: (e) => (e.uke && e.uke.flag) || '—' },
    ]),
    { label: 'Cover image', get: (e) => (e.coverUrl ? 'Yes' : 'No') },
    { label: 'Reference link', get: (e) => (e.referenceStatus === 'confirmed' ? (e.referenceSite || 'Linked') : 'Not linked') },
    { label: 'Notes', get: (e) => notesToPlainText(e.notes).trim() || '—' },
  ];
  return fields
    .map((f) => ({ label: f.label, values: group.map((e) => f.get(e)) }))
    .filter((row) => new Set(row.values).size > 1);
}

function renderDuplicateGroup(group) {
  const items = group.map((e, i) => {
    const coverSrc = e.coverUrl || (e.suggestedMatch ? e.suggestedMatch.coverUrl : null);
    const cover = coverSrc
      ? `<img src="${escapeHtml(coverSrc)}" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='<div class=\\'cover-placeholder\\'>${themeIcon()}</div>'">`
      : `<div class="cover-placeholder">${themeIcon()}</div>`;
    // Within a duplicate comparison there are only ever a couple of items
    // being looked at, so "Merge into" should just pull whichever other
    // item(s) are already in this same comparison — no need to reopen a
    // picker and search the whole library for the one you're staring at.
    const others = group.filter((x) => x.id !== e.id).map((x) => x.id).join(',');
    const mergeLabel = group.length === 2 ? `🔀 Merge into #${group.findIndex((x) => x.id !== e.id) + 1}` : '🔀 Merge into…';
    return `
      <div class="dup-item">
        <div class="cover-thumb" style="width:64px;flex:0 0 64px;">${cover}</div>
        <div class="review-card-info">
          <strong>#${i + 1} ${escapeHtml(e.title)}</strong>
          <div style="font-size:11px;color:var(--text-dim);">${escapeHtml(e.shelf)}${e.author ? ' · ' + escapeHtml(formatNames(e.author)) : ''}</div>
          <div style="font-size:11px;color:var(--text-dim);">Updated ${e.updatedAt ? new Date(e.updatedAt).toLocaleDateString() : '—'}${e.favorite ? ' · 💜 favorite' : ''}</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <button class="ref-btn" data-open-entry="${e.id}">Open</button>
          <button class="ref-btn" data-merge-group-source="${e.id}" data-merge-group-targets="${others}" title="Merge this into the other item(s) in this comparison">${mergeLabel}</button>
          <button class="btn-ghost" data-dup-delete="${e.id}">Delete this one</button>
        </div>
      </div>`;
  }).join('');
  const diffs = duplicateFieldDiffs(group);
  const rowGridStyle = `display:grid;grid-template-columns:90px repeat(${group.length}, 1fr);gap:6px;`;
  const diffHtml = diffs.length ? `
    <div class="dup-diff-table">
      <div class="dup-diff-row dup-diff-head" style="${rowGridStyle}">
        <div></div>${group.map((e, i) => `<div>#${i + 1}</div>`).join('')}
      </div>
      ${diffs.map((row) => `
        <div class="dup-diff-row" style="${rowGridStyle}">
          <div class="dup-diff-label">${escapeHtml(row.label)}</div>
          ${row.values.map((v) => `<div>${escapeHtml(v.length > 140 ? v.slice(0, 140) + '…' : v)}</div>`).join('')}
        </div>`).join('')}
    </div>
  ` : `<div style="font-size:11.5px;color:var(--text-dim);margin:0 0 10px;">No differences found in the fields that are usually worth comparing — looks like a clean duplicate.</div>`;
  return `<div class="panel"><div class="panel-title">Possible duplicate</div>${diffHtml}${items}<button class="ref-btn" style="width:100%;margin-top:8px;" data-dup-not-duplicate="${dupGroupSignature(group)}">Not duplicates — keep both, stop asking</button></div>`;
}

function renderDuplicates() {
  const groups = findDuplicateGroups();
  const body = groups.length
    ? groups.map(renderDuplicateGroup).join('')
    : `<div class="empty-state">No duplicates detected. 🎉</div>`;
  return `
    <div class="app-header">
      <div class="brand-row">
        
        <h1>Review Duplicates</h1>
      </div>
      <div style="color:var(--text-dim);font-size:12px;padding:0 2px;">${groups.length} possible duplicate group${groups.length === 1 ? '' : 's'}. Compare the details, then delete the one you don't want to keep.</div>
    </div>
    <main>${body}</main>
    ${renderBottomNav('database')}
  `;
}

function exportCsv() {
  const rows = ALL_ENTRIES.slice().sort((a, b) => a.title.localeCompare(b.title));
  const cols = ['title', 'altTitle', 'format', 'mediaFormat', 'shelf', 'author', 'artist', 'isNovel', 'status', 'tags', 'semiFlag', 'semiNotes', 'ukeFlag', 'ukeNotes', 'smutRating', 'qualityRating', 'wtfRating', 'darknessRating', 'favorite', 'notes', 'referenceUrl', 'pdfLink'];
  const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const lines = [cols.join(',')];
  rows.forEach((e) => {
    lines.push([
      e.title, e.altTitle, e.format, e.mediaFormat, e.shelf, e.author, e.artist, e.isNovel, e.status,
      (e.tags || []).concat(e.customTags || []).join('; '),
      e.semi && e.semi.flag, e.semi && e.semi.notes, e.uke && e.uke.flag, e.uke && e.uke.notes,
      e.smutRating, e.qualityRating, e.wtfRating, e.darknessRating, e.favorite, notesToPlainText(e.notes), e.referenceUrl, e.pdfLink
    ].map(esc).join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'yaoi-journal-export.csv';
  a.click();
  URL.revokeObjectURL(url);
}

/* ---------------------------------------------------------------------- */
/* Cross-reference (Anime-Planet) flow                                    */
/* ---------------------------------------------------------------------- */

// `reviewInfo` (optional) is { index, total } — only set when this modal is
// opened as part of the "review missing cover/reference" carousel, in which
// case a counter + Prev/Skip controls show up and confirming a match moves
// straight to the next entry needing review instead of jumping to the full
// detail page.
function parseCsvText(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else { inQuotes = false; }
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (c === '\r') {
      // skip
    } else {
      field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => String(v || '').trim() !== ''));
}

async function importEntriesFromCsv(text) {
  const rows = parseCsvText(text);
  if (!rows.length) return { added: 0, skipped: 0 };
  const header = rows[0].map((h) => String(h || '').trim());
  const dataRows = rows.slice(1);
  const existingTitles = new Set(ALL_ENTRIES.map((e) => (e.title || '').trim().toLowerCase()));
  let added = 0, skipped = 0;
  for (const r of dataRows) {
    const obj = {};
    header.forEach((h, i) => { obj[h] = r[i] !== undefined ? r[i] : ''; });
    const title = String(obj.title || '').trim();
    if (!title || existingTitles.has(title.toLowerCase())) { skipped++; continue; }
    const format = String(obj.format || 'reading').trim() || 'reading';
    const mediaFormat = String(obj.mediaFormat || (format === 'reading' ? 'manhwa' : 'tv-show')).trim();
    const tagsArr = String(obj.tags || '').split(';').map((t) => t.trim()).filter(Boolean);
    const entry = {
      id: uid(format === 'reading' ? 'manhwa' : 'anime'),
      format, mediaFormat,
      title, altTitle: obj.altTitle || '', novelAuthor: '', author: obj.author || '', artist: obj.artist || '',
      isNovel: String(obj.isNovel).toLowerCase() === 'true',
      totalSeasons: null, totalChapters: null, epilogue: '', officialLink: '', released: null,
      status: obj.status || '', currentlyReadingRaw: '', downloaded: '', currentChapter: '',
      shelf: String(obj.shelf || '').trim() || (format === 'reading' ? 'Plan to Read' : 'Completed'),
      tags: tagsArr, customTags: [], notes: obj.notes || '', favorite: String(obj.favorite).toLowerCase() === 'true',
      coverUrl: null, referenceUrl: obj.referenceUrl || null, referenceSite: null, referenceStatus: 'none', suggestedMatch: null,
      summaryCache: null, summaryCachedAt: null,
      smutRating: Number(obj.smutRating) || 0, qualityRating: Number(obj.qualityRating) || 0,
      lolRating: 0, cryRating: 0, wtfRating: Number(obj.wtfRating) || 0, darknessRating: Number(obj.darknessRating) || 0,
      semi: { flag: obj.semiFlag || null, notes: obj.semiNotes || '', photo: null },
      uke: { flag: obj.ukeFlag || null, notes: obj.ukeNotes || '', photo: null },
      screencaps: [], pdfLink: obj.pdfLink || '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    await saveEntry(entry);
    existingTitles.add(title.toLowerCase());
    added++;
  }
  return { added, skipped };
}

function openCrossRefModal(entryId, reviewInfo) {
  if (!reviewInfo) CROSSREF_REVIEW_ACTIVE = false;
  const e = getEntry(entryId);
  const proxy = getProxyUrl();
  const apSearchUrl = 'https://www.anime-planet.com/manga/all?name=' + encodeURIComponent(e.title);
  const mgSearchUrl = 'https://www.mangago.me/r/l_search/?name=' + encodeURIComponent(e.title);
  // #473: her catch -- Dramadex's search box (confirmed live: a plain GET
  // form, action /dramas, query param "q") was missed in #471, which just
  // linked to the homepage instead of actually searching like the other two
  // buttons do.
  const ddSearchUrl = 'https://www.dramadex.com/dramas?q=' + encodeURIComponent(e.title);
  openModal(`<div class="crossref-modal-title">Cross-Reference</div><div class="crossref-modal-body">
    ${reviewInfo ? `<div style="font-size:11px;color:var(--text-dim);margin-bottom:6px;text-transform:uppercase;letter-spacing:.04em;">Reviewing missing cover/reference — ${reviewInfo.index + 1} of ${reviewInfo.total}</div>` : ''}
    <h3>Cross-reference "${escapeHtml(e.title)}"</h3>
    ${proxy ? '' : `<div style="background:var(--pink-soft);color:var(--pink);padding:8px 10px;border-radius:8px;font-size:12px;margin-bottom:10px;">No proxy URL set yet. Add one in the Settings panel (Database mode) to enable live fetching — see the setup notes I gave you.</div>`}
    <p style="font-size:12.5px;color:var(--text-dim);">1. Find the title on Anime-Planet, MangaGo, or Dramadex (AI BL titles), then paste its page URL below.</p>
    <div style="display:flex;gap:8px;margin-bottom:10px;">
      <a class="ref-btn" href="${apSearchUrl}" target="_blank" style="flex:1;text-align:center;text-decoration:none;">🔍 Anime-Planet ↗</a>
      <a class="ref-btn" href="${mgSearchUrl}" target="_blank" style="flex:1;text-align:center;text-decoration:none;">🔍 MangaGo ↗</a>
      <a class="ref-btn" href="${ddSearchUrl}" target="_blank" style="flex:1;text-align:center;text-decoration:none;">🔍 Dramadex ↗</a>
    </div>
    <div class="field-row"><label>Anime-Planet, MangaGo, or Dramadex URL</label><input type="text" id="crossref-url" placeholder="https://www.anime-planet.com/manga/... or https://www.dramadex.com/dramas/..."></div>
    <div class="modal-actions">
      <button class="btn-ghost" data-close-modal="1">Cancel</button>
      <button class="btn-primary" data-fetch-ref="${entryId}">Preview</button>
    </div>
    <div style="border-top:1px solid var(--border);margin:12px 0;padding-top:10px;">
      <p style="font-size:11.5px;color:var(--text-dim);margin:0 0 8px;">Getting an error above? Open the title on Anime-Planet/MangaGo, tap your "Get Info" bookmark (set up once in Settings ⚙️), then come back and tap Paste below.</p>
      <button class="ref-btn" style="width:100%;" data-paste-ref="${entryId}">📋 Paste from clipboard</button>
    </div>
    <div id="crossref-preview"></div>
    ${reviewInfo ? `
      <div style="display:flex;justify-content:space-between;gap:6px;margin-top:14px;border-top:1px solid var(--border);padding-top:10px;">
        <button class="ref-btn" data-crossref-review-prev="1" ${reviewInfo.index === 0 ? 'disabled' : ''}>‹ Prev</button>
        <button class="ref-btn" data-crossref-review-skip="1">Skip ›</button>
      </div>
    ` : ''}
  </div>`);
}

/* Cross-reference review carousel — same "step through one at a time" idea
   as the suggested-match carousel above, but for entries with no cover or
   reference link at all yet (the Database "Review missing cover/reference"
   queue). */
let CROSSREF_REVIEW_QUEUE = [];
let CROSSREF_REVIEW_INDEX = 0;
let CROSSREF_REVIEW_ACTIVE = false;

function openCrossRefReviewCarousel(startEntryId) {
  CROSSREF_REVIEW_QUEUE = ALL_ENTRIES.filter(needsReview).map((e) => e.id);
  if (!CROSSREF_REVIEW_QUEUE.length) { showToast('Nothing left to review'); return; }
  const idx = CROSSREF_REVIEW_QUEUE.indexOf(startEntryId);
  CROSSREF_REVIEW_INDEX = idx > -1 ? idx : 0;
  CROSSREF_REVIEW_ACTIVE = true;
  openCrossRefModal(CROSSREF_REVIEW_QUEUE[CROSSREF_REVIEW_INDEX], { index: CROSSREF_REVIEW_INDEX, total: CROSSREF_REVIEW_QUEUE.length });
}

function advanceCrossRefReview() {
  CROSSREF_REVIEW_QUEUE.splice(CROSSREF_REVIEW_INDEX, 1);
  if (!CROSSREF_REVIEW_QUEUE.length) {
    CROSSREF_REVIEW_ACTIVE = false;
    showToast('All done reviewing! 🎉');
    render();
    return;
  }
  if (CROSSREF_REVIEW_INDEX >= CROSSREF_REVIEW_QUEUE.length) CROSSREF_REVIEW_INDEX = CROSSREF_REVIEW_QUEUE.length - 1;
  openCrossRefModal(CROSSREF_REVIEW_QUEUE[CROSSREF_REVIEW_INDEX], { index: CROSSREF_REVIEW_INDEX, total: CROSSREF_REVIEW_QUEUE.length });
}

// Reads whatever the cross-reference bookmarklet (see renderSettingsPanel) just
// copied to the clipboard and previews it exactly like a live fetch would —
// this is the free, no-server-IP-blocking path: the bookmarklet runs on the
// title's actual page, in her own browser, so it never gets a 403.
async function pasteReferenceFromClipboard(entryId) {
  const previewEl = document.getElementById('crossref-preview');
  if (!previewEl) return;
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch (err) {
    showToast("Couldn't read the clipboard — your browser may need permission, or paste isn't supported here");
    return;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    showToast("That doesn't look like bookmarklet data — run the bookmarklet on the title's page first");
    return;
  }
  if (!data || !data.sourceUrl) { showToast("That doesn't look like bookmarklet data"); return; }
  previewEl.innerHTML = `
    <div class="match-preview">
      <img src="${escapeHtml(data.coverUrl || '')}" referrerpolicy="no-referrer" onerror="this.style.display='none'">
      <div class="info">
        <strong>${escapeHtml(data.title || '(no title found)')}</strong>
        ${data.altTitle ? escapeHtml(data.altTitle) + '<br>' : ''}
        ${data.author ? 'By ' + escapeHtml(data.author) + '<br>' : ''}
        ${(data.tags || []).slice(0, 8).join(', ')}
        <p style="margin:6px 0 0;">${escapeHtml((data.summary || '').slice(0, 220))}${(data.summary || '').length > 220 ? '…' : ''}</p>
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn-ghost" data-close-modal="1">Cancel</button>
      <button class="btn-primary" data-confirm-ref="${entryId}">✓ Use this — apply to my journal</button>
    </div>
  `;
  previewEl._pendingData = data;
  previewEl._pendingUrl = data.sourceUrl;
  showToast('Loaded from clipboard!');
}

/* ---------------------------------------------------------------------- */
/* Cross-reference bookmarklet — a small script that runs on Anime-Planet */
/* or MangaGo's own page, in the user's own browser (her own IP, no       */
/* server involved), so it's immune to the IP-based 403 blocking that     */
/* Apps Script's server hits. Written as a real function (with normal     */
/* regex literals) and turned into a "javascript:" URL via .toString() +  */
/* encodeURIComponent at render time — never hand-escaped, so nothing     */
/* about it can get mangled the way manually-escaped bookmarklets do.     */
/* ---------------------------------------------------------------------- */

function hdBookmarkletSource() {
  var Q = String.fromCharCode(34);
  var html = document.documentElement.innerHTML;
  var url = location.href;
  function dec(s) {
    if (!s) return s;
    return s.replace(/&amp;rsquo;|&rsquo;/g, String.fromCharCode(8217))
      .replace(/&amp;ldquo;|&ldquo;/g, String.fromCharCode(8220))
      .replace(/&amp;rdquo;|&rdquo;/g, String.fromCharCode(8221))
      .replace(/&amp;mdash;|&mdash;/g, String.fromCharCode(8212))
      .replace(/&amp;hellip;|&hellip;/g, String.fromCharCode(8230))
      .replace(/&amp;/g, '&').replace(/&quot;/g, Q).replace(/&#39;/g, String.fromCharCode(39))
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  }
  function meta(p) {
    var re = new RegExp('<meta[^>]+(?:property|name)=' + Q + p + Q + '[^>]+content=' + Q + '([^' + Q + ']*)' + Q, 'i');
    var m = html.match(re);
    if (m) return dec(m[1]);
    re = new RegExp('<meta[^>]+content=' + Q + '([^' + Q + ']*)' + Q + '[^>]+(?:property|name)=' + Q + p + Q, 'i');
    m = html.match(re);
    return m ? dec(m[1]) : '';
  }
  var data;
  if (url.indexOf('anime-planet.com') > -1) {
    var title = meta('og:title').replace(/\s*(Manga|Anime)?\s*\|\s*Anime-Planet$/i, '').trim();
    var alt = '';
    var am = html.match(/Alt title:\s*<\/[a-z]+>?\s*([^<\n]+)/i) || html.match(/Alt title:\s*([^\n<]+)/i);
    if (am) alt = dec(am[1]).trim();
    var tagRe = new RegExp('<a[^>]+href=' + Q + 'https://www\\.anime-planet\\.com/(?:manga|anime)/tags/[^' + Q + ']+' + Q + '[^>]*>([^<]+)</a>', 'g');
    var tags = [], tm;
    while ((tm = tagRe.exec(html)) !== null) { var tg = dec(tm[1]).trim(); if (tg && tags.indexOf(tg) === -1) tags.push(tg); }
    var author = '';
    var authorM = html.match(/([A-Za-z0-9 .'-]+)\s*<\/[a-z]+>?\s*(Original Creator|Story\s*&\s*Art|Author)(?!s)/i);
    if (authorM) author = authorM[1].trim();
    var artist = '';
    var artistM = html.match(/([A-Za-z0-9 .'-]+)\s*<\/[a-z]+>?\s*Artist/i);
    if (artistM) artist = artistM[1].trim();
    data = { site: 'Anime-Planet', sourceUrl: url, title: title, altTitle: alt, coverUrl: meta('og:image'), summary: meta('og:description'), tags: tags, author: author, artist: artist };
  } else if (url.indexOf('mangago.me') > -1) {
    data = { site: 'MangaGo', sourceUrl: url, title: meta('og:title'), altTitle: '', coverUrl: meta('og:image'), summary: meta('og:description'), tags: [], author: '', artist: '' };
  } else if (url.indexOf('dramadex.com') > -1) {
    // #471: her request -- a second reference platform for her "AI BL"
    // tagged entries (AI-generated short-form BL dramas), which
    // Anime-Planet/MangaGo don't have at all. Same og: meta shape as the
    // other two; hashtags are <a href="/dramas/tag/slug">Label</a> links.
    var ddTitle = meta('og:title').replace(/\s*\|\s*Dramadex$/i, '').trim();
    var ddTagRe = new RegExp('<a[^>]+href=' + Q + '/dramas/tag/[^' + Q + ']+' + Q + '[^>]*>([^<]+)</a>', 'g');
    var ddTags = [], ddtm;
    while ((ddtm = ddTagRe.exec(html)) !== null) { var ddt = dec(ddtm[1]).trim(); if (ddt && ddTags.indexOf(ddt) === -1) ddTags.push(ddt); }
    data = { site: 'Dramadex', sourceUrl: url, title: ddTitle, altTitle: '', coverUrl: meta('og:image'), summary: meta('og:description'), tags: ddTags, author: '', artist: '' };
  } else {
    alert('Open an Anime-Planet, MangaGo, or Dramadex title page first, then tap this bookmarklet.');
    return;
  }
  var text = JSON.stringify(data);
  var ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; ta.style.top = '0'; ta.style.left = '0';
  document.body.appendChild(ta); ta.focus(); ta.select();
  try { document.execCommand('copy'); } catch (e) {}
  document.body.removeChild(ta);
  alert('Copied "' + (data.title || 'this title') + '" — go back to Yaoi Journal and tap "Paste from clipboard".');
}

function bookmarkletHref() {
  return 'javascript:' + encodeURIComponent('(' + hdBookmarkletSource.toString() + ')();');
}

async function fetchReferencePreview(entryId) {
  const urlInput = document.getElementById('crossref-url');
  const url = urlInput.value.trim();
  if (!url) { showToast('Paste a URL first'); return; }
  // MyAnimeList links are fetched directly from the browser (Jikan blocks
  // the Apps Script proxy's IP) — everything else still goes through the
  // proxy, which handles MangaDex links server-side.
  const isMalUrl = /^https:\/\/myanimelist\.net\/anime\//i.test(url);
  const proxy = getProxyUrl();
  if (!isMalUrl && !proxy) { showToast('Set your proxy URL in Settings first'); return; }
  const previewEl = document.getElementById('crossref-preview');
  previewEl.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-dim);">Fetching…</div>';
  try {
    const data = isMalUrl ? await fetchJikanByUrl(url) : await (async () => {
      const resp = await fetch(proxy + '?action=fetchReference&url=' + encodeURIComponent(url));
      const json = await resp.json();
      if (json.error) throw new Error(json.error);
      return json;
    })();
    if (!data) throw new Error('Could not find that MyAnimeList entry');
    previewEl.innerHTML = `
      <div class="match-preview">
        <img src="${escapeHtml(data.coverUrl || '')}" referrerpolicy="no-referrer" onerror="this.style.display='none'">
        <div class="info">
          <strong>${escapeHtml(data.title || '(no title found)')}</strong>
          ${data.altTitle ? escapeHtml(data.altTitle) + '<br>' : ''}
          ${data.author ? 'By ' + escapeHtml(data.author) + '<br>' : ''}
          ${(data.tags || []).slice(0, 8).join(', ')}
          <p style="margin:6px 0 0;">${escapeHtml((data.summary || '').slice(0, 220))}${(data.summary || '').length > 220 ? '…' : ''}</p>
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn-ghost" data-close-modal="1">Cancel</button>
        <button class="btn-primary" data-confirm-ref="${entryId}">✓ Use this — apply to my journal</button>
      </div>
    `;
    previewEl._pendingData = data;
    previewEl._pendingUrl = url;
  } catch (err) {
    previewEl.innerHTML = `<div style="color:var(--red-flag);font-size:12.5px;padding:8px 0;">Couldn't fetch: ${escapeHtml(err.message)}</div>`;
  }
}

// Manga/manhwa matches go through the Apps Script proxy, which searches
// MangaDex server-side. `site` is passed through but no longer changes proxy
// behavior (MangaDex is the only manga source) — kept for forward compat.
async function trySearchSite(proxy, title, site, kind) {
  try {
    const resp = await fetch(proxy + '?action=searchMatch&site=' + site + '&kind=' + kind + '&title=' + encodeURIComponent(title));
    const data = await resp.json();
    if (data.error) return null;
    return data;
  } catch (err) {
    return null;
  }
}

// MyAnimeList's Jikan API blocks requests from Apps Script's server IPs
// (reliable HTTP 504 there), but works fine called directly from a real
// browser, so anime searches go straight from the app instead of through
// the proxy. Shapes the response identically to what the proxy would have
// returned, so dataToSuggestedMatch() doesn't need to know the difference.
function jikanItemToMatchData(item) {
  const tags = []
    .concat((item.genres || []).map(g => g.name))
    .concat((item.themes || []).map(g => g.name))
    .concat((item.demographics || []).map(g => g.name))
    .filter(Boolean);
  return {
    site: 'MyAnimeList',
    sourceUrl: item.url || '',
    title: item.title || '',
    altTitle: item.title_english || '',
    coverUrl: (item.images && item.images.jpg && item.images.jpg.large_image_url) || '',
    summary: item.synopsis || '',
    tags: tags,
    author: '',
    artist: (item.studios || []).map(s => s.name).join(', '),
    confidence: 'auto',
  };
}

// MyAnimeList genre id 28 = "Boys Love" (confirmed against Jikan's own
// /v4/genres/anime list). Every anime suggested match must actually carry
// this genre — per her explicit ask, a title match alone isn't enough,
// since a same/similar-named non-BL show would otherwise slip through.
const MAL_BOYS_LOVE_GENRE_ID = 28;
function isBoysLoveAnime(item) {
  return (item.genres || []).some((g) => g.mal_id === MAL_BOYS_LOVE_GENRE_ID || /boys love/i.test(g.name || ''));
}

async function searchJikanDirect(title) {
  try {
    // genres=28 asks Jikan itself to only return Boys Love results, so the
    // "top match" we take is the best BL match for this title — not just
    // the overall best match, which could be an unrelated non-BL show with
    // a similar/shared name. limit=5 plus the isBoysLoveAnime() re-check
    // below is a belt-and-suspenders double-check on top of that filter.
    const resp = await fetch('https://api.jikan.moe/v4/anime?q=' + encodeURIComponent(title) + '&genres=' + MAL_BOYS_LOVE_GENRE_ID + '&limit=5');
    const json = await resp.json();
    const candidates = json.data || [];
    const item = candidates.find(isBoysLoveAnime);
    if (!item) return null;
    return jikanItemToMatchData(item);
  } catch (err) {
    return null;
  }
}

async function fetchJikanByUrl(url) {
  const m = url.match(/^https:\/\/myanimelist\.net\/anime\/(\d+)/i);
  if (!m) return null;
  try {
    const resp = await fetch('https://api.jikan.moe/v4/anime/' + m[1]);
    const json = await resp.json();
    if (!json.data) return null;
    return jikanItemToMatchData(json.data);
  } catch (err) {
    return null;
  }
}

async function findSuggestedMatchData(proxy, entry) {
  const kind = entry.format === 'watching' ? 'anime' : 'manga';
  if (kind === 'anime') return await searchJikanDirect(entry.title);
  return await trySearchSite(proxy, entry.title, 'mangadex', kind);
}

function dataToSuggestedMatch(data) {
  return {
    title: data.title,
    altTitle: data.altTitle,
    coverUrl: data.coverUrl,
    summary: data.summary,
    tags: data.tags,
    author: data.author,
    artist: data.artist,
    url: data.sourceUrl,
    site: data.site,
    confidence: data.confidence || 'auto',
  };
}

// Looks this entry up on MangaDex (manga/manhwa) or MyAnimeList (anime), so
// the user doesn't have to hunt down and paste a URL manually.
async function generateSuggestedMatch(entryId) {
  const e = getEntry(entryId);
  const isAnime = e.format === 'watching';
  const proxy = getProxyUrl();
  if (!isAnime && !proxy) { showToast('Set your proxy URL in Settings first'); return; }
  showToast(isAnime ? 'Searching MyAnimeList…' : 'Searching MangaDex…');
  const data = await findSuggestedMatchData(proxy, e);
  if (!data) { showToast('No match found'); return; }
  e.suggestedMatch = dataToSuggestedMatch(data);
  e.suggestedMatchDismissed = false;
  await saveEntry(e);
  showToast('Suggested match found!');
  render();
}

async function confirmReference(entryId) {
  const previewEl = document.getElementById('crossref-preview');
  const data = previewEl._pendingData;
  const url = previewEl._pendingUrl;
  const e = getEntry(entryId);
  await applyReferenceCover(e, data.coverUrl); // #471: proxy-backed download+embed instead of a raw hotlink
  e.referenceUrl = url;
  e.referenceSite = data.site || (url.includes('myanimelist') ? 'MyAnimeList' : 'MangaDex');
  e.referenceStatus = 'confirmed';
  e.summaryCache = data.summary || '';
  e.summaryCachedAt = new Date().toISOString();
  if (data.tags && data.tags.length) {
    const merged = new Set([...(e.tags || []), ...sanitizeIncomingTags(data.tags)]);
    e.tags = Array.from(merged);
  }
  if (!e.author && data.author) e.author = data.author;
  if (!e.artist && data.artist) e.artist = data.artist;
  if (!e.altTitle && data.altTitle) e.altTitle = data.altTitle;
  await saveEntry(e);
  // #279: re-render the underlying view-root immediately so a Database >
  // Review Missing Cover/Reference list this was opened from drops the item
  // right away, instead of staying stale until the whole carousel finishes.
  // render() only touches #view-root, so it's safe to call while the
  // cross-reference modal (a separate #modal-sheet overlay) is still open.
  render();
  showToast('Linked! Summary & cover pulled in.');
  if (CROSSREF_REVIEW_ACTIVE) {
    advanceCrossRefReview();
  } else {
    closeModal();
    navigate('detail', entryId);
  }
}

/* ---------------------------------------------------------------------- */
/* Add entry modal                                                        */
/* ---------------------------------------------------------------------- */

// Which format the user explicitly picked in the Add modal's new glowing
// emoji picker — deliberately separate from STATE.format (the homepage's
// own filter) so adding an entry never silently inherits whatever the
// homepage filter happens to be set to; she has to choose it every time.
let ADD_FORMAT_PICK = null;

function openAddModal() {
  ADD_FORMAT_PICK = null;
  openModal(`
    <h3>Add new title</h3>
    <div class="add-format-pick-row">
      <span class="add-format-pick-icon" data-add-format-pick="reading" title="Reading (Manhwa/Manga)">📖</span>
      <span class="add-format-pick-icon" data-add-format-pick="watching" title="Watching (Anime)">📺</span>
    </div>
    <div class="field-row"><label>Title *</label><input type="text" id="add-title"></div>
    <div class="field-row"><label>Author</label><input type="text" id="add-author"></div>
    <div class="modal-actions">
      <button class="btn-ghost" data-close-modal="1">Cancel</button>
      <button class="btn-primary" data-submit-add="1">Add</button>
    </div>
  `, { centered: true });
}

async function submitAdd() {
  const title = document.getElementById('add-title').value.trim();
  if (!title) { showToast('Title is required'); return; }
  if (!ADD_FORMAT_PICK) { showToast('Pick 📖 Reading or 📺 Watching first'); return; }
  const author = document.getElementById('add-author').value.trim();
  const entry = {
    id: uid(ADD_FORMAT_PICK === 'reading' ? 'manhwa' : 'anime'),
    format: ADD_FORMAT_PICK, mediaFormat: ADD_FORMAT_PICK === 'reading' ? 'manhwa' : 'tv-show',
    title, altTitle: '', novelAuthor: '', author, artist: '', isNovel: false,
    totalSeasons: null, totalChapters: null, epilogue: '', officialLink: '', released: null,
    status: '', currentlyReadingRaw: '', downloaded: '', currentChapter: '',
    shelf: 'Plan to Read',
    tags: [], customTags: [], notes: '', favorite: false,
    coverUrl: null, referenceUrl: null, referenceSite: null, referenceStatus: 'none', suggestedMatch: null,
    summaryCache: null, summaryCachedAt: null, smutRating: 0, qualityRating: 0, lolRating: 0, cryRating: 0, wtfRating: 0, darknessRating: 0,
    semi: { flag: null, notes: '', photo: null }, uke: { flag: null, notes: '', photo: null },
    screencaps: [], pdfLink: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  await saveEntry(entry);
  closeModal();
  showToast('Added');
  navigate('detail', entry.id);
}

/* ---------------------------------------------------------------------- */
/* Event delegation                                                       */
/* ---------------------------------------------------------------------- */

// User-chosen open/closed state of collapsible panels; survives render()
// so a closed container stays closed until the user opens it again.
const PANEL_COLLAPSE_STATE = {};

function attachRootHandlers() {
  const root = document.getElementById('view-root');

  // Generic panel collapse (Vice City card style): the whole pink title
  // row of any [data-collapsible] panel toggles its surrounding .panel.
  // #431: the yellow triangle carats that used to mark this are removed --
  // the pink title bar itself is the only visual cue and the whole row was
  // already the click target (the triangles were purely decorative), so
  // dropping them changes nothing about the open/close behavior.
  root.querySelectorAll('.panel-title-row[data-collapsible]').forEach((row) => {
    row.style.cursor = 'pointer';
    const _pnl = row.closest('.panel');
    const _ttl = row.querySelector('.panel-title');
    const _pkey = (STATE.view || '') + '|' + (STATE.entryId || '') + '|' + (_ttl ? _ttl.textContent.trim() : '');
    if (_pnl && Object.prototype.hasOwnProperty.call(PANEL_COLLAPSE_STATE, _pkey)) {
      _pnl.classList.toggle('panel-collapsed', !!PANEL_COLLAPSE_STATE[_pkey]);
    }
    row.onclick = () => {
      const panel = row.closest('.panel');
      if (panel) {
        panel.classList.toggle('panel-collapsed');
        PANEL_COLLAPSE_STATE[_pkey] = panel.classList.contains('panel-collapsed');
      }
    };
  });

  // Whole-gallery drag-and-drop for Images/Reactions/H — drop anywhere in
  // the masonry area (not just onto the small upload label) to upload a
  // batch of files at once.
  const galleryDropzone = root.querySelector('.gallery-dropzone');
  if (galleryDropzone && (STATE.view === 'reactions' || STATE.view === 'meme' || STATE.view === 'h')) {
    wireMultiFileDropZone(galleryDropzone, async (files) => {
      if (STATE.view === 'h') await addHImageFiles(files);
      else await addReactionFiles(files, STATE.view === 'meme' ? 'reactions' : 'images');
      render();
    });
  }

  // The "Yaoi Journal" logo/name in the global header is a second path to
  // the same destination as the footer Journal button — same full reset,
  // same navigate('home') call, from any screen in the app.
  root.querySelectorAll('[data-header-home]').forEach((el) => {
    el.onclick = () => {
      resetHomeFiltersClean();
      navigate('home');
    };
  });

  const signOutBtn = root.querySelector('[data-sign-out]');
  if (signOutBtn) signOutBtn.onclick = async () => {
    if (await confirmModal('Sign out of this account on this device?')) signOutOfAccount();
  };

  const reconnectDriveBtn = root.querySelector('[data-reconnect-drive]');
  if (reconnectDriveBtn) reconnectDriveBtn.onclick = () => reconnectGoogleDrive();

  root.querySelectorAll('[data-open-entry]').forEach((el) => {
    el.onclick = () => navigate('detail', el.getAttribute('data-open-entry'));
  });
  root.querySelectorAll('[data-review-match]').forEach((el) => {
    el.onclick = () => openMatchReviewCarousel(el.getAttribute('data-review-match'));
  });
  root.querySelectorAll('[data-nav]').forEach((el) => {
    el.onclick = () => {
      const view = el.getAttribute('data-nav');
      if (view === 'home') resetHomeFiltersClean();
      navigate(view);
    };
  });
  root.querySelectorAll('[data-nav-back]').forEach((el) => {
    el.onclick = () => navigateBack();
  });
  // #424: [data-nav-filter] (the old separate Favorites/On HD/NSFW/Artwork
  // "Flag" dropdown) retired -- those four now live in the Playlist dropdown
  // above, wired through [data-home-playlist-pick]/[data-toggle-coll] like
  // every other playlist, so there's no handler left to attach here.
  const searchInput = root.querySelector('#search-input');
  if (searchInput) {
    searchInput.oninput = (ev) => {
      STATE.search = ev.target.value;
      // Same stale-modal issue navigate() guards against — typing here while
      // already on the home view re-renders in place instead of routing
      // through navigate(), so it needs its own closeModal() call too.
      closeModal();
      if (STATE.view === 'home') {
        FILTERS_COLLAPSED = true;
        // Debounce: re-rendering the whole homepage on every keystroke blocks
        // the main thread on phones, so typed characters lag/drop. STATE.search
        // is already updated; render once typing pauses.
        clearTimeout(window.__searchRenderTimer);
        window.__searchRenderTimer = setTimeout(() => { if (STATE.view === 'home') renderHomeInPlace(); }, 300);
      } else {
        // Search lives in the global header now, reachable from any screen —
        // typing while elsewhere jumps to Journal to show results, then
        // restores focus/cursor so the jump doesn't interrupt typing.
        FILTERS_COLLAPSED = true;
        SEARCH_INPUT_SHOULD_FOCUS = true;
        navigate('home');
      }
    };
    if (SEARCH_INPUT_SHOULD_FOCUS) {
      SEARCH_INPUT_SHOULD_FOCUS = false;
      searchInput.focus();
      searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length);
    }
    // Pressing Enter submits the search — blur so the mobile keyboard
    // closes automatically instead of staying up until manually dismissed.
    searchInput.onkeydown = (ev) => { if (ev.key === 'Enter') searchInput.blur(); };
  }
  root.querySelectorAll('[data-media-format-filter]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-media-format-filter');
      STATE.mediaFormatFilter = val === 'ALL' ? null : val;
      render();
    };
  });
  root.querySelectorAll('[data-shelf]').forEach((el) => {
    el.onclick = () => { STATE.shelf = el.getAttribute('data-shelf'); render(); };
  });
  root.querySelectorAll('[data-story-status-filter]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-story-status-filter');
      STATE.storyStatusFilter = val === 'ALL' ? null : val;
      render();
    };
  });
  // #415: Shelf/Story Status/Format/Award/Playlist on the homepage are now
  // the shared renderDropdownToggle component instead of native <select>s,
  // so their click targets changed to data-home-*-pick attributes read by
  // the generic [data-dd-toggle] delegation for open/close -- these
  // handlers just do the selecting. Clicking an already-selected item
  // clears it back to "ALL" (no filter), same toggle-off convention used
  // everywhere else a single-select dropdown in this app clears itself.
  root.querySelectorAll('[data-home-shelf-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-home-shelf-pick');
      STATE.shelf = STATE.shelf === val ? 'ALL' : val;
      render();
    };
  });
  root.querySelectorAll('[data-home-status-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-home-status-pick');
      STATE.storyStatusFilter = STATE.storyStatusFilter === val ? null : val;
      render();
    };
  });
  root.querySelectorAll('[data-home-format-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-home-format-pick');
      STATE.mediaFormatFilter = STATE.mediaFormatFilter === val ? null : val;
      render();
    };
  });
  root.querySelectorAll('[data-home-playlist-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-home-playlist-pick');
      STATE.playlistFilter = STATE.playlistFilter === val ? null : val;
      render();
    };
  });
  // #410: the Tags filter's own toggle is now a generic [data-dd-toggle]
  // handled by the document-level delegation (OPEN_DROPDOWN_ID), same as
  // every other dropdown -- no dedicated handler needed here anymore.
  root.querySelectorAll('[data-toggle-home-tag]').forEach((el) => {
    el.onclick = () => {
      const t = el.getAttribute('data-toggle-home-tag');
      if (STATE.tagFilters.includes(t)) STATE.tagFilters = STATE.tagFilters.filter((x) => x !== t);
      else STATE.tagFilters.push(t);
      render();
    };
  });
  const homeTagFilterSearch = root.querySelector('#home-tag-filter-search');
  if (homeTagFilterSearch) {
    homeTagFilterSearch.oninput = () => {
      const q = homeTagFilterSearch.value.toLowerCase();
      root.querySelectorAll('#home-tag-pool .tag-pool-chip').forEach((chip) => {
        chip.style.display = chip.getAttribute('data-toggle-home-tag').toLowerCase().includes(q) ? '' : 'none';
      });
    };
    // #472: drop straight into typing the instant this dropdown opens.
    if (HOME_TAG_FILTER_AUTOFOCUS) { homeTagFilterSearch.focus(); HOME_TAG_FILTER_AUTOFOCUS = false; }
  }
  const tagMsClear = root.querySelector('[data-tag-ms-clear]');
  if (tagMsClear) tagMsClear.onclick = () => { STATE.tagFilters = []; render(); };
  wireSearchablePickPanel(root, 'home-playlist-search', 'home-playlist-pool');
  const filtersToggleBtn = root.querySelector('[data-toggle-filters]');
  if (filtersToggleBtn) filtersToggleBtn.onclick = () => {
    FILTERS_COLLAPSED = !FILTERS_COLLAPSED;
    const filtersEl = document.getElementById('filters-collapsible');
    if (filtersEl) filtersEl.classList.toggle('collapsed', FILTERS_COLLAPSED);
    filtersToggleBtn.textContent = FILTERS_COLLAPSED ? '▸ Show Filters' : '▴ Hide Filters';
  };
  root.querySelectorAll('[data-toggle-home-section]').forEach((el) => {
    el.onclick = async () => {
      const rowId = el.getAttribute('data-toggle-home-section');
      await toggleHomeSectionCollapsed(rowId);
      const collapsed = HOME_COLLAPSED_SECTIONS.has(rowId);
      const bodyEl = document.getElementById(rowId);
      if (bodyEl) bodyEl.classList.toggle('collapsed', collapsed);
      const chevron = el.querySelector('.home-section-chevron');
      if (chevron) chevron.textContent = collapsed ? '▸' : '▾';
    };
  });
  root.querySelectorAll('[data-rating-filter-field]').forEach((el) => {
    el.onchange = () => {
      const field = el.getAttribute('data-rating-filter-field');
      const val = el.value;
      STATE[field] = val ? Number(val) : null;
      render();
    };
  });
  root.querySelectorAll('[data-flag-filter]').forEach((el) => {
    el.onclick = () => {
      const c = el.getAttribute('data-flag-filter');
      STATE.flagFilter = STATE.flagFilter === c ? null : c;
      render();
    };
  });
  // #429: single Link Status dropdown replaces the separate Linked/Unlinked
  // buttons -- picking one turns the other off, since a read can't be both.
  root.querySelectorAll('[data-home-linkstatus-pick]').forEach((el) => {
    el.onclick = () => {
      const v = el.getAttribute('data-home-linkstatus-pick');
      if (v === 'linked') {
        STATE.linkFilter = !STATE.linkFilter;
        STATE.noLinkFilter = false;
      } else {
        STATE.noLinkFilter = !STATE.noLinkFilter;
        STATE.linkFilter = false;
      }
      render();
    };
  });
  // #484: Rating dropdown -- same toggle-off-when-already-picked convention
  // as every other single-select dropdown here.
  root.querySelectorAll('[data-home-rating-pick]').forEach((el) => {
    el.onclick = () => {
      const val = Number(el.getAttribute('data-home-rating-pick'));
      STATE.qualityFilter = STATE.qualityFilter === val ? null : val;
      render();
    };
  });
  // #434: Main Character/Main Lead filter box dropdowns -- same toggle-off-
  // on-repick pattern as Story Status/Format above.
  [['mcflag', 'mcFlagFilter'], ['mcposition', 'mcPositionFilter'], ['mcdynamic', 'mcDynamicFilter'], ['mcbodytype', 'mcBodyTypeFilter'],
   ['mlflag', 'mlFlagFilter'], ['mlposition', 'mlPositionFilter'], ['mldynamic', 'mlDynamicFilter'], ['mlbodytype', 'mlBodyTypeFilter']].forEach(([attr, field]) => {
    root.querySelectorAll(`[data-home-${attr}-pick]`).forEach((el) => {
      el.onclick = () => {
        const val = el.getAttribute(`data-home-${attr}-pick`);
        STATE[field] = STATE[field] === val ? null : val;
        render();
      };
    });
  });
  const addBtn = root.querySelector('[data-add-entry]');
  if (addBtn) addBtn.onclick = openAddModal;
  const proxyUrlInput = root.querySelector('#proxy-url-input');
  if (proxyUrlInput) proxyUrlInput.onblur = () => {
    setProxyUrl(proxyUrlInput.value);
    showToast('Settings saved');
  };
  const bgModeBtns = root.querySelectorAll('[data-bg-mode-pick]');
  bgModeBtns.forEach((btn) => {
    btn.onclick = () => {
      saveBgMode(btn.getAttribute('data-bg-mode-pick'));
      render();
    };
  });
  const reconnectDriveAccountBtn = root.querySelector('[data-reconnect-drive-account]');
  if (reconnectDriveAccountBtn) reconnectDriveAccountBtn.onclick = () => reconnectGoogleDrive();
  // #278: individual item modals (Details header icon actions, plus any other
  // icon+label pairing) only had the tiny emoji <button> itself as the click
  // target, with the text label sitting outside it as an inert sibling span.
  // Make the whole pill (icon-action) container forward clicks to its inner
  // button, so tapping the label works exactly like tapping the emoji.
  root.querySelectorAll('.icon-action').forEach((action) => {
    const innerBtn = action.querySelector('button');
    if (!innerBtn) return;
    action.style.cursor = 'pointer';
    action.onclick = (ev) => {
      if (ev.target === innerBtn || innerBtn.contains(ev.target)) return;
      innerBtn.click();
    };
  });

  // Detail view handlers
  const favBtn = root.querySelector('[data-toggle-fav]');
  if (favBtn) favBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (e.favorite) {
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== FAVORITE_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== FAVORITE_TAG_KEY);
    } else {
      e.customTags = [...(e.customTags || []), 'Favorite'];
    }
    await saveEntry(e); render();
  };
  const readingLinkInput = root.querySelector('#reading-link-input');
  const readingLinkEntryId = STATE.entryId;
  if (readingLinkInput) readingLinkInput.onblur = async () => {
    let val = readingLinkInput.value.trim();
    if (!val) return;
    if (!/^https?:\/\//i.test(val)) val = 'https://' + val;
    const e = getEntry(readingLinkEntryId);
    if (!e) return;
    // #423: skip the save (and the stale-id risk of re-reading STATE.entryId
    // here) when nothing actually changed -- same fix as the chapter input
    // and notes box, same reason: saveEntry() unconditionally re-stamps and
    // re-pushes the WHOLE entry, not just this field.
    if (val === (e.readingLink || '')) return;
    e.readingLink = val;
    await saveEntry(e);
    render();
  };
  const clearReadingLinkBtn = root.querySelector('[data-clear-reading-link]');
  if (clearReadingLinkBtn) clearReadingLinkBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (!e) return;
    e.readingLink = '';
    await saveEntry(e);
    render();
  };
  const currentChapterInput = root.querySelector('#current-chapter-input');
  // #417/#418: stamps chapterUpdatedAt only when the chapter value actually
  // changed on blur -- that timestamp is what the Currently Reading
  // homepage shelf (only that shelf) now sorts by, most-recent-first, per
  // her request. Just re-blurring without changing anything (or editing
  // any other field on this page) never bumps it.
  // #418 fix: this field's entry id used to be read from STATE.entryId
  // *inside* the handler -- but tapping a nav button (Home/back/etc) calls
  // navigate(), which sets STATE.entryId to the NEXT screen's id and only
  // then calls render(), which is what actually removes this input from
  // the page and fires its blur. So by the time this ran, STATE.entryId
  // already pointed at the new screen (null, for Home) and getEntry()
  // returned nothing -- the edit silently never saved, which is exactly
  // why editing the chapter box and tapping away never moved the read to
  // the front of Currently Reading. Capturing the entry id once, when this
  // handler is bound (while this page's own entry is still the current
  // one), fixes it regardless of how the field loses focus.
  wireSearchablePickPanel(root, 'coll-playlist-search', 'coll-playlist-pool');
  const chapterEntryId = STATE.entryId;
  if (currentChapterInput) currentChapterInput.onblur = async () => {
    const e = getEntry(chapterEntryId);
    if (!e) return;
    const newVal = currentChapterInput.value.trim();
    // #423: this used to call saveEntry(e) unconditionally below even when
    // newVal matched the existing value -- so just tapping into this box
    // and away again re-saved (and re-stamped) the WHOLE entry, same root
    // cause as #422. Skipping the save entirely on a no-op blur, like the
    // notes box now does, is what actually stops the resave.
    if (newVal === (e.currentChapter || '')) return;
    e.currentChapter = newVal;
    e.chapterUpdatedAt = Date.now();
    await saveEntry(e);
  };
  const hdBtn = root.querySelector('[data-toggle-hd]');
  if (hdBtn) hdBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (isOnDrive(e)) {
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== ON_DRIVE_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== ON_DRIVE_TAG_KEY);
    } else {
      e.customTags = [...(e.customTags || []), 'On HD'];
    }
    await saveEntry(e); render();
  };
  // Hentai toggle — same tag-based on/off pattern as On HD above. Since
  // isHentai() just checks whether the entry has a "hentai" tag, typing that
  // tag in manually has the same effect as tapping this button; they're two
  // paths to the same underlying state, per her spec.
  const hentaiBtn = root.querySelector('[data-toggle-hentai]');
  if (hentaiBtn) hentaiBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (isHentai(e)) {
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== HENTAI_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== HENTAI_TAG_KEY);
    } else {
      e.customTags = [...(e.customTags || []), 'Hentai'];
    }
    await saveEntry(e); render();
  };
  const artworkBtn = root.querySelector('[data-toggle-artwork]');
  if (artworkBtn) artworkBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (isArtwork(e)) {
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== ARTWORK_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== ARTWORK_TAG_KEY);
    } else {
      e.customTags = [...(e.customTags || []), 'Artwork'];
    }
    await saveEntry(e); render();
  };
  const bwBtn = root.querySelector('[data-toggle-bw]');
  if (bwBtn) bwBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (isBWStyle(e)) {
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== BW_STYLE_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== BW_STYLE_TAG_KEY);
    } else {
      e.customTags = [...(e.customTags || []), 'BW Coloring'];
    }
    await saveEntry(e); render();
  };
  const colorBtn = root.querySelector('[data-toggle-color]');
  if (colorBtn) colorBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    if (isColorStyle(e)) {
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== COLOR_STYLE_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== COLOR_STYLE_TAG_KEY);
    } else {
      e.customTags = [...(e.customTags || []), 'Color'];
    }
    await saveEntry(e); render();
  };
  const deleteBtn = root.querySelector('[data-delete-entry]');
  if (deleteBtn) deleteBtn.onclick = async () => {
    const id = deleteBtn.getAttribute('data-delete-entry');
    const e = getEntry(id);
    if (!e) return;
    if (!await confirmModal(`Delete "${e.title}" for good? This can't be undone.`)) return;
    await deleteEntry(id);
    showToast('Deleted');
    navigate('home');
  };
  // querySelectorAll (not querySelector) — this same attribute is now used
  // both for the single 🔀 icon on an entry's own detail header AND for a
  // "Merge into…" button per item inside each Review Duplicates group, so
  // there can legitimately be more than one on screen at once.
  root.querySelectorAll('[data-merge-entry]').forEach((el) => {
    el.onclick = () => openMergePickerModal(el.getAttribute('data-merge-entry'));
  });
  root.querySelectorAll('[data-merge-group-source]').forEach((el) => {
    el.onclick = () => {
      const sourceId = el.getAttribute('data-merge-group-source');
      const targets = (el.getAttribute('data-merge-group-targets') || '').split(',').filter(Boolean);
      if (targets.length === 1) {
        mergeDuplicateGroupItem(sourceId, targets[0]);
      } else if (targets.length > 1) {
        // 3+ items flagged as possible duplicates together — ask which of
        // the other items in *this* comparison to merge into, rather than
        // reopening a full-library picker.
        const options = targets.map((id) => getEntry(id)).filter(Boolean);
        openModal(`
          <h3>Merge into which one?</h3>
          <div style="display:flex;flex-direction:column;gap:6px;">
            ${options.map((o) => `<button class="ref-btn" style="width:100%;text-align:left;" data-merge-group-pick="${o.id}">${escapeHtml(o.title)}</button>`).join('')}
          </div>
          <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button></div>
        `);
        document.querySelectorAll('[data-merge-group-pick]').forEach((btn) => {
          btn.onclick = () => { closeModal(); mergeDuplicateGroupItem(sourceId, btn.getAttribute('data-merge-group-pick')); };
        });
      }
    };
  });
  root.querySelectorAll('[data-shelf-btn]').forEach((btn) => {
    btn.onclick = async () => {
      const e = getEntry(STATE.entryId);
      const prevShelf = e.shelf;
      e.shelf = btn.getAttribute('data-shelf-btn');
      if (FINISHED_SHELVES.includes(e.shelf) && !FINISHED_SHELVES.includes(prevShelf)) e.completedAt = new Date().toISOString();
      await saveEntry(e);
      showToast('Shelf updated');
      render();
    };
  });
  root.querySelectorAll('[data-status-btn]').forEach((btn) => {
    btn.onclick = async () => {
      const e = getEntry(STATE.entryId);
      const val = btn.getAttribute('data-status-btn');
      e.status = (e.status === val) ? '' : val;
      await saveEntry(e);
      showToast('Saved!');
      render();
    };
  });
  // #411: Shelf/Story Status/Format/Style are now the shared single-select
  // dropdown (renderDropdownToggle) instead of native <select>s -- each
  // pool item carries its own data-*-pick attribute, and the dropdown
  // itself dismisses after a pick via the close-on-pick handling in the
  // document-level [data-dd-toggle] delegation near the bottom of this file.
  root.querySelectorAll('[data-shelf-pick]').forEach((el) => {
    el.onclick = async () => {
      const e = getEntry(STATE.entryId);
      const prevShelf = e.shelf;
      e.shelf = el.getAttribute('data-shelf-pick');
      // Keeps the Completed shelf's "most recently finished first" sort, and
      // the new Database > History list (#481), working.
      if (FINISHED_SHELVES.includes(e.shelf) && !FINISHED_SHELVES.includes(prevShelf)) e.completedAt = new Date().toISOString();
      await saveEntry(e);
      showToast('Shelf updated');
      render();
    };
  });
  root.querySelectorAll('[data-status-pick]').forEach((el) => {
    el.onclick = async () => {
      const e = getEntry(STATE.entryId);
      const val = el.getAttribute('data-status-pick');
      e.status = e.status === val ? '' : val;
      await saveEntry(e);
      showToast('Status updated');
      render();
    };
  });
  root.querySelectorAll('[data-format-pick]').forEach((el) => {
    el.onclick = async () => {
      const e = getEntry(STATE.entryId);
      const val = el.getAttribute('data-format-pick');
      e.mediaFormat = e.mediaFormat === val ? null : val;
      await saveEntry(e);
      showToast('Format updated');
      render();
    };
  });
  // #402: Style dropdown drives the same underlying tag-based storage
  // (isBWStyle/isColorStyle just check for the BW Coloring/Color tags).
  root.querySelectorAll('[data-style-pick]').forEach((el) => {
    el.onclick = async () => {
      const e = getEntry(STATE.entryId);
      const val = el.getAttribute('data-style-pick');
      const already = (val === 'bw' && isBWStyle(e)) || (val === 'color' && isColorStyle(e));
      e.tags = (e.tags || []).filter((t) => normalizeTagKey(t) !== BW_STYLE_TAG_KEY && normalizeTagKey(t) !== COLOR_STYLE_TAG_KEY);
      e.customTags = (e.customTags || []).filter((t) => normalizeTagKey(t) !== BW_STYLE_TAG_KEY && normalizeTagKey(t) !== COLOR_STYLE_TAG_KEY);
      if (!already) {
        if (val === 'bw') e.customTags = [...e.customTags, 'BW Coloring'];
        if (val === 'color') e.customTags = [...e.customTags, 'Color'];
      }
      await saveEntry(e);
      showToast('Style updated');
      render();
    };
  });
  root.querySelectorAll('[data-rating]').forEach((container) => {
    const field = container.getAttribute('data-rating');
    container.querySelectorAll('[data-rate]').forEach((star) => {
      star.onclick = async () => {
        const e = getEntry(STATE.entryId);
        const val = Number(star.getAttribute('data-rate'));
        e[field] = e[field] === val ? 0 : val; // tap same value again to clear
        await saveEntry(e); render();
      };
    });
  });
  root.querySelectorAll('[data-flag-pick]').forEach((el) => {
    el.onclick = async () => {
      const [who, color] = el.getAttribute('data-flag-pick').split(':');
      const e = getEntry(STATE.entryId);
      const newColor = e[who].flag === color ? null : color;
      e[who].flag = newColor;
      // #345: keep the commensurate tag in sync one-way (flag -> tag).
      // Only one flag can be active per lead at a time, so drop whichever
      // color's tag was there before, then add the new one if any.
      e.customTags = e.customTags || [];
      FLAG_COLORS.forEach((c) => {
        const tn = flagTagName(c, who).toLowerCase();
        e.customTags = e.customTags.filter((t) => t.toLowerCase() !== tn);
      });
      if (newColor) {
        const tn = flagTagName(newColor, who);
        if (!e.customTags.some((t) => t.toLowerCase() === tn.toLowerCase())) e.customTags.push(tn);
      }
      // #467: her call -- now that there's no separate Position/Physique
      // filter UI relying on the auto-generated combo tags, she wants that
      // automation gone (it was the whole source of the Manage Tags mismatch
      // chase above): every combo/standalone tag that already existed got
      // converted to a normal, freely-manageable tag once
      // (convertAutomatedAttrTagsToRegularOnce), and from here on a Flag
      // pick no longer auto-adds/removes its Position x Flag combo tag the
      // way syncComboTags() used to.
      await saveEntry(e); render();
    };
  });
  // #398/#400: one shared wiring loop for every multi-select lead-attribute
  // row (position, bodyType, dynamic, temperament, archetype, energy) --
  // each toggles membership in its own array field on e.semi/e.uke.
  // #427: of these, temperament/archetype/energy/customPersonality are the
  // Personality fields -- a pick on either of those also needs
  // syncPersonalityTags() so it shows up in the homepage's regular Tags
  // filter (her request), same one-way field->tag sync flagTagName() does
  // for Flag. Position/bodyType/dynamic are untouched by that.
  const PERSONALITY_FIELDS = new Set(['temperament', 'archetype', 'energy', 'customPersonality']);
  // #467: position/bodyType/dynamic used to also feed the combo tags (see
  // syncComboTags) on every pick -- her call was to drop that automation now
  // that nothing in the UI still depends on it, converting whatever combo/
  // standalone tags already existed into normal manageable ones instead (see
  // convertAutomatedAttrTagsToRegularOnce). Picking Position/Body Type/
  // Dynamic now only ever sets that lead's own field, nothing more.
  [
    ['data-position-pick', 'position'],
    ['data-bodytype-pick', 'bodyType'],
    ['data-dynamic-pick', 'dynamic'],
    ['data-temperament-pick', 'temperament'],
    ['data-archetype-pick', 'archetype'],
    ['data-energy-pick', 'energy'],
    // #425: free-typed/migrated Personality words (see CUSTOM_PERSONALITY_WORDS
    // and renderLeadPickDropdown's personality branch below) -- same toggle
    // mechanics as temperament/archetype/energy, just backed by a per-lead
    // array that isn't a fixed hardcoded list.
    ['data-custompers-pick', 'customPersonality'],
  ].forEach(([attr, field]) => {
    root.querySelectorAll(`[${attr}]`).forEach((el) => {
      el.onclick = async () => {
        const [who, val] = el.getAttribute(attr).split(':');
        const e = getEntry(STATE.entryId);
        const arr = toPickArray(e[who][field]);
        // #453: only customPersonality draws from the prunable pool --
        // track whether this click is turning one OFF, so an orphaned
        // custom word gets cleaned up right away instead of lingering.
        const unpickingCustom = field === 'customPersonality' && arr.includes(val);
        e[who][field] = arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val];
        if (PERSONALITY_FIELDS.has(field)) syncPersonalityTags(e);
        await saveEntry(e);
        if (unpickingCustom) await pruneUnusedCustomPersonalityWords();
        render();
      };
    });
  });
  // #425: Personality's search-and-add box, one per lead (uke/semi), wired
  // the same way as the Tags container's own "Type a tag and press Enter..."
  // box: typing filters the pool chips client-side, Enter adds a brand-new
  // word to the shared, managed CUSTOM_PERSONALITY_WORDS list (persisted/
  // synced, not a hardcoded const) and turns it on for whichever lead this
  // box belongs to. Entry id captured once up front, same stale-id guard as
  // every other field on this page.
  const personalityEntryId = STATE.entryId;
  root.querySelectorAll('[data-personality-who]').forEach((input) => {
    const who = input.getAttribute('data-personality-who');
    input.oninput = () => {
      const q = input.value.toLowerCase();
      const pool = root.querySelector('#personality-pool-' + who);
      if (!pool) return;
      // #457: same "hide the whole section once nothing in it matches"
      // behavior as the Tags container's own search box, now that this
      // pool is sectioned (Position/Dynamic/Body Type/Temperament/
      // Archetype/Energy/Custom) the same way.
      pool.querySelectorAll('.tag-pool-section').forEach((sectionEl) => {
        let anyVisible = false;
        sectionEl.querySelectorAll('[data-pick-label]').forEach((chip) => {
          const match = (chip.getAttribute('data-pick-label') || '').includes(q);
          chip.style.display = match ? '' : 'none';
          if (match) anyVisible = true;
        });
        sectionEl.style.display = anyVisible ? '' : 'none';
      });
    };
    input.onkeydown = async (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const raw = input.value.trim();
      if (!raw) return;
      const e = getEntry(personalityEntryId);
      if (!e) return;
      // #425: LEAD_ENERGY holds {value,label} objects, not plain strings
      // like the other two presets -- flatten to label text before
      // comparing, or this throws on energy's entries.
      const presetLabels = [...LEAD_TEMPERAMENTS, ...LEAD_ARCHETYPES]
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .concat(LEAD_ENERGY.map((o) => o.label));
      const canonical = Array.from(CUSTOM_PERSONALITY_WORDS).find((w) => w.toLowerCase() === raw.toLowerCase())
        || presetLabels.find((w) => w.toLowerCase() === raw.toLowerCase());
      const val = canonical || raw;
      if (!canonical) await addCustomPersonalityWord(val);
      const arr = toPickArray(e[who].customPersonality);
      if (!arr.some((x) => x.toLowerCase() === val.toLowerCase())) {
        e[who].customPersonality = [...arr, val];
        syncPersonalityTags(e);
        await saveEntry(e);
      }
      render();
    };
  });
  // #410: Notes-container lead-attribute dropdowns (Flag, Position, 2nd
  // Gender, Physique, Personality) now open/close via the generic
  // document-level [data-dd-toggle] delegation, same as every other
  // dropdown in the app.
  // #413: [data-char-notes] wiring removed -- no markup emits that attribute
  // anymore (the per-character notes textarea was replaced by the single
  // combined #user-notes rich-text box; see its own wiring below).
  root.querySelectorAll('[data-char-photo]').forEach((el) => {
    el.onchange = () => applyCharPhotoFile(el.getAttribute('data-char-photo'), el.files[0]);
  });
  // #423: same unconditional-resave fix as the chapter/reading-link/notes
  // fields -- capture this page's entry id once at bind time instead of
  // reading STATE.entryId inside the handler (it can point at a different
  // screen by the time blur fires), and skip saveEntry() entirely when the
  // value didn't actually change, so an idle tap into/out of these boxes
  // can't re-stamp and re-push the whole entry.
  root.querySelectorAll('[data-lead-name]').forEach((el) => {
    const leadEntryId = STATE.entryId;
    el.onblur = async () => {
      const who = el.getAttribute('data-lead-name');
      const e = getEntry(leadEntryId);
      if (!e) return;
      const newVal = el.value.trim();
      if (newVal === (e[who].name || '')) return;
      e[who].name = newVal;
      await saveEntry(e);
    };
  });
  root.querySelectorAll('[data-lead-age]').forEach((el) => {
    const leadEntryId = STATE.entryId;
    el.onblur = async () => {
      const who = el.getAttribute('data-lead-age');
      const e = getEntry(leadEntryId);
      if (!e) return;
      const newVal = el.value.trim();
      if (newVal === (e[who].age || '')) return;
      e[who].age = newVal;
      await saveEntry(e);
    };
  });
  const coverUploadInput = root.querySelector('#cover-upload-input');
  if (coverUploadInput) coverUploadInput.onchange = () => applyCoverFile(coverUploadInput.files[0]);
  // Drag-and-drop onto the cover / semi / uke photo slots, in addition to the
  // existing tap-to-pick file inputs — previously requested, wasn't wired up.
  const coverSlotEl = root.querySelector('.cover-slot');
  if (coverSlotEl) wireImageDropZone(coverSlotEl, applyCoverFile);
  root.querySelectorAll('.char-photo-slot').forEach((slotEl) => {
    const input = slotEl.querySelector('[data-char-photo]');
    if (!input) return;
    const who = input.getAttribute('data-char-photo');
    wireImageDropZone(slotEl, (file) => applyCharPhotoFile(who, file));
  });
  const autoSaveDetailFields = [
      ['edit-title', 'title', (v) => v.trim() || null],
      ['edit-altTitle', 'altTitle', (v) => v.trim()],
      ['edit-novelAuthor', 'novelAuthor', (v) => v.trim()],
      ['edit-author', 'author', (v) => v.trim()],
      ['edit-artist', 'artist', (v) => v.trim()],
      ['edit-chapters', 'totalChapters', (v) => (v ? Number(v) : null)],
      ['edit-seasons', 'totalSeasons', (v) => (v ? Number(v) : null)],
    ];
    // #423: captured once, before the per-field loop below, so every one of
    // these fields saves to the entry this page actually belongs to even if
    // STATE.entryId has already moved on to a different screen by blur time
    // -- same root cause/fix as the chapter/reading-link/lead fields and the
    // notes box (#422).
    const detailFieldsEntryId = STATE.entryId;
    autoSaveDetailFields.forEach(([id, field, transform]) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.onblur = async () => {
        const e = getEntry(detailFieldsEntryId);
        if (!e) return;
        const val = transform(el.value);
        const nextVal = (field === 'title' && !val) ? e.title : val;
        // Skip entirely on a no-op blur (tapped in, tapped out, nothing
        // typed) -- saveEntry() always re-stamps AND re-pushes the whole
        // entry to Firestore, not just this one field, so doing that on
        // every idle blur is what was silently overwriting tags/images/notes
        // elsewhere with a stale local copy.
        if (nextVal === e[field]) return;
        e[field] = nextVal;
        // Filling in Novel (author) means she's just told the app this is
        // adapted from a web novel -- tag it the same way she'd tag it by
        // hand instead of leaving her to remember to do it separately.
        // Only ever adds the tag, never removes it on clearing the field
        // back out -- she may have kept/edited that tag for her own reasons
        // since, and blanking one field shouldn't silently undo that.
        if (field === 'novelAuthor' && val) {
          const already = [...(e.tags || []), ...(e.customTags || [])].some((t) => normalizeTagKey(t) === normalizeTagKey('Based on a Web Novel'));
          if (!already && !isHiddenTag('Based on a Web Novel')) e.customTags = [...(e.customTags || []), 'Based on a Web Novel'];
        }
        await saveEntry(e);
      };
    });
    // #460: Title/Alt Title/Novel/Author/Artist are now single-row textareas
    // that grow to a second row when the text doesn't fit (instead of an
    // <input>, which just scrolls past the edge) -- size each one to its
    // content right after render, and again on every keystroke.
    root.querySelectorAll('textarea.field-line-input').forEach((ta) => {
      const resize = () => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; };
      resize();
      ta.oninput = resize;
    });
    const statusSelectDetailEl = document.getElementById('edit-status');
    if (statusSelectDetailEl) statusSelectDetailEl.onchange = async () => {
      const e = getEntry(STATE.entryId);
      e.status = statusSelectDetailEl.value.trim();
      await saveEntry(e);
      showToast('Saved!');
      render();
    };
    const tagEditToggleBtn = root.querySelector('[data-tag-edit-toggle]');
  if (tagEditToggleBtn) tagEditToggleBtn.onclick = () => { TAG_EDIT_MODE = true; render(); };
  const cancelTagEditBtn = root.querySelector('[data-cancel-tag-edit]');
  if (cancelTagEditBtn) cancelTagEditBtn.onclick = () => {
    TAG_EDIT_MODE = false;
    TAG_EDIT_STATE = { entryId: null, removed: new Set(), added: [] };
    render();
  };
  const newTagInput = root.querySelector('#new-tag-input');
  if (newTagInput) {
    newTagInput.onkeydown = (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const raw = newTagInput.value.trim();
      if (!raw) return;
      if (isHiddenTag(raw)) { showToast("That tag is blocked or was deleted before \u2014 it's hidden on purpose"); return; }
      const ts = getTagEditState(STATE.entryId);
      const e = getEntry(STATE.entryId);
      // #446: this box let a typed casing variant ("golden retriever energy")
      // slip through as a brand-new, separately-cased tag whenever this
      // particular entry didn't already happen to carry the existing-cased
      // version ("Golden Retriever Energy") -- that's exactly how the
      // Golden Retriever Energy / handicapped duplicates got created in the
      // first place. The newer inline add-tag box (new-tag-input-inline)
      // already snaps to whatever casing is already in use anywhere in the
      // app (same idea as tagRenameFlow's #384 fix); doing the same lookup
      // here closes this box's copy of the same gap.
      const allGlobalTags = Object.keys(allTagCounts());
      const canonical = [...(e.tags || []), ...(e.customTags || []), ...ts.added, ...allGlobalTags].find((t) => t.toLowerCase() === raw.toLowerCase());
      const val = canonical || raw;
      const already = [...(e.tags || []), ...(e.customTags || []), ...ts.added].some((t) => t.toLowerCase() === val.toLowerCase());
      if (!already) { ts.added.push(val); markTagFirstSeen(val); }
      newTagInput.value = '';
      render();
    };
  }
  root.querySelectorAll('[data-toggle-pool-tag]').forEach((el) => {
    el.onclick = () => {
      const t = el.getAttribute('data-toggle-pool-tag');
      const ts = getTagEditState(STATE.entryId);
      const e = getEntry(STATE.entryId);
      const isOriginal = (e.tags || []).includes(t) || (e.customTags || []).includes(t);
      if (isOriginal) {
        if (ts.removed.has(t)) ts.removed.delete(t); else ts.removed.add(t);
      } else {
        const idx2 = ts.added.indexOf(t);
        if (idx2 === -1) ts.added.push(t); else ts.added.splice(idx2, 1);
      }
      render();
    };
  });
  root.querySelectorAll('[data-toggle-tag]').forEach((el) => {
    el.onclick = () => {
      const t = el.getAttribute('data-toggle-tag');
      const ts = getTagEditState(STATE.entryId);
      if (ts.removed.has(t)) ts.removed.delete(t); else ts.removed.add(t);
      render();
    };
  });
  root.querySelectorAll('[data-toggle-added]').forEach((el) => {
    el.onclick = () => {
      const t = el.getAttribute('data-toggle-added');
      const ts = getTagEditState(STATE.entryId);
      ts.added = ts.added.filter((x) => x !== t);
      render();
    };
  });
  const saveTagsBtn = root.querySelector('[data-save-tags]');
  if (saveTagsBtn) saveTagsBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    const ts = getTagEditState(STATE.entryId);
    e.tags = (e.tags || []).filter((t) => !ts.removed.has(t));
    e.customTags = (e.customTags || []).filter((t) => !ts.removed.has(t)).concat(ts.added);
    await saveEntry(e);
    TAG_EDIT_STATE = { entryId: null, removed: new Set(), added: [] };
    TAG_EDIT_MODE = false;
    showToast('Tags saved!');
    render();
  };
  // #402: fixes the reported "tag box scroll jump" bug. A touch-drag that
  // starts on a tag-pool chip (while trying to scroll the pool) can still
  // fire a synthetic click at touchend if the finger didn't move far enough
  // for the browser to treat it as a scroll -- that mis-click toggled the
  // tag under the finger, which called render() and rebuilt the whole page,
  // which reset the (newly recreated) tag-pool's scroll back to the top.
  // Tracking touch movement and swallowing the click once it looks like a
  // drag stops that mis-click at the source, covering every .tag-pool box
  // (detail tags, playlist/award add panel, home tag filter) the same way.
  // #452: the original 6px tolerance here turned out to be too tight the
  // other direction -- normal finger jitter during an ordinary tap (no
  // scrolling at all) was enough to cross it, so a deliberate tap on a tag
  // got silently swallowed as a "drag" and nothing got added/removed, with
  // no error shown. Raised to 10px, the more typical touch-slop tolerance,
  // so it still catches a real scroll-drag but stops eating plain taps.
  root.querySelectorAll('.tag-pool').forEach((pool) => {
    let dragStart = null;
    pool.addEventListener('touchstart', (ev) => {
      const t = ev.touches[0];
      dragStart = { x: t.clientX, y: t.clientY };
      pool.dataset.dragged = '';
    }, { passive: true });
    pool.addEventListener('touchmove', (ev) => {
      if (!dragStart) return;
      const t = ev.touches[0];
      if (Math.abs(t.clientX - dragStart.x) > 10 || Math.abs(t.clientY - dragStart.y) > 10) pool.dataset.dragged = '1';
    }, { passive: true });
    pool.addEventListener('click', (ev) => {
      if (pool.dataset.dragged === '1') {
        pool.dataset.dragged = '';
        ev.stopPropagation();
        ev.preventDefault();
      }
    }, true);
  });
  // #410: the Tags section header's open/close toggle is now handled by
  // the generic document-level [data-dd-toggle] delegation, same as every
  // other dropdown. Opening it deliberately leaves focus alone (autofocus
  // used to fire the instant the panel opened, which popped the mobile
  // keyboard just from tapping "+ NEW TAG" to browse the pool below it --
  // it should only fire after she's already typing; see the Enter-key
  // handler below, which still sets it after a tag is added so she can
  // chain-add another without re-tapping the box).
  // #480: shared by the live oninput filter below and by the restore-after-
  // render step right after it, so a chain of picks keeps narrowing the
  // same query instead of each render snapping the pool's filter back to
  // showing everything. The pool itself (#detail-tag-pool) always stays
  // visible the moment the search bar is open -- only which chips inside it
  // are shown/hidden depends on the query, per her correction.
  const applyTagPoolFilter = (q) => {
    // #452: chips are now wrapped in a per-section .tag-pool-section div
    // (with the plain-text category divider as its first child) rather
    // than sitting loose in #detail-tag-pool -- hide a whole section
    // (divider included) once none of its chips match the search, so she
    // never sees an empty "KINK" label with nothing matching underneath.
    root.querySelectorAll('#detail-tag-pool .tag-pool-section').forEach((sectionEl) => {
      let anyVisible = false;
      sectionEl.querySelectorAll('.tag-pool-chip').forEach((chip) => {
        const match = chip.getAttribute('data-toggle-detail-tag').toLowerCase().includes(q);
        chip.style.display = match ? '' : 'none';
        if (match) anyVisible = true;
      });
      sectionEl.style.display = anyVisible ? '' : 'none';
    });
    // A caller that passed a real single `sec` (not the grouped "all
    // tags" pool) still renders its chips loose, with no wrapper -- cover
    // that shape too.
    root.querySelectorAll('#detail-tag-pool > .tag-pool-chip').forEach((chip) => {
      chip.style.display = chip.getAttribute('data-toggle-detail-tag').toLowerCase().includes(q) ? '' : 'none';
    });
  };
  const newTagInputInline = root.querySelector('#new-tag-input-inline');
  if (newTagInputInline) {
    if (TAG_ADD_AUTOFOCUS) { newTagInputInline.focus(); TAG_ADD_AUTOFOCUS = false; }
    // #479: restore an in-progress search across the render a tag-pick
    // triggers -- without this, clicking one suggestion would wipe the
    // input and re-hide the pool, forcing her to retype the query before
    // she could pick the next one.
    if (TAG_ADD_QUERY) { newTagInputInline.value = TAG_ADD_QUERY; applyTagPoolFilter(TAG_ADD_QUERY.toLowerCase()); }
    newTagInputInline.oninput = () => {
      TAG_ADD_QUERY = newTagInputInline.value;
      applyTagPoolFilter(newTagInputInline.value.toLowerCase());
    };
    newTagInputInline.onkeydown = async (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const raw = newTagInputInline.value.trim();
      if (!raw) { OPEN_DROPDOWN_ID = null; TAG_ADD_QUERY = ''; render(); return; }
      {
        const _hk = normalizeTagKey(raw);
        if (USER_HIDDEN_TAG_KEYS.has(_hk) && !HIDDEN_TAG_KEYS.has(_hk) && !DELETED_TAG_KEYS.has(_hk)) {
          await setTagSoftHidden(raw, false); // user is deliberately using it -> unhide
        } else if (isHiddenTag(raw)) { showToast("That tag is blocked or was deleted before — it's hidden on purpose"); return; }
      }
      const e = getEntry(STATE.entryId);
      const existingTags = [...(e.tags || []), ...(e.customTags || [])];
      const allGlobalTags = Object.keys(allTagCounts());
      const canonical = [...existingTags, ...allGlobalTags].find((t) => t.toLowerCase() === raw.toLowerCase());
      const val = canonical || raw;
      if (existingTags.some((t) => t.toLowerCase() === val.toLowerCase())) {
        showToast('Already tagged with "' + val + '"');
        return;
      }
      e.customTags = [...(e.customTags || []), val];
      // #452: stamp this tag's first-added time now if it's genuinely new
      // (markTagFirstSeen is itself a no-op if it's already tracked, e.g.
      // an existing tag she typed the exact name of).
      markTagFirstSeen(val);
      // #369/#449: a brand-new tag (never used anywhere before) used to get
      // pinned to whichever section box its "+ NEW TAG" was opened from.
      // Now that adding goes through the one shared, unsectioned "+ Add
      // Tag" box (TAG_ADD_ALL_KEY) instead, there's no section context to
      // pin to -- tagSectionOrder() won't contain the sentinel key's
      // "__ALL__" suffix, so this naturally no-ops and the new tag is left
      // unassigned (falls into General for display, flagged in Manage
      // Sections' "Unassigned" bucket) for her to sort into a real section
      // herself, per her explicit request. A real section name would still
      // take this branch correctly if anything else ever opens this panel
      // with one again.
      const openTagSection = OPEN_DROPDOWN_ID && OPEN_DROPDOWN_ID.startsWith('tag:') ? OPEN_DROPDOWN_ID.slice(4) : null;
      if (!canonical && openTagSection && tagSectionOrder().includes(openTagSection)) {
        await setTagSectionOverride(val, openTagSection);
      }
      await saveEntry(e);
      showToast('Tag added');
      TAG_ADD_AUTOFOCUS = true;
      TAG_ADD_QUERY = ''; // #480: back to a fresh empty box (full pool) for the next one
      render();
    };
  }
  root.querySelectorAll('[data-toggle-detail-tag]').forEach((el) => {
    el.onclick = async () => {
      const t = el.getAttribute('data-toggle-detail-tag');
      const e = getEntry(STATE.entryId);
      const existingTags = [...(e.tags || []), ...(e.customTags || [])];
      const match = existingTags.find((x) => x.toLowerCase() === t.toLowerCase());
      if (match) {
        e.tags = (e.tags || []).filter((x) => x !== match);
        e.customTags = (e.customTags || []).filter((x) => x !== match);
        showToast('Tag removed');
      } else {
        e.customTags = [...(e.customTags || []), t];
        if (USER_HIDDEN_TAG_KEYS.has(normalizeTagKey(t))) await setTagSoftHidden(t, false);
        showToast('Tag added');
      }
      await saveEntry(e);
      // #479: send focus (and the still-typed query, restored above) right
      // back into the search box after picking a suggestion, so tapping
      // through several matches in a row doesn't require re-tapping into
      // the box or retyping the search each time.
      TAG_ADD_AUTOFOCUS = true;
      render();
    };
  });
  // #336: Similar reads panel -- bidirectional linking, search-as-you-type.
  const similarSearchInput = root.querySelector('#similar-search-input');
  const similarResultsEl = root.querySelector('#similar-search-results');
  if (similarSearchInput && similarResultsEl) {
    similarSearchInput.oninput = () => {
      const q = similarSearchInput.value.trim().toLowerCase();
      const e = getEntry(STATE.entryId);
      if (!q || !e) { similarResultsEl.style.display = 'none'; similarResultsEl.innerHTML = ''; return; }
      const existing = new Set([e.id, ...(e.similarIds || [])]);
      const matches = ALL_ENTRIES.filter((c) => !existing.has(c.id) && c.title && c.title.toLowerCase().includes(q)).slice(0, 8);
      similarResultsEl.innerHTML = matches.length
        ? matches.map((c) => `<button class="ref-btn" style="width:100%;text-align:left;margin-bottom:6px;" data-add-similar="${escapeHtml(c.id)}">${isBookFormat(c) ? '\ud83d\udcd6' : '\ud83d\udcfa'} ${escapeHtml(c.title)}</button>`).join('')
        : '<div style="color:var(--text-dim);font-size:12px;padding:6px 8px;">No matches.</div>';
      similarResultsEl.style.display = '';
    };
    // On phones, tapping a result blurs the input first; the old 150ms hide
    // removed the list before the tap's click fired, so nothing attached.
    // Remember that a press started on the list and don't hide in that case.
    similarResultsEl.addEventListener('pointerdown', () => { similarResultsEl._keep = true; setTimeout(() => { similarResultsEl._keep = false; }, 2500); });
    similarResultsEl.addEventListener('touchstart', () => { similarResultsEl._keep = true; setTimeout(() => { similarResultsEl._keep = false; }, 2500); }, { passive: true });
    similarSearchInput.onblur = () => { setTimeout(() => { if (!similarResultsEl._keep) similarResultsEl.style.display = 'none'; }, 250); };
    similarResultsEl.onclick = async (ev) => {
      similarResultsEl._keep = false;
      const chip = ev.target.closest('[data-add-similar]');
      if (!chip) return;
      const sid = chip.getAttribute('data-add-similar');
      const e = getEntry(STATE.entryId);
      const other = getEntry(sid);
      if (!e || !other) return;
      e.similarIds = e.similarIds || [];
      other.similarIds = other.similarIds || [];
      if (!e.similarIds.includes(sid)) e.similarIds.push(sid);
      if (!other.similarIds.includes(e.id)) other.similarIds.push(e.id);
      await saveEntry(e);
      await saveEntry(other);
      showToast('Linked as similar');
      render();
    };
  }
  root.querySelectorAll('[data-view-similar]').forEach((el) => {
    el.onclick = () => navigate('detail', el.getAttribute('data-view-similar'));
  });
  root.querySelectorAll('[data-remove-similar]').forEach((el) => {
    el.onclick = async (ev) => {
      ev.stopPropagation();
      const sid = el.getAttribute('data-remove-similar');
      const e = getEntry(STATE.entryId);
      if (!e) return;
      const other = getEntry(sid);
      e.similarIds = (e.similarIds || []).filter((x) => x !== sid);
      await saveEntry(e);
      if (other) {
        other.similarIds = (other.similarIds || []).filter((x) => x !== e.id);
        await saveEntry(other);
      }
      render();
    };
  });
  root.querySelectorAll('[data-remove-tag]').forEach((el) => {
    el.onclick = async () => {
      const t = el.getAttribute('data-remove-tag');
      const e = getEntry(STATE.entryId);
      e.tags = (e.tags || []).filter((x) => x !== t);
      e.customTags = (e.customTags || []).filter((x) => x !== t);
      await saveEntry(e);
      showToast('Tag removed');
      render();
    };
  });
  const notesArea = root.querySelector('#user-notes');
  if (notesArea) {
    // #422: this entry's id and the box's starting HTML, captured once here
    // while this page's own entry is still the current one -- see why
    // below, same root cause as the #418 chapter-input fix.
    const notesEntryId = STATE.entryId;
    const notesStartingHtml = notesArea.innerHTML;
    // Plain Enter should insert a line break, not a new paragraph block —
    // this is what makes hitting Enter behave like a normal text box
    // instead of auto-bulleting (the old behavior). Only affects THIS
    // contenteditable's own editing session; doesn't touch the semi/uke
    // character-notes fields, which still auto-bullet as before.
    try { document.execCommand('defaultParagraphSeparator', false, 'br'); } catch (err) {}
    const updateToolbarState = () => {
      root.querySelectorAll('.notes-fmt-btn[data-notes-cmd]').forEach((btn) => {
        const cmd = btn.getAttribute('data-notes-cmd');
        try { btn.classList.toggle('active', document.queryCommandState(cmd)); } catch (err) {}
      });
    };
    notesArea.addEventListener('keyup', updateToolbarState);
    notesArea.addEventListener('mouseup', updateToolbarState);
    // #414: some browsers leave a brand-new/empty contenteditable in a
    // "bold" formatting state with no button ever pressed, so the very
    // first text she types comes out bold -- force that state off on
    // focus whenever the box is empty, so typed text starts out normal
    // weight (as the explicit font-weight:400 on .notes-editor also
    // reinforces) and only turns bold when she clicks the B button herself.
    notesArea.addEventListener('focus', () => {
      try {
        if (!notesArea.textContent.trim() && document.queryCommandState('bold')) {
          document.execCommand('bold', false, null);
        }
      } catch (err) {}
      updateToolbarState();
    });
    root.querySelectorAll('.notes-fmt-btn[data-notes-cmd]').forEach((btn) => {
      // mousedown (not click) so the notes editor's text selection isn't
      // lost to the button stealing focus before the command runs.
      btn.onmousedown = (ev) => {
        ev.preventDefault();
        notesArea.focus();
        document.execCommand(btn.getAttribute('data-notes-cmd'), false, null);
        updateToolbarState();
      };
    });
    // #422: this used to read STATE.entryId *and* save unconditionally,
    // every single time this box lost focus -- which includes a plain nav
    // tap (navigate() reassigns STATE.entryId to the NEXT screen before
    // render() ever fires this blur, same stale-id bug #418 fixed for the
    // chapter input) and a backgrounded tab/app (forceSaveActiveField()
    // blurs the active element on visibilitychange/pagehide). Two real
    // failures came out of that: (1) with no "did anything change" check,
    // just opening a read and clicking away re-saved it -- and saveEntry()
    // always stamps a fresh updatedAt, so a device with a merely-stale
    // local copy of an entry (hadn't pulled a newer edit from another
    // device yet) could re-push its OLD notes with a BRAND NEW timestamp,
    // which then wins Firestore's newest-wins sync and silently overwrites
    // a genuinely newer note everywhere else -- exactly how a read's real
    // notes can "disappear" without her ever touching that field. (2) on
    // the stale-STATE.entryId path, it could write this box's leftover
    // content onto a DIFFERENT entry entirely. Comparing against the id
    // and HTML captured above when this page first rendered fixes both: a
    // no-op blur (nothing typed) never touches storage at all, and a real
    // edit always saves to the entry it actually belongs to.
    notesArea.onblur = async () => {
      const newHtml = notesArea.innerHTML;
      if (newHtml === notesStartingHtml) return;
      const e = getEntry(notesEntryId);
      if (!e) return;
      e.notes = newHtml;
      await saveEntry(e);
    };
  }
  const screencapInput = root.querySelector('#screencap-input');
  if (screencapInput) screencapInput.onchange = () => applyScreencapFiles(screencapInput.files);
  const screencapDropzone = root.querySelector('#screencap-dropzone');
  if (screencapDropzone) wireImageDropZone(screencapDropzone, (file) => applyScreencapFiles([file]));
  root.querySelectorAll('[data-del-screencap]').forEach((el) => {
    el.onclick = async (ev) => {
      ev.stopPropagation();
      const idx = Number(el.getAttribute('data-del-screencap'));
      const e = getEntry(STATE.entryId);
      e.screencaps.splice(idx, 1);
      if (e.screencapDriveIds && e.screencapDriveIds[idx]) {
        deleteFromDrive(e.screencapDriveIds[idx]);
        e.screencapDriveIds.splice(idx, 1);
      }
      await saveEntry(e); render();
    };
  });
  const reactionPickerBtn = root.querySelector('[data-open-reaction-picker]');
  if (reactionPickerBtn) reactionPickerBtn.onclick = () => openReactionPickerModal(STATE.entryId);
  const reactionUploadInput = root.querySelector('#reaction-upload-input');
  if (reactionUploadInput) reactionUploadInput.onchange = async () => {
    if (!reactionUploadInput.files.length) return;
    await addReactionFiles(reactionUploadInput.files);
    render();
  };
  // (the old per-item [data-del-reaction] corner button in the Reactions
  // duplicates view is gone — deleting there now happens via the
  // [data-open-meme] click handler in attachMemeGridHandlers, which
  // branches on MEME_SHOWING_DUPLICATES)
  root.querySelectorAll('[data-images-item]').forEach((el) => {
    el.onclick = async () => {
      const url = el.getAttribute('data-images-item');
      const rid = el.getAttribute('data-images-rid') || null;
      if (IMAGE_SELECT_MODE) {
        if (IMAGE_SELECTED.has(url)) {
          // Deselecting is always just that one image -- never triggers
          // range logic, and drops it as the anchor so the next tap on a
          // fresh image starts a new range from scratch.
          IMAGE_SELECTED.delete(url);
          if (IMAGE_SELECT_RANGE_ANCHOR === url) IMAGE_SELECT_RANGE_ANCHOR = null;
        } else {
          // Tapping a second, not-yet-selected image selects the whole
          // range between the last tapped image (the anchor) and this one
          // -- see IMAGE_SELECT_RANGE_ANCHOR's declaration for why. Only
          // kicks in when both ends are actually in the list currently on
          // screen (IMAGES_NAV_LIST), so it can't reach across tabs/filters.
          const anchorIdx = IMAGE_SELECT_RANGE_ANCHOR ? IMAGES_NAV_LIST.indexOf(IMAGE_SELECT_RANGE_ANCHOR) : -1;
          const targetIdx = IMAGES_NAV_LIST.indexOf(url);
          if (anchorIdx !== -1 && targetIdx !== -1) {
            const [lo, hi] = anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
            for (let i = lo; i <= hi; i++) IMAGE_SELECTED.add(IMAGES_NAV_LIST[i]);
          } else {
            IMAGE_SELECTED.add(url);
          }
          IMAGE_SELECT_RANGE_ANCHOR = url;
        }
        render();
      } else if (IMAGES_TAB === 'duplicates') {
        // Possible Duplicates is a fast triage screen — tapping a copy
        // deletes it outright (still behind a confirm as the safety net)
        // instead of opening the full edit modal.
        // Bug fix: this used to always pass reactionId: null, so a
        // standalone Images-tab upload (which is actually backed by an
        // ALL_REACTIONS record, source: 'images') never got deleted at
        // all — deleteImageFromGalleryEverywhere only knows how to strip a
        // dataUrl off an entry's semi/uke/screencaps, so with no matching
        // entry it silently did nothing. Rescanning then found the same
        // "deleted" image again since it was never actually gone. Look up
        // the real record so reaction-backed images route through
        // deleteReaction like they're supposed to.
        const match = allAppImages().find((i) => i.dataUrl === url && (i.reactionId || null) === rid) || allAppImages().find((i) => i.dataUrl === url);
        // Before it's gone for good, hand off anything this copy had —
        // mood/group tags, Reactions/NSFW membership — to whichever other
        // copy(ies) remain in this same comparison, so tapping the "wrong"
        // one to delete never costs already-done sorting work.
        const dupGroup = (IMAGE_DUP_GROUPS || []).find((g) => g.some((img) => img.dataUrl === url));
        if (dupGroup) {
          const survivorImageUrls = dupGroup.filter((img) => !(img.dataUrl === url && (img.reactionId || null) === (match ? (match.reactionId || null) : null))).map((img) => img.dataUrl);
          await transferDuplicateTagsOnDelete(url, survivorImageUrls, match ? match.reactionId : null);
          // Do this BEFORE the actual delete below — once the entry's photo
          // reference has already been swapped to the survivor, deleteImage-
          // FromGalleryEverywhere's own entry scan (which matches by this
          // exact dataUrl) simply won't find anything left to strip there.
          await transferEntryAttachmentOnDuplicateDelete(url, survivorImageUrls);
        }
        await deleteImageFromGalleryEverywhere({ dataUrl: url, reactionId: match ? match.reactionId : null });
        if (IMAGE_DUP_GROUPS) {
          IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS
            .map((g) => g.filter((x) => !(x.dataUrl === url && (x.reactionId || null) === (match ? (match.reactionId || null) : null))))
            .filter((g) => g.length > 1);
        }
        showToast('Deleted');
        render();
      } else {
        openImageAttachmentsModal(url, rid);
      }
    };
  });
  root.querySelectorAll('[data-images-pending-entry]').forEach((el) => {
    el.onclick = () => navigate('detail', el.getAttribute('data-images-pending-entry'));
  });
  const toggleSelectBtn = root.querySelector('[data-images-toggle-select]');
  if (toggleSelectBtn) toggleSelectBtn.onclick = () => {
    IMAGE_SELECT_MODE = !IMAGE_SELECT_MODE;
    IMAGE_SELECTED = new Set();
    IMAGE_SELECT_RANGE_ANCHOR = null;
    render();
  };
  // Same in-place DOM toggle the homepage's Hide/Show Filters button uses —
  // no full render() needed, just flip the class and button label.
  const imagesFiltersToggleBtn = root.querySelector('[data-images-toggle-filters]');
  const imagesFiltersToggleRow = imagesFiltersToggleBtn ? imagesFiltersToggleBtn.closest('.panel-title-row') : null;
  if (imagesFiltersToggleRow) {
    imagesFiltersToggleRow.style.cursor = 'pointer';
    imagesFiltersToggleRow.onclick = () => {
    IMAGES_FILTERS_COLLAPSED = !IMAGES_FILTERS_COLLAPSED;
    const el = document.getElementById('images-filters-collapsible');
    // #311: cancel any transition left stuck mid-flight by a scroll-driven
    // header resize (see setHeaderScrollCollapsed) before applying the new
    // class, so the box always starts its own transition from a clean state.
    if (el) {
      el.getAnimations().forEach((a) => a.cancel());
      el.classList.toggle('collapsed', IMAGES_FILTERS_COLLAPSED);
      // #311: on this box specifically (nested inside the sticky .app-header)
      // a freshly-started CSS transition can also come out of the gate stuck
      // -- the transition object exists (playState "running") but its
      // timeline never ticks past localTime 0, so it never visually reaches
      // its target size. If it's still sitting at progress 0 well past when
      // a normal .25s transition would be done, force-cancel so it snaps to
      // the correct resting value instead of staying stuck open forever.
      setTimeout(() => {
        const stuck = el.getAnimations().some((a) => a.effect && a.effect.getComputedTiming().progress === 0);
        if (stuck) el.getAnimations().forEach((a) => a.cancel());
      }, 300);
    }
    };
  }
  // Selects/deselects everything in the CURRENT tab's filtered list
  // (IMAGES_NAV_LIST already reflects whatever mood/kind/untagged-only
  // filters are active) so she can e.g. flip on Untagged-only, hit Select
  // all, then bulk-tag the whole batch in one "Add to mood" instead of
  // tapping each thumbnail by hand.
  const selectAllBtn = root.querySelector('[data-images-select-all]');
  if (selectAllBtn) selectAllBtn.onclick = () => {
    IMAGE_SELECTED = IMAGE_SELECTED.size >= IMAGES_NAV_LIST.length ? new Set() : new Set(IMAGES_NAV_LIST);
    IMAGE_SELECT_RANGE_ANCHOR = IMAGES_NAV_LIST.length ? IMAGES_NAV_LIST[IMAGES_NAV_LIST.length - 1] : null;
    render();
  };
  const attachSelectedBtn = root.querySelector('[data-images-attach-selected]');
  if (attachSelectedBtn) attachSelectedBtn.onclick = () => {
    if (IMAGE_SELECTED.size) openAttachImagesToEntryModal(Array.from(IMAGE_SELECTED));
  };
  const tagSelectedBtn = root.querySelector('[data-images-tag-selected]');
  if (tagSelectedBtn) tagSelectedBtn.onclick = () => {
    if (IMAGE_SELECTED.size) openTagSelectedImagesModal(Array.from(IMAGE_SELECTED));
  };
  const addSelectedReactionsBtn = root.querySelector('[data-images-add-selected-reactions]');
  if (addSelectedReactionsBtn) addSelectedReactionsBtn.onclick = async () => {
    const urls = Array.from(IMAGE_SELECTED);
    let added = 0;
    for (const url of urls) {
      const r = await addImageAsReaction(url);
      if (r) added++;
    }
    IMAGE_SELECT_MODE = false;
    IMAGE_SELECTED = new Set();
    IMAGE_SELECT_RANGE_ANCHOR = null;
    showToast(`Added ${added} of ${urls.length} to Reactions${added < urls.length ? ' (rest were already in there)' : ''}`);
    render();
  };
  const pullSelectedIntoHBtn = root.querySelector('[data-images-pull-selected-into-h]');
  if (pullSelectedIntoHBtn) pullSelectedIntoHBtn.onclick = () => {
    const urls = Array.from(IMAGE_SELECTED);
    urls.forEach((url) => pullImageIntoH(url));
    IMAGE_SELECT_MODE = false;
    IMAGE_SELECTED = new Set();
    IMAGE_SELECT_RANGE_ANCHOR = null;
    showToast(`Pulled ${urls.length} image${urls.length === 1 ? '' : 's'} into H`);
    render();
  };
  // Mainly here for the Possible Duplicates tab — select mode already worked
  // there (the shared masonry item honors IMAGE_SELECT_MODE regardless of
  // tab), it just had no bulk delete option, only one-at-a-time via each
  // item's own "✕". This lets her clear out a whole group of dupes at once.
  const deleteSelectedImagesBtn = root.querySelector('[data-images-delete-selected]');
  if (deleteSelectedImagesBtn) deleteSelectedImagesBtn.onclick = async () => {
    const urls = Array.from(IMAGE_SELECTED);
    if (!urls.length) return;
    if (!await confirmModal(`Delete ${urls.length} image${urls.length === 1 ? '' : 's'}? They'll be removed from any read they're attached to. This can't be undone.`)) return;
    // Same reactionId lookup fix as the single-tap duplicates delete above.
    const allImgs = allAppImages();
    for (const url of urls) {
      const match = allImgs.find((i) => i.dataUrl === url);
      await deleteImageFromGalleryEverywhere({ dataUrl: url, reactionId: match ? match.reactionId : null });
    }
    if (IMAGE_DUP_GROUPS) {
      IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS
        .map((g) => g.filter((x) => !urls.includes(x.dataUrl)))
        .filter((g) => g.length > 1);
    }
    IMAGE_SELECT_MODE = false;
    IMAGE_SELECTED = new Set();
    IMAGE_SELECT_RANGE_ANCHOR = null;
    showToast('Deleted');
    render();
  };
  root.querySelectorAll('[data-images-tab]').forEach((el) => {
    el.onclick = () => { IMAGES_TAB = el.getAttribute('data-images-tab'); IMAGES_RENDER_LIMIT = IMAGES_PAGE_SIZE; render(); };
  });
  root.querySelectorAll('[data-images-kind-filter]').forEach((el) => {
    el.onclick = () => {
      const kind = el.getAttribute('data-images-kind-filter');
      IMAGE_KIND_FILTER = IMAGE_KIND_FILTER === kind ? null : kind;
      IMAGES_RENDER_LIMIT = IMAGES_PAGE_SIZE;
      render();
    };
  });
  root.querySelectorAll('[data-images-group-filter]').forEach((el) => {
    el.onclick = () => {
      const g = el.getAttribute('data-images-group-filter');
      IMAGE_GROUP_FILTER = IMAGE_GROUP_FILTER === g ? null : g;
      IMAGES_RENDER_LIMIT = IMAGES_PAGE_SIZE;
      render();
    };
  });
  const imagesLoadMoreBtn = root.querySelector('[data-images-load-more]');
  if (imagesLoadMoreBtn) imagesLoadMoreBtn.onclick = () => { IMAGES_RENDER_LIMIT += IMAGES_PAGE_SIZE; render(); };
  const addImageGroupBtn = root.querySelector('[data-images-add-group]');
  if (addImageGroupBtn) addImageGroupBtn.onclick = () => {
    const key = addImageGroup(prompt('Name this new image group (e.g. "favorites", "wallpaper-worthy"):'));
    if (key) { IMAGE_GROUP_FILTER = key; render(); }
  };
  const manageImageGroupsBtn = root.querySelector('[data-images-manage-groups]');
  if (manageImageGroupsBtn) manageImageGroupsBtn.onclick = openManageImageGroupsModal;
  const scanDupBtn = root.querySelector('[data-scan-duplicates]');
  if (scanDupBtn) scanDupBtn.onclick = () => scanForImageDuplicates();
  const resetDismissedImageDupsBtn = root.querySelector('[data-reset-dismissed-image-dups]');
  if (resetDismissedImageDupsBtn) resetDismissedImageDupsBtn.onclick = () => resetDismissedImageDupGroups();
  root.querySelectorAll('[data-dismiss-image-dup-group]').forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); dismissImageDupGroup(Number(el.getAttribute('data-dismiss-image-dup-group'))); };
  });
  // (the old per-item [data-del-dup-image] corner button is gone — deleting
  // from Possible Duplicates now happens via the [data-images-item] click
  // handler above, which branches on IMAGES_TAB itself)

  // Meme/reaction library
  attachMemeGridHandlers();
  const memeUploadInput = root.querySelector('#meme-upload-input');
  if (memeUploadInput) memeUploadInput.onchange = async () => {
    if (!memeUploadInput.files.length) return;
    await addReactionFiles(memeUploadInput.files, 'reactions');
    render();
  };

  // H library
  attachHGridHandlers();
  root.querySelectorAll('[data-meme-mood-filter]').forEach((el) => {
    el.onclick = () => {
      const mood = el.getAttribute('data-meme-mood-filter');
      MEME_STATE.moodFilter = MEME_STATE.moodFilter === mood ? null : mood;
      render();
    };
  });
  const addMoodBtn = root.querySelector('[data-meme-add-mood]');
  if (addMoodBtn) addMoodBtn.onclick = () => {
    const key = addCustomMood(prompt('Name this new mood group (e.g. "creepy", "cute"):'));
    if (key) { MEME_STATE.moodFilter = key; render(); }
  };
  root.querySelectorAll('[data-view-screencap]').forEach((imgEl) => {
    imgEl.onclick = () => {
      openModal(`
        <div class="lightbox-wrap">
          <img src="${imgEl.getAttribute('src')}" class="lightbox-img" alt="Screencap, tap and hold to save">
          <button class="lightbox-close" data-close-modal="1">✕ Close</button>
        </div>`);
    };
  });
  const crossRefBtn = root.querySelector('[data-open-crossref]');
  if (crossRefBtn) crossRefBtn.onclick = () => openCrossRefModal(STATE.entryId);
  const generateMatchBtn = root.querySelector('[data-generate-match]');
  if (generateMatchBtn) generateMatchBtn.onclick = () => generateSuggestedMatch(STATE.entryId);
  const useSuggestedBtn = root.querySelector('[data-use-suggested]');
  if (useSuggestedBtn) useSuggestedBtn.onclick = async () => {
    const applied = await applySuggestedMatch(STATE.entryId);
    if (!applied) return;
    showToast('Applied!');
    render();
  };
  const dismissSuggestedBtn = root.querySelector('[data-dismiss-suggested]');
  if (dismissSuggestedBtn) dismissSuggestedBtn.onclick = async () => {
    await dismissSuggestedMatch(STATE.entryId);
    showToast('Dismissed');
    render();
  };
  const refreshRefBtn = root.querySelector('[data-refresh-ref]');
  if (refreshRefBtn) refreshRefBtn.onclick = async () => {
    const e = getEntry(STATE.entryId);
    openCrossRefModal(STATE.entryId);
    document.getElementById('crossref-url').value = e.referenceUrl;
  };

  // Tag management view (also covers the Awards/Playlists manager, which
  // reuses the same #tagmgr-search box and .tagmgr-row rows).
  // Names for whichever content type (tags, awards, or playlists) the
  // manager is currently showing, split by active/hidden -- used below to
  // decide whether a no-match search should hop to the other tab.
  function currentMgrNames(tab) {
    if (TAG_MGR_KIND === 'tags') {
      const allNames = Object.keys(allTagCounts());
      return tab === 'hidden'
        ? allNames.filter((t) => USER_HIDDEN_TAG_KEYS.has(normalizeTagKey(t)) || DELETED_TAG_KEYS.has(normalizeTagKey(t)))
        : allNames.filter((t) => !isHiddenTag(t));
    }
    const list = tab === 'hidden' ? hiddenCollectionsOfKind(TAG_MGR_KIND) : activeCollectionsOfKind(TAG_MGR_KIND);
    return list.map((c) => c.name);
  }
  const tagmgrSearch = root.querySelector('#tagmgr-search');
  const tagmgrSort = root.querySelector('#tagmgr-sort');
  if (tagmgrSort) tagmgrSort.onchange = () => {
    TAG_MGR_SORT = tagmgrSort.value;
    if (tagmgrSearch && tagmgrSearch.value) TAG_MGR_SEARCH_PENDING = tagmgrSearch.value;
    render();
  };
  // Every action below that mutates something and re-renders the tag/
  // award/playlist manager (hide, merge, rename, delete, restore, reorder,
  // suggestion accept/dismiss) used to just call render() straight away --
  // only the Active/Hidden/Manage tab clicks and the Tags/Awards/Playlists
  // switch captured the typed search text first. So hiding (or merging,
  // deleting, etc.) a tag while "protagonist" was typed in the box wiped it
  // on the next render, same root cause as the tab-click bug fixed earlier
  // (see the long comment below data-tagmgr-tab). Call this immediately
  // before every such render() so the box's current text survives any
  // action, not just a tab switch.
  const keepTagSearch = () => { if (tagmgrSearch && tagmgrSearch.value) TAG_MGR_SEARCH_PENDING = tagmgrSearch.value; };
  if (tagmgrSearch) tagmgrSearch.oninput = () => {
    const q = tagmgrSearch.value.toLowerCase();
    let anyMatchCurrent = false;
    root.querySelectorAll('.tagmgr-row').forEach((row) => {
      // "Permanently deleted" rows (Hidden tab) are plain .tagmgr-row divs
      // with no data-tag-name -- treat as never-matching rather than
      // crashing on .toLowerCase() of null.
      const rawName = row.getAttribute('data-tag-name');
      const match = !!rawName && rawName.toLowerCase().includes(q);
      row.style.display = match ? '' : 'none';
      if (match) anyMatchCurrent = true;
    });
    if (q && !anyMatchCurrent && TAG_MGR_TAB !== 'manage') {
      const otherTab = TAG_MGR_TAB === 'hidden' ? 'active' : 'hidden';
      const hasMatchInOther = currentMgrNames(otherTab).some((t) => t.toLowerCase().includes(q));
      if (hasMatchInOther) {
        TAG_MGR_TAB = otherTab;
        TAG_MGR_SEARCH_PENDING = tagmgrSearch.value;
        render();
      }
    }
  };
  if (tagmgrSearch && TAG_MGR_SEARCH_PENDING) {
    tagmgrSearch.value = TAG_MGR_SEARCH_PENDING;
    TAG_MGR_SEARCH_PENDING = '';
    const q = tagmgrSearch.value.toLowerCase();
    root.querySelectorAll('.tagmgr-row').forEach((row) => {
      const rawName = row.getAttribute('data-tag-name');
      row.style.display = (!!rawName && rawName.toLowerCase().includes(q)) ? '' : 'none';
    });
    tagmgrSearch.focus();
    const vlen = tagmgrSearch.value.length;
    tagmgrSearch.setSelectionRange(vlen, vlen);
  } else if (tagmgrSearch && TAG_MGR_AUTOFOCUS) {
    // #472: fresh arrival on the Tags page (no pending search text to
    // restore) -- still drop her straight into typing.
    tagmgrSearch.focus();
  }
  if (tagmgrSearch) TAG_MGR_AUTOFOCUS = false;
  root.querySelectorAll('[data-tagmgr-view]').forEach((el) => {
    el.onclick = () => {
      TAG_ENTRIES_FILTER = el.getAttribute('data-tagmgr-view');
      navigate('tagEntries');
    };
  });
  root.querySelectorAll('[data-tagmgr-rename]').forEach((el) => {
    el.onclick = async () => {
      if (await tagRenameFlow(el.getAttribute('data-tagmgr-rename'))) { keepTagSearch(); render(); }
    };
  });
  const toggleSuggBtn = root.querySelector('[data-toggle-suggestions]');
  if (toggleSuggBtn) toggleSuggBtn.onclick = async () => {
    await setSuggestionsCollapsed(!TAG_SUGGESTIONS_COLLAPSED);
    keepTagSearch();
    render();
  };
  root.querySelectorAll('[data-tagmgr-merge]').forEach((el) => {
    el.onclick = async () => {
      if (await tagMergeFlow(el.getAttribute('data-tagmgr-merge'))) { keepTagSearch(); render(); }
    };
  });
  root.querySelectorAll('[data-tagmgr-delete]').forEach((el) => {
    el.onclick = async () => {
      if (await tagDeleteFlow(el.getAttribute('data-tagmgr-delete'))) { keepTagSearch(); render(); }
    };
  });
  root.querySelectorAll('[data-restore-tag]').forEach((el) => {
    el.onclick = async () => {
      await restoreDeletedTag(el.getAttribute('data-restore-tag'));
      showToast('Restored — this tag can be used again');
      keepTagSearch();
      render();
    };
  });
  // Bug fix: this used to just flip TAG_MGR_TAB and re-render, full stop --
  // it never looked at the search box at all. Since render() rebuilds the
  // whole page, the fresh search input's *value* came from
  // TAG_MGR_SEARCH_PENDING (always empty on a plain tab click) while this
  // app's rendering happens to keep reusing the actual input DOM node
  // across re-renders, so the OLD typed text visually stayed sitting in the
  // box -- but the newly-rendered rows were never re-filtered against it,
  // since that only ever happens on an 'input' event. The box looked like
  // it still had her search in it while the list underneath quietly showed
  // everything, unfiltered, which read as "the tab didn't switch" -- hence
  // needing to click off and back on to shake it loose. Capturing the
  // current box text into TAG_MGR_SEARCH_PENDING here routes it through the
  // exact same restore-and-refilter path the search box's own auto-switch
  // already uses, so a manual tab click now keeps (and correctly
  // re-applies) whatever's typed, no matter which pink button is clicked.
  root.querySelectorAll('[data-tagmgr-tab]').forEach((el) => {
    el.onclick = () => {
      TAG_MGR_TAB = el.getAttribute('data-tagmgr-tab');
      if (tagmgrSearch && tagmgrSearch.value) TAG_MGR_SEARCH_PENDING = tagmgrSearch.value;
      render();
    };
  });
  // Tags / Awards / Playlists content-type switch -- same search-preserving
  // treatment as the Active/Hidden/Manage tabs above, and resets to Active
  // on switch so she isn't dropped onto, say, Playlists' Manage tab just
  // because that's where Tags happened to be left.
  root.querySelectorAll('[data-tagmgr-kind]').forEach((el) => {
    el.onclick = () => {
      const kind = el.getAttribute('data-tagmgr-kind');
      if (kind === TAG_MGR_KIND) return;
      TAG_MGR_KIND = kind;
      TAG_MGR_TAB = 'active';
      if (tagmgrSearch && tagmgrSearch.value) TAG_MGR_SEARCH_PENDING = tagmgrSearch.value;
      render();
    };
  });
  root.querySelectorAll('[data-tagmgr-hide]').forEach((el) => {
    el.onclick = async () => {
      if (await tagHideToggleFlow(el.getAttribute('data-tagmgr-hide'))) { keepTagSearch(); render(); }
    };
  });
  // Awards/Playlists manager (renderCollectionManager) -- same list/manage
  // idea as tags above, just operating on COLLECTIONS instead.
  root.querySelectorAll('[data-collmgr-view]').forEach((el) => {
    el.onclick = () => navigate('collection', el.getAttribute('data-collmgr-view'));
  });
  root.querySelectorAll('[data-collmgr-hide]').forEach((el) => {
    el.onclick = async () => {
      const c = COLLECTIONS[el.getAttribute('data-collmgr-hide')];
      if (!c) return;
      await setCollectionHidden(c, !c.hidden);
      showToast(c.hidden ? 'Hidden from filters' : 'Shown in filters again');
      keepTagSearch();
      render();
    };
  });
  root.querySelectorAll('[data-collmgr-merge]').forEach((el) => {
    el.onclick = async () => {
      const c = COLLECTIONS[el.getAttribute('data-collmgr-merge')];
      if (!c) return;
      const target = await pickCollectionMergeTarget(c);
      if (!target || target.id === c.id) return;
      await mergeCollections(c, target);
      showToast(`Merged "${c.name}" into "${target.name}"`);
      keepTagSearch();
      render();
    };
  });
  root.querySelectorAll('[data-collmgr-rename]').forEach((el) => {
    el.onclick = () => {
      const c = COLLECTIONS[el.getAttribute('data-collmgr-rename')];
      if (c) openRenameCollectionModal(c, keepTagSearch);
    };
  });
  root.querySelectorAll('[data-collmgr-delete]').forEach((el) => {
    el.onclick = async () => {
      const c = COLLECTIONS[el.getAttribute('data-collmgr-delete')];
      if (!c) return;
      if (await deleteCollectionFlow(c)) { keepTagSearch(); render(); }
    };
  });
  root.querySelectorAll('[data-collmgr-move]').forEach((el) => {
    el.onclick = async () => {
      const [id, dir] = el.getAttribute('data-collmgr-move').split(':');
      const c = COLLECTIONS[id];
      if (!c) return;
      await moveCollection(c, Number(dir));
      keepTagSearch();
      render();
    };
  });
  const collmgrCreateBtn = root.querySelector('[data-collmgr-create]');
  if (collmgrCreateBtn) collmgrCreateBtn.onclick = () => {
    const kind = collmgrCreateBtn.getAttribute('data-collmgr-create');
    const label = kind === 'award' ? 'award' : 'playlist';
    openModal(`
      <h3>New ${label}</h3>
      <div class="field-row"><input type="text" id="new-collmgr-input" autocomplete="off"></div>
      <div class="modal-actions"><button class="btn-ghost" data-close-modal="1">Cancel</button><button class="btn-primary" id="new-collmgr-create">Create</button></div>`, { centered: true });
    const inp = document.getElementById('new-collmgr-input');
    const go = async () => {
      const name = inp.value.trim();
      if (!name) { showToast('Give it a name'); return; }
      await createCollection(kind, name);
      closeModal();
      showToast('Created');
      keepTagSearch();
      render();
    };
    document.getElementById('new-collmgr-create').onclick = go;
    inp.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } };
    // #443: same fix as the other playlist/award modals above.
    inp.focus();
  };
  // #367: Manage Sections tab drag-and-drop wiring, plus a plain click (as
  // opposed to a drag) on the same chip opening the quick-actions popup --
  // native drag-and-drop only kicks in once the pointer actually moves past
  // a threshold, so a tap/click still fires normally alongside it.
  root.querySelectorAll('[data-manage-tag]').forEach((el) => {
    el.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData('text/plain', el.getAttribute('data-manage-tag'));
      ev.dataTransfer.effectAllowed = 'move';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => { el.classList.remove('dragging'); });
    el.onclick = () => openTagQuickActions(el.getAttribute('data-manage-tag'));
  });
  root.querySelectorAll('[data-manage-dropzone]').forEach((zone) => {
    zone.addEventListener('dragover', (ev) => { ev.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => { zone.classList.remove('drag-over'); });
    zone.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      zone.classList.remove('drag-over');
      const tagName = ev.dataTransfer.getData('text/plain');
      const dropzone = zone.getAttribute('data-manage-dropzone');
      if (!tagName || !dropzone) return;
      // #456: a compound "personality::<inner section>" dropzone moves the
      // tag into Personality (if it isn't already there) AND files it under
      // that inner section; the plain "Personality" dropzone (its own
      // Unassigned-within-Personality pile) clears any inner-section tag.
      // Any other top-level dropzone clears a stale inner-section tag too,
      // so a tag dragged out of Personality doesn't silently keep one.
      if (dropzone.startsWith('personality::')) {
        const inner = dropzone.slice('personality::'.length);
        await setTagSectionOverride(tagName, 'Personality');
        await setPersonalityTagSubsection(tagName, inner);
        showToast(`Moved "${capTag(tagName)}" to Personality → ${inner}`);
      } else {
        if (sectionForTag(tagName) === dropzone && !isUnassignedTag(tagName) && !PERSONALITY_TAG_SUBSECTION[normalizeTagKey(tagName)]) return;
        await setTagSectionOverride(tagName, dropzone);
        await setPersonalityTagSubsection(tagName, null);
        showToast(`Moved "${capTag(tagName)}" to ${dropzone}`);
      }
      keepTagSearch();
      render();
    });
  });
  root.querySelectorAll('[data-move-section]').forEach((btn) => {
    btn.onclick = async () => {
      await moveTagSection(btn.getAttribute('data-move-section'), parseInt(btn.getAttribute('data-move-dir'), 10));
      keepTagSearch();
      render();
    };
  });
  root.querySelectorAll('[data-move-personality-subsection]').forEach((btn) => {
    btn.onclick = async () => {
      await movePersonalitySubsection(btn.getAttribute('data-move-personality-subsection'), parseInt(btn.getAttribute('data-move-dir'), 10));
      keepTagSearch();
      render();
    };
  });
  // #462: her request -- let her delete a custom top-level section or a
  // Personality inner section straight from the Manage Tags page. Tags filed
  // into it aren't deleted, just dropped back to Unassigned (deleteTagSection/
  // deletePersonalitySubsection handle that), same safety net as every other
  // destructive action here.
  root.querySelectorAll('[data-delete-section]').forEach((btn) => {
    btn.onclick = async () => {
      const name = btn.getAttribute('data-delete-section');
      if (!await confirmModal(`Delete the "${name}" section? Its tags will move back to Unassigned, not be deleted.`)) return;
      await deleteTagSection(name);
      keepTagSearch();
      render();
    };
  });
  root.querySelectorAll('[data-delete-personality-subsection]').forEach((btn) => {
    btn.onclick = async () => {
      const name = btn.getAttribute('data-delete-personality-subsection');
      if (!await confirmModal(`Delete the "${name}" inner section? Its tags will move back to Unassigned, not be deleted.`)) return;
      await deletePersonalitySubsection(name);
      keepTagSearch();
      render();
    };
  });
  const createSectionBtn = root.querySelector('[data-create-section]');
  if (createSectionBtn) createSectionBtn.onclick = async () => {
    const name = prompt('Name the new section:');
    if (!name || !name.trim()) return;
    const ok = await createTagSection(name);
    if (!ok) { showToast(`"${name.trim()}" already exists`); return; }
    showToast(`Created section "${name.trim()}"`);
    keepTagSearch();
    render();
  };
  const createInnerSectionBtn = root.querySelector('[data-create-inner-section]');
  if (createInnerSectionBtn) createInnerSectionBtn.onclick = async () => {
    const name = prompt('Name the new inner section (within Personality):');
    if (!name || !name.trim()) return;
    const ok = await createPersonalitySubsection(name);
    if (!ok) { showToast(`"${name.trim()}" already exists`); return; }
    showToast(`Created inner section "${name.trim()}"`);
    keepTagSearch();
    render();
  };
    root.querySelectorAll('[data-suggest-hide]').forEach((el) => {
    el.onclick = async () => {
      await setTagSoftHidden(el.getAttribute('data-suggest-hide'), true);
      showToast('Hidden');
      keepTagSearch();
      render();
    };
  });
  root.querySelectorAll('[data-suggest-dismiss]').forEach((el) => {
    el.onclick = async () => {
      await dismissTagSuggestion(el.getAttribute('data-suggest-dismiss'));
      keepTagSearch();
      render();
    };
  });
  root.querySelectorAll('[data-suggest-merge-a]').forEach((el) => {
    el.onclick = async () => {
      const keepName = el.getAttribute('data-suggest-merge-a');
      const dropName = el.getAttribute('data-suggest-merge-b');
      await mergeTagDirect(dropName, keepName);
      await dismissTagSuggestion(el.getAttribute('data-suggest-sig'));
      showToast(`Merged "${dropName}" into "${keepName}"`);
      keepTagSearch();
      render();
    };
  });
  // #475: "Show all" / "Show fewer" toggle for the Suggestions panel, now
  // that it isn't hard-capped at 6 anymore.
  const suggestToggleExpand = root.querySelector('[data-suggest-toggle-expand]');
  if (suggestToggleExpand) suggestToggleExpand.onclick = () => {
    TAG_MGR_SUGGESTIONS_EXPANDED = !TAG_MGR_SUGGESTIONS_EXPANDED;
    keepTagSearch();
    render();
  };
  // #477: "🔎 Check for Duplicate Tags" -- a full active-tag-list scan on
  // demand, replacing the original #475 typed single-tag lookup per her
  // explicit request.
  const dupscanRunBtn = root.querySelector('[data-dupscan-run]');
  if (dupscanRunBtn) dupscanRunBtn.onclick = () => {
    const counts = allTagCounts();
    const activeNames = Object.keys(counts).filter((t) => !isHiddenTag(t));
    TAG_MGR_DUPSCAN_RESULTS = tagMergeSuggestions(activeNames, counts, { ignoreDismissed: true });
    keepTagSearch();
    render();
  };
  root.querySelectorAll('[data-dupscan-merge-a]').forEach((el) => {
    el.onclick = async () => {
      const keepName = el.getAttribute('data-dupscan-merge-a');
      const dropName = el.getAttribute('data-dupscan-merge-b');
      await mergeTagDirect(dropName, keepName);
      showToast(`Merged "${dropName}" into "${keepName}"`);
      // Re-scan so the list reflects reality (merged pair gone, counts
      // updated) rather than just stripping the one row and going stale.
      const counts = allTagCounts();
      const activeNames = Object.keys(counts).filter((t) => !isHiddenTag(t));
      TAG_MGR_DUPSCAN_RESULTS = tagMergeSuggestions(activeNames, counts, { ignoreDismissed: true });
      keepTagSearch();
      render();
    };
  });

  // Database view
  // #481: History panel's date-range pickers -- native <input type="date">
  // already blurs itself once a date's picked, so no focus/typing-field
  // protection is needed here the way text inputs elsewhere need it; just
  // re-render with the new range every time either end changes.
  const historyFromInput = root.querySelector('#history-from-input');
  if (historyFromInput) historyFromInput.onchange = () => { HISTORY_FROM = historyFromInput.value; render(); };
  const historyToInput = root.querySelector('#history-to-input');
  if (historyToInput) historyToInput.onchange = () => { HISTORY_TO = historyToInput.value; render(); };
  // #483: History's own independent filter row -- same click-handler shapes
  // as the homepage's data-home-*-pick ones above (data-shelf-pick etc.),
  // just reading/writing HISTORY_FILTERS instead of STATE.
  root.querySelectorAll('[data-hist-shelf-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-hist-shelf-pick');
      HISTORY_FILTERS.shelf = HISTORY_FILTERS.shelf === val ? 'ALL' : val;
      render();
    };
  });
  root.querySelectorAll('[data-hist-status-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-hist-status-pick');
      HISTORY_FILTERS.storyStatus = HISTORY_FILTERS.storyStatus === val ? null : val;
      render();
    };
  });
  root.querySelectorAll('[data-hist-format-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-hist-format-pick');
      HISTORY_FILTERS.mediaFormat = HISTORY_FILTERS.mediaFormat === val ? null : val;
      render();
    };
  });
  root.querySelectorAll('[data-hist-playlist-pick]').forEach((el) => {
    el.onclick = () => {
      const val = el.getAttribute('data-hist-playlist-pick');
      HISTORY_FILTERS.playlistFilter = HISTORY_FILTERS.playlistFilter === val ? null : val;
      render();
    };
  });
  root.querySelectorAll('[data-toggle-hist-tag]').forEach((el) => {
    el.onclick = () => {
      const t = el.getAttribute('data-toggle-hist-tag');
      if (HISTORY_FILTERS.tagFilters.includes(t)) HISTORY_FILTERS.tagFilters = HISTORY_FILTERS.tagFilters.filter((x) => x !== t);
      else HISTORY_FILTERS.tagFilters.push(t);
      render();
    };
  });
  const histTagFilterSearch = root.querySelector('#hist-tag-filter-search');
  if (histTagFilterSearch) {
    histTagFilterSearch.oninput = () => {
      const q = histTagFilterSearch.value.toLowerCase();
      root.querySelectorAll('#hist-tag-pool .tag-pool-chip').forEach((chip) => {
        chip.style.display = chip.getAttribute('data-toggle-hist-tag').toLowerCase().includes(q) ? '' : 'none';
      });
    };
  }
  const histTagMsClear = root.querySelector('[data-hist-tag-ms-clear]');
  if (histTagMsClear) histTagMsClear.onclick = () => { HISTORY_FILTERS.tagFilters = []; render(); };
  wireSearchablePickPanel(root, 'hist-playlist-search', 'hist-playlist-pool');
  root.querySelectorAll('[data-hist-linkstatus-pick]').forEach((el) => {
    el.onclick = () => {
      const v = el.getAttribute('data-hist-linkstatus-pick');
      if (v === 'linked') { HISTORY_FILTERS.linkFilter = !HISTORY_FILTERS.linkFilter; HISTORY_FILTERS.noLinkFilter = false; }
      else { HISTORY_FILTERS.noLinkFilter = !HISTORY_FILTERS.noLinkFilter; HISTORY_FILTERS.linkFilter = false; }
      render();
    };
  });
  root.querySelectorAll('[data-hist-rating-pick]').forEach((el) => {
    el.onclick = () => {
      const val = Number(el.getAttribute('data-hist-rating-pick'));
      HISTORY_FILTERS.rating = HISTORY_FILTERS.rating === val ? null : val;
      render();
    };
  });
  const historyFiltersToggleBtn = root.querySelector('[data-toggle-history-filters]');
  if (historyFiltersToggleBtn) historyFiltersToggleBtn.onclick = () => {
    HISTORY_FILTERS_COLLAPSED = !HISTORY_FILTERS_COLLAPSED;
    const el = document.getElementById('history-filters-collapsible');
    if (el) el.classList.toggle('collapsed', HISTORY_FILTERS_COLLAPSED);
    historyFiltersToggleBtn.textContent = HISTORY_FILTERS_COLLAPSED ? '▸ Show Filters' : '▴ Hide Filters';
  };
  // #485: "View all results" -- takes her to History's own full page
  // (renderHistoryFullPage) instead of expanding in place (#483's in-place
  // expansion still got clipped by .home-section-body's fixed height).
  const historyViewAllBtn = root.querySelector('[data-history-view-all]');
  if (historyViewAllBtn) historyViewAllBtn.onclick = () => navigate('history');
  const exportBtn = root.querySelector('[data-export-csv]');
  if (exportBtn) exportBtn.onclick = exportCsv;
  const importBtn = root.querySelector('[data-import-csv]');
  const importFileInput = root.querySelector('#import-csv-file');
  if (importBtn && importFileInput) {
    importBtn.onclick = () => importFileInput.click();
    importFileInput.onchange = async () => {
      const file = importFileInput.files[0];
      if (!file) return;
      const text = await file.text();
      const result = await importEntriesFromCsv(text);
      importFileInput.value = '';
      showToast(`Imported ${result.added} new entr${result.added === 1 ? 'y' : 'ies'}${result.skipped ? `, skipped ${result.skipped}` : ''}`);
      render();
    };
  }
  const bulkSweepBtn = root.querySelector('[data-run-bulk-sweep]');
  if (bulkSweepBtn) bulkSweepBtn.onclick = runBulkMatchSweep;
  const stopSweepBtn = root.querySelector('[data-stop-bulk-sweep]');
  if (stopSweepBtn) stopSweepBtn.onclick = cancelBulkMatchSweep;
  const imageBackfillBtn = root.querySelector('[data-run-image-backfill]');
  if (imageBackfillBtn) imageBackfillBtn.onclick = runImageBackfill;
  const stopImageBackfillBtn = root.querySelector('[data-stop-image-backfill]');
  if (stopImageBackfillBtn) stopImageBackfillBtn.onclick = cancelImageBackfill;
  const consolidateDriveBtn = root.querySelector('[data-consolidate-drive-folders]');
  if (consolidateDriveBtn) consolidateDriveBtn.onclick = consolidateDriveFolders;
  const openThemeBtn = root.querySelector('[data-open-theme-picker]');
  if (openThemeBtn) openThemeBtn.onclick = () => openThemePickerModal({ autoForced: false });
  const previewThemeBtn = root.querySelector('[data-preview-theme-picker]');
  if (previewThemeBtn) previewThemeBtn.onclick = () => openThemePickerModal({ preview: true });
  const previewCrossRefBtn = root.querySelector('[data-preview-crossref-modal]');
  if (previewCrossRefBtn) previewCrossRefBtn.onclick = () => previewCrossRefModalStyle();
  root.querySelectorAll('[data-retry-failed-upload]').forEach((el) => {
    el.onclick = async () => {
      el.disabled = true;
      el.textContent = '⏳ Retrying…';
      await retryFailedUpload(el.getAttribute('data-retry-failed-upload'));
    };
  });
  const dbSearch = root.querySelector('#db-search');
  if (dbSearch) dbSearch.oninput = () => {
    const q = dbSearch.value.toLowerCase();
    root.querySelectorAll('#db-table tbody tr').forEach((tr) => {
      tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
    });
  };

  // Bulk suggested-match review queue
  root.querySelectorAll('[data-review-use]').forEach((el) => {
    el.onclick = async () => {
      const id = el.getAttribute('data-review-use');
      const e = getEntry(id);
      const sm = e && e.suggestedMatch;
      if (!sm) return;
      await applyReferenceCover(e, sm.coverUrl); // #471: same proxy-backed embed as applySuggestedMatch/confirmReference
      if (sm.url) { e.referenceUrl = sm.url; e.referenceSite = sm.site || 'Anime-Planet'; e.referenceStatus = 'confirmed'; }
      if (sm.summary) e.summaryCache = sm.summary;
      if (sm.tags && sm.tags.length) {
        const merged = new Set([...(e.tags || []), ...sanitizeIncomingTags(sm.tags)]);
        e.tags = Array.from(merged);
      }
      if (!e.author && sm.author) e.author = sm.author;
      if (!e.artist && sm.artist) e.artist = sm.artist;
      applyTitleSwap(e, sm);
      e.suggestedMatch = null;
      e.suggestedMatchDismissed = false;
      await saveEntry(e);
      showToast('Applied!');
      render();
    };
  });
  root.querySelectorAll('[data-review-dismiss]').forEach((el) => {
    el.onclick = async () => {
      const id = el.getAttribute('data-review-dismiss');
      const e = getEntry(id);
      if (!e) return;
      e.suggestedMatch = null;
      e.suggestedMatchDismissed = true;
      await saveEntry(e);
      showToast('Dismissed');
      render();
    };
  });
  root.querySelectorAll('[data-review-crossref]').forEach((el) => {
    el.onclick = () => openCrossRefReviewCarousel(el.getAttribute('data-review-crossref'));
  });

  // Duplicate review
  root.querySelectorAll('[data-dup-delete]').forEach((el) => {
    el.onclick = async () => {
      const id = el.getAttribute('data-dup-delete');
      const e = getEntry(id);
      if (!e) return;
      if (!await confirmModal(`Delete "${e.title}"? Its data will be merged into the other duplicate(s) first, then this one is removed for good.`)) return;
      // Find any other entries in this duplicate group and fold this
      // entry's data into them before it's gone.
      const group = findDuplicateGroups().find((g) => g.some((ge) => ge.id === id));
      const survivors = (group || []).filter((ge) => ge.id !== id);
      for (const survivor of survivors) {
        mergeEntryData(survivor, e);
        await saveEntry(survivor);
      }
      await deleteEntry(id);
      showToast(survivors.length ? 'Merged and deleted' : 'Deleted');
      render();
    };
  });
  root.querySelectorAll('[data-dup-not-duplicate]').forEach((el) => {
    el.onclick = async () => {
      const sig = el.getAttribute('data-dup-not-duplicate');
      IGNORED_DUP_GROUPS.add(sig);
      const arr = Array.from(IGNORED_DUP_GROUPS);
      await idbPut(STORE_META, { key: 'ignoredDupGroups', value: arr });
      pushMetaField('ignoredDupGroups', arr);
      showToast('Got it — won\'t flag these as duplicates again');
      render();
    };
  });
}

// Re-render just the home list portion when typing in search (keeps focus in input)
function renderHomeInPlace() {
  const root = document.getElementById('view-root');
  const main = root.querySelector('main');
  const entries = filteredEntries();
  let body = '';
  if (STATE.shelf === 'ALL' && !STATE.tagFilters.length && !STATE.search && !STATE.smutFilter && !STATE.qualityFilter && !STATE.lolFilter && !STATE.cryFilter && !STATE.flagFilter && !STATE.linkFilter && !STATE.noLinkFilter && !STATE.storyStatusFilter && !STATE.playlistFilter && !STATE.mcFlagFilter && !STATE.mcPositionFilter && !STATE.mcDynamicFilter && !STATE.mcBodyTypeFilter && !STATE.mlFlagFilter && !STATE.mlPositionFilter && !STATE.mlDynamicFilter && !STATE.mlBodyTypeFilter) {
    const suggestedGroup = entries.filter((e) => e.suggestedMatch);
    if (suggestedGroup.length > 0) {
      body += homeSectionHtml('row-suggested', '🔎 Suggested Matches', suggestedGroup.length, suggestedGroup.map((e) => renderCoverCard(e, true)));
    }
    body += recentsSectionHtml(entries);
    const shelvesToShow = SHELVES_READING;
    shelvesToShow.forEach((shelf) => {
      const group = entries.filter((e) => e.shelf === shelf);
      if (group.length === 0) return;
      // Completed shelf: most recently marked complete first.
      if (shelf === 'Completed') group.sort((a, b) => new Date(b.completedAt || b.updatedAt || 0) - new Date(a.completedAt || a.updatedAt || 0));
      // #417: Currently Reading shelf only -- see the matching comment in
      // renderHome() above (same sort, kept identical so in-place re-renders
      // while typing in search don't show a different order).
      if (shelf === 'Currently Reading') group.sort((a, b) => (b.chapterUpdatedAt || 0) - (a.chapterUpdatedAt || 0));
      const rowId = 'row-' + shelf.replace(/[^a-z0-9]+/gi, '-');
      body += homeSectionHtml(rowId, shelfLabel(shelf), group.length, group.map((e) => renderCoverCard(e)));
    });
    // User-made playlists/awards (blue rows) sit below the pink shelf rows.
    body += collectionsHomeHtml();
    if (!body) body = `<div class="empty-state">Nothing here yet.</div>`;
  } else {
    body = entries.length
      ? `<div class="cover-grid">${entries.map((e) => renderCoverCard(e)).join('')}</div>`
      : `<div class="empty-state">No matches. Try clearing filters.</div>`;
  }
  if (main) {
    main.innerHTML = body;
    attachCollectionHandlers(main);
    main.querySelectorAll('[data-open-entry]').forEach((el) => {
      el.onclick = () => navigate('detail', el.getAttribute('data-open-entry'));
    });
    main.querySelectorAll('[data-review-match]').forEach((el) => {
      el.onclick = () => openMatchReviewCarousel(el.getAttribute('data-review-match'));
    });
    main.querySelectorAll('[data-toggle-home-section]').forEach((el) => {
      el.onclick = async () => {
        const rowId = el.getAttribute('data-toggle-home-section');
        await toggleHomeSectionCollapsed(rowId);
        const collapsed = HOME_COLLAPSED_SECTIONS.has(rowId);
        const bodyEl = document.getElementById(rowId);
        if (bodyEl) bodyEl.classList.toggle('collapsed', collapsed);
        const chevron = el.querySelector('.home-section-chevron');
        if (chevron) chevron.textContent = collapsed ? '▸' : '▾';
      };
    });
  }
}

/* ---------------------------------------------------------------------- */
/* Global modal button delegation (settings/add/crossref use event         */
/* delegation on the overlay itself since they're re-rendered often)       */
/* ---------------------------------------------------------------------- */

document.addEventListener('click', async (ev) => {
  const t = ev.target;
  // #410: one shared open/close toggle for every dropdown in the app --
  // opening any one of them always sets this same OPEN_DROPDOWN_ID flag,
  // so opening a new dropdown automatically closes whatever else was
  // open, anywhere, satisfying her "only one dropdown open at a time"
  // rule without any section needing to know about any other section.
  const ddToggle = t.closest('[data-dd-toggle]');
  if (ddToggle) {
    const key = ddToggle.getAttribute('data-dd-toggle');
    const wasOpening = OPEN_DROPDOWN_ID !== key;
    OPEN_DROPDOWN_ID = wasOpening ? key : null;
    // #451: the Tags container's search-bar-styled toggle should drop her
    // straight into typing the instant she clicks it -- same autofocus
    // mechanism the "Tag added" chain-add flow already uses, just fired on
    // open instead of after a save.
    if (wasOpening && key === TAG_ADD_ALL_KEY) TAG_ADD_AUTOFOCUS = true;
    // #472: same treatment for the homepage Tags filter dropdown's search box.
    if (wasOpening && key === 'home-tags') HOME_TAG_FILTER_AUTOFOCUS = true;
    // #478: a background render deferred while this (or some other)
    // dropdown was open is moot now that one is about to render anyway --
    // clear the flag so a later unrelated text-field blur doesn't fire a
    // redundant extra render for a change this one already picked up.
    RENDER_DEFERRED = false;
    render();
    return;
  }
  // Picking an option whose dropdown is marked close-on-pick (the strictly
  // single-select ones -- Shelf/Story Status/Format/Style/Flag -- behave
  // like a native <select> and dismiss themselves the instant something's
  // chosen); every multi-select dropdown's pool stays open so she can keep
  // picking before closing it herself. The item's own click handler (wired
  // separately, by data attribute) runs first and mutates the entry
  // synchronously before this fires, so closing here doesn't race it.
  const poolChip = t.closest('.dd-panel .tag-pool-chip');
  if (poolChip && OPEN_DROPDOWN_ID) {
    const wrap = poolChip.closest('.dd-wrap');
    const ownToggle = wrap && wrap.querySelector('[data-dd-toggle]');
    if (ownToggle && ownToggle.getAttribute('data-dd-close-on-pick') === '1') {
      OPEN_DROPDOWN_ID = null;
      RENDER_DEFERRED = false; // #478: see note above
      render();
      return;
    }
  }
  // Click anywhere outside the open dropdown's own box closes it.
  if (OPEN_DROPDOWN_ID && !t.closest('.dd-wrap')) {
    OPEN_DROPDOWN_ID = null;
    RENDER_DEFERRED = false; // #478: see note above
    TAG_ADD_QUERY = ''; // #480: start fresh/empty next time it's opened
    render();
    return;
  }
  if (t.matches('[data-close-modal]')) { CROSSREF_REVIEW_ACTIVE = false; closeModal(); }
  if (t.matches('[data-crossref-review-skip]')) advanceCrossRefReview();
  if (t.matches('[data-crossref-review-prev]')) {
    CROSSREF_REVIEW_INDEX = Math.max(0, CROSSREF_REVIEW_INDEX - 1);
    openCrossRefModal(CROSSREF_REVIEW_QUEUE[CROSSREF_REVIEW_INDEX], { index: CROSSREF_REVIEW_INDEX, total: CROSSREF_REVIEW_QUEUE.length });
  }
  // Prev/next chevrons in the individual Images/Reactions/H item modals —
  // see mediaModalNavArrowsHtml/mediaModalNavNeighbors near openModal().
  if (t.matches('[data-images-nav-prev]')) openImageAttachmentsModal(t.getAttribute('data-images-nav-prev'));
  if (t.matches('[data-images-nav-next]')) openImageAttachmentsModal(t.getAttribute('data-images-nav-next'));
  if (t.matches('[data-meme-nav-prev]')) openMemeEditModal(t.getAttribute('data-meme-nav-prev'));
  if (t.matches('[data-meme-nav-next]')) openMemeEditModal(t.getAttribute('data-meme-nav-next'));
  if (t.matches('[data-h-nav-prev]')) openHImageModal(t.getAttribute('data-h-nav-prev'));
  if (t.matches('[data-h-nav-next]')) openHImageModal(t.getAttribute('data-h-nav-next'));
  if (t.matches('[data-goto-entry-from-modal]')) {
    closeModal();
    navigate('detail', t.getAttribute('data-goto-entry-from-modal'));
  }
  if (t.matches('[data-attach-this-image]')) {
    // Reuses the same "Attach to a read..." picker the multi-select bulk
    // action already uses, just with a single-item array — before this, the
    // Images gallery's individual item view could only show which reads an
    // image was ALREADY attached to, with no way to attach it to one from
    // here (only possible one at a time from inside that entry's own page,
    // or via multi-select back on the gallery grid).
    openAttachImagesToEntryModal([t.getAttribute('data-attach-this-image')]);
  }
  if (t.matches('[data-merge-pick-target]')) {
    const targetId = t.getAttribute('data-merge-pick-target');
    const source = getEntry(MERGE_SOURCE_ID);
    const target = getEntry(targetId);
    if (source && target && await confirmModal(`Merge "${source.title}" into "${target.title}"? "${source.title}" will be deleted after its data is copied over.`)) {
      mergeIntoTarget(MERGE_SOURCE_ID, targetId);
    }
  }
  if (t.matches('[data-meme-toggle-mood]')) {
    const id = t.getAttribute('data-meme-id');
    const mood = t.getAttribute('data-meme-toggle-mood');
    const r = ALL_REACTIONS.find((x) => x.id === id);
    if (r) {
      r.moodTags = r.moodTags || [];
      if (r.moodTags.includes(mood)) r.moodTags = r.moodTags.filter((m) => m !== mood);
      else r.moodTags.push(mood);
      saveReaction(r);
      // Re-render the grid behind the modal too, not just the modal itself —
      // otherwise an item that just got tagged (or un-tagged) stays parked
      // in its old untagged-first/tagged position until something else
      // happens to trigger a full re-render.
      render();
      openMemeEditModal(id);
    }
  }
  if (t.matches('[data-meme-add-mood-for]')) {
    const id = t.getAttribute('data-meme-add-mood-for');
    const key = addCustomMood(prompt('Name this new mood group (e.g. "creepy", "cute"):'));
    const r = ALL_REACTIONS.find((x) => x.id === id);
    if (key && r) {
      r.moodTags = r.moodTags || [];
      if (!r.moodTags.includes(key)) r.moodTags.push(key);
      saveReaction(r);
      render();
      openMemeEditModal(id);
    }
  }
  if (t.matches('[data-meme-manage-moods]')) openManageMoodsModal();
  // Shared group-manager modal actions (Images "Manage" + Reactions
  // "Manage" both open the same modal now — see renderSharedGroupManagerModal).
  if (t.matches('[data-groupmgr-tab]')) {
    GROUP_MGR_TAB = t.getAttribute('data-groupmgr-tab');
    renderSharedGroupManagerModal(GROUP_MGR_MODAL_TITLE);
  }
  if (t.matches('[data-groupmgr-hide]')) {
    const name = t.getAttribute('data-groupmgr-hide');
    const nowHidden = !HIDDEN_GROUP_KEYS.has(name);
    setGroupSoftHidden(name, nowHidden).then(() => {
      showToast(nowHidden ? 'Hidden from filters' : 'Shown in filters again');
      renderSharedGroupManagerModal(GROUP_MGR_MODAL_TITLE);
      render();
    });
  }
  if (t.matches('[data-groupmgr-merge]')) {
    const name = t.getAttribute('data-groupmgr-merge');
    const targetRaw = prompt(`Merge "${name}" into which existing group? (its images/reactions will get that group instead, and "${name}" will disappear)`);
    if (targetRaw && targetRaw.trim() && targetRaw.trim().toLowerCase() !== name.toLowerCase()) {
      renameImageGroup(name, targetRaw.trim());
      showToast(`Merged "${name}" into "${targetRaw.trim()}"`);
      render();
      renderSharedGroupManagerModal(GROUP_MGR_MODAL_TITLE);
    }
  }
  if (t.matches('[data-groupmgr-rename]')) {
    const oldKey = t.getAttribute('data-groupmgr-rename');
    const newName = prompt(`Rename "${oldKey}" to:`, oldKey);
    if (newName && newName.trim() && newName.trim() !== oldKey) {
      renameImageGroup(oldKey, newName);
      render();
      renderSharedGroupManagerModal(GROUP_MGR_MODAL_TITLE);
    }
  }
  if (t.matches('[data-groupmgr-delete]')) {
    const key = t.getAttribute('data-groupmgr-delete');
    if (await confirmModal(`Delete the "${key}" group? This removes it from every image/reaction — the items themselves are kept. It won't reappear (by hand or future import) until restored from the Hidden tab.`)) {
      deleteImageGroup(key);
      render();
      renderSharedGroupManagerModal(GROUP_MGR_MODAL_TITLE);
    }
  }
  if (t.matches('[data-restore-group]')) {
    const key = t.getAttribute('data-restore-group');
    restoreDeletedGroup(key).then(() => {
      showToast('Restored — this group can be used again');
      renderSharedGroupManagerModal(GROUP_MGR_MODAL_TITLE);
    });
  }
  if (t.matches('[data-new-image-group]')) {
    const url = t.getAttribute('data-new-image-group');
    const key = addCustomMood(prompt('Name this new mood group (e.g. "creepy", "cute"):'));
    if (key) {
      if (!getImageTags(url).includes(key)) toggleImageTag(url, key);
      window.__imgGalleryDirty = true;
      openImageAttachmentsModal(url);
    }
  }
  if (t.matches('[data-toggle-image-tag]')) {
    const tag = t.getAttribute('data-toggle-image-tag');
    const url = t.getAttribute('data-image-url');
    toggleImageTag(url, tag);
    // Full gallery re-render takes seconds; defer it until the modal closes.
    window.__imgGalleryDirty = true;
    openImageAttachmentsModal(url);
  }
  if (t.matches('[data-hgroupmgr-tab]')) {
    H_GROUP_MGR_TAB = t.getAttribute('data-hgroupmgr-tab');
    renderHGroupManagerModal();
  }
  if (t.matches('[data-hgroupmgr-hide]')) {
    const name = t.getAttribute('data-hgroupmgr-hide');
    const nowHidden = !H_HIDDEN_GROUP_KEYS.has(name);
    setHGroupSoftHidden(name, nowHidden).then(() => {
      showToast(nowHidden ? 'Hidden from filters' : 'Shown in filters again');
      renderHGroupManagerModal();
      render();
    });
  }
  if (t.matches('[data-hgroupmgr-merge]')) {
    const name = t.getAttribute('data-hgroupmgr-merge');
    const targetRaw = prompt(`Merge "${name}" into which existing group? (its images will get that group instead, and "${name}" will disappear)`);
    if (targetRaw && targetRaw.trim() && targetRaw.trim().toLowerCase() !== name.toLowerCase()) {
      renameHGroup(name, targetRaw.trim());
      showToast(`Merged "${name}" into "${targetRaw.trim()}"`);
      render();
      renderHGroupManagerModal();
    }
  }
  if (t.matches('[data-hgroupmgr-rename]')) {
    const oldKey = t.getAttribute('data-hgroupmgr-rename');
    const newName = prompt(`Rename "${oldKey}" to:`, oldKey);
    if (newName && newName.trim() && newName.trim() !== oldKey) {
      renameHGroup(oldKey, newName);
      render();
      renderHGroupManagerModal();
    }
  }
  if (t.matches('[data-hgroupmgr-delete]')) {
    const key = t.getAttribute('data-hgroupmgr-delete');
    if (await confirmModal(`Delete the "${key}" group? This removes it from every image — the images themselves are kept. It won't reappear until restored from the Hidden tab.`)) {
      deleteHGroup(key);
      render();
      renderHGroupManagerModal();
    }
  }
  if (t.matches('[data-restore-h-group]')) {
    const key = t.getAttribute('data-restore-h-group');
    restoreDeletedHGroup(key).then(() => {
      showToast('Restored — this group can be used again');
      renderHGroupManagerModal();
    });
  }
  if (t.matches('[data-toggle-h-tag]')) {
    const tag = t.getAttribute('data-toggle-h-tag');
    const url = t.getAttribute('data-h-url');
    toggleHTag(url, tag);
    render();
    openHImageModal(url);
  }
  if (t.matches('[data-h-add-group-for]')) {
    const url = t.getAttribute('data-h-add-group-for');
    const key = addHGroup(prompt('Name this new H group:'));
    if (key) { toggleHTag(url, key); render(); openHImageModal(url); }
  }
  if (t.matches('[data-toggle-reaction-membership]')) {
    // Only ever rendered from the Images modal (see mediaToggleButtonsHtml's
    // showReactionsToggle comment) — reopening that same modal in place
    // instead of closing it means she can immediately tag a mood on it from
    // the Reactions tab without having to re-find and reopen the item.
    const url = t.getAttribute('data-toggle-reaction-membership');
    toggleReactionMembership(url).then((nowIn) => {
      showToast(nowIn ? 'Added to Reactions — tag it with a mood from the Reactions tab' : 'Removed from Reactions');
      render();
      openImageAttachmentsModal(url);
    });
  }
  if (t.matches('[data-toggle-h-membership]')) {
    // Reopen whichever modal this button was actually rendered from (see
    // the `reopen` param on mediaToggleButtonsHtml) instead of closing —
    // same reasoning as the Reactions toggle above.
    const url = t.getAttribute('data-toggle-h-membership');
    const modalType = t.getAttribute('data-h-toggle-modal-type') || 'images';
    const modalId = t.getAttribute('data-h-toggle-modal-id') || url;
    const nowIn = toggleHMembership(url);
    showToast(nowIn ? 'Pulled into H — hidden elsewhere in the app from now on.' : 'Removed from H');
    render();
    if (modalType === 'meme') openMemeEditModal(modalId);
    else if (modalType === 'h') openHImageModal(modalId);
    else openImageAttachmentsModal(modalId);
  }
  if (t.matches('[data-crop-meme]')) openCropReactionModal(t.getAttribute('data-crop-meme'));
  if (t.matches('[data-crop-image]')) openCropImageModal(t.getAttribute('data-crop-image'));
  if (t.matches('[data-crop-h]')) openCropHModal(t.getAttribute('data-crop-h'));
  if (t.matches('[data-save-image]')) {
    const url = t.getAttribute('data-save-image');
    downloadDataUrl(url, `yaoi-journal-${Date.now()}.${dataUrlExt(url)}`);
    showToast('Saved to your device');
  }
  if (t.matches('[data-delete-h-image]')) {
    const url = t.getAttribute('data-delete-h-image');
    if (await confirmModal('Delete this H image?')) {
      // Awaited — removeFromH's upload branch is itself async (awaits an
      // IndexedDB delete before mutating ALL_H_IMAGES), so firing render()
      // without waiting on it used to re-render against the still-stale
      // array, leaving the deleted item visible until some unrelated later
      // render happened to run.
      await removeFromH(url);
      closeModal();
      showToast('Deleted');
      render();
    }
  }
  if (t.matches('[data-carousel-use]')) {
    const entryId = MATCH_REVIEW_QUEUE[MATCH_REVIEW_INDEX];
    applySuggestedMatch(entryId).then(() => {
      showToast('Applied!');
      MATCH_REVIEW_QUEUE.splice(MATCH_REVIEW_INDEX, 1);
      renderMatchReviewModal();
    });
  }
  if (t.matches('[data-carousel-dismiss]')) {
    const entryId = MATCH_REVIEW_QUEUE[MATCH_REVIEW_INDEX];
    dismissSuggestedMatch(entryId).then(() => {
      showToast('Dismissed');
      MATCH_REVIEW_QUEUE.splice(MATCH_REVIEW_INDEX, 1);
      renderMatchReviewModal();
    });
  }
  if (t.matches('[data-carousel-prev]')) {
    MATCH_REVIEW_INDEX = Math.max(0, MATCH_REVIEW_INDEX - 1);
    renderMatchReviewModal();
  }
  if (t.matches('[data-carousel-next]')) {
    MATCH_REVIEW_INDEX = Math.min(MATCH_REVIEW_QUEUE.length - 1, MATCH_REVIEW_INDEX + 1);
    renderMatchReviewModal();
  }
  if (t.matches('[data-carousel-open-full]')) {
    closeModal();
    navigate('detail', t.getAttribute('data-carousel-open-full'));
  }
  if (t.matches('[data-delete-meme]')) {
    const id = t.getAttribute('data-delete-meme');
    if (await confirmModal('Delete this reaction from your library for good?')) {
      // Awaited for the same reason as data-delete-h-image above — deleteReaction
      // awaits an IndexedDB delete before splicing ALL_REACTIONS, so the
      // immediately-following render() used to run against the pre-delete array.
      await deleteReaction(id);
      closeModal();
      showToast('Deleted');
      render();
    }
  }
  if (t.matches('[data-delete-image-attachment]')) {
    const dataUrl = t.getAttribute('data-delete-image-attachment');
    const reactionId = t.getAttribute('data-delete-image-reaction-id') || null;
    if (await confirmModal('Delete this image? Any reads it\'s attached to lose their copy.')) {
      await deleteImageFromGalleryEverywhere({ dataUrl, reactionId });
      if (IMAGE_DUP_GROUPS) IMAGE_DUP_GROUPS = IMAGE_DUP_GROUPS.map((g) => g.filter((img) => !(img.dataUrl === dataUrl && (img.reactionId || null) === reactionId))).filter((g) => g.length > 1);
      closeModal();
      showToast('Deleted');
      render();
    }
  }
  if (t.matches('[data-add-format-pick]')) {
    ADD_FORMAT_PICK = t.getAttribute('data-add-format-pick');
    // Direct DOM toggle instead of a full modal re-render, so anything
    // already typed into Title/Author isn't wiped out by the click.
    document.querySelectorAll('[data-add-format-pick]').forEach((el) => {
      el.classList.toggle('glow', el.getAttribute('data-add-format-pick') === ADD_FORMAT_PICK);
    });
  }
  if (t.matches('[data-submit-add]')) submitAdd();
  if (t.matches('[data-fetch-ref]')) fetchReferencePreview(t.getAttribute('data-fetch-ref'));
  if (t.matches('[data-confirm-ref]')) confirmReference(t.getAttribute('data-confirm-ref'));
  if (t.matches('[data-paste-ref]')) pasteReferenceFromClipboard(t.getAttribute('data-paste-ref'));
});
document.getElementById('overlay').addEventListener('click', (ev) => {
  if (ev.target.id === 'overlay' && !THEME_PICKER_BLOCKING) closeModal();
});
document.getElementById('toast-ok').addEventListener('click', hideToast);

/* ---------------------------------------------------------------------- */
/* Filter section collapse (home view) — manual arrow toggle only, no     */
/* longer tied to scroll direction. See attachRootHandlers for the click  */
/* handler on [data-toggle-filters].                                     */
/* ---------------------------------------------------------------------- */

/* ---------------------------------------------------------------------- */
/* Boot                                                                    */
/* ---------------------------------------------------------------------- */

// Once a day (per device), quietly try to find suggested matches for a
// small batch of entries that don't have one yet — so the Suggested
// Matches row on the homepage keeps filling in on its own over time,
// without the user having to open every single entry and tap the button.
// Capped and paced with a short delay between requests so this doesn't
// hammer Anime-Planet/MangaGo or blow through Apps Script's quota.
const AUTO_MATCH_BATCH_SIZE = 20;
const AUTO_MATCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function autoMatchSweepIfDue() {
  try {
    // Anime entries are matched via MyAnimeList directly (no proxy needed);
    // manga/manhwa entries need the proxy for MangaDex. So this still runs
    // with no proxy configured — manga candidates will just come back
    // unmatched via findSuggestedMatchData() until one is set.
    const proxy = getProxyUrl();

    const meta = await idbGet(STORE_META, 'lastAutoMatchRun');
    const lastRun = meta && meta.value ? new Date(meta.value).getTime() : 0;
    if (Date.now() - lastRun < AUTO_MATCH_INTERVAL_MS) return;

    // Record the attempt now, so a reload mid-sweep (or a very large
    // backlog that takes several days of batches to clear) doesn't
    // re-trigger another sweep later today.
    await idbPut(STORE_META, { key: 'lastAutoMatchRun', value: new Date().toISOString() });

    const candidates = ALL_ENTRIES
      .filter((e) => !e.suggestedMatch && !e.suggestedMatchDismissed && e.referenceStatus !== 'confirmed')
      .slice(0, AUTO_MATCH_BATCH_SIZE);
    if (!candidates.length) return;

    let foundCount = 0;
    for (const e of candidates) {
      const data = await findSuggestedMatchData(proxy, e);
      if (data) {
        e.suggestedMatch = dataToSuggestedMatch(data);
        await saveEntry(e, { silent: true });
        foundCount++;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    if (foundCount > 0) {
      showToast(`Found ${foundCount} new suggested match${foundCount === 1 ? '' : 'es'}`);
      if (STATE.view === 'home') render();
    }
  } catch (err) {
    // Best-effort background task — a failure here shouldn't disrupt the user.
    console.error('Auto-match sweep failed:', err);
  }
}

// Manual, on-demand version of the sweep above — for pushing through a big
// backlog (500+ unmatched entries) in one sitting instead of waiting for the
// once-a-day/20-at-a-time automatic version. Runs every remaining candidate,
// paced the same 1.2s apart so it doesn't hammer the proxy, and can be
// stopped mid-run since a full pass can take several minutes.
const BULK_SWEEP = { running: false, checked: 0, total: 0, found: 0, cancel: false };
function bulkSweepCandidates() {
  return ALL_ENTRIES.filter((e) => !e.suggestedMatch && !e.suggestedMatchDismissed && e.referenceStatus !== 'confirmed');
}
async function runBulkMatchSweep() {
  if (BULK_SWEEP.running) return;
  // Anime entries match via MyAnimeList directly and don't need a proxy;
  // manga/manhwa entries do (MangaDex is proxied). Only block the whole
  // sweep if there isn't even anything anime to fall back on.
  const proxy = getProxyUrl();
  const candidates = bulkSweepCandidates();
  if (!proxy && !candidates.some((e) => e.format === 'watching')) {
    showToast('Set a proxy URL in Settings first');
    return;
  }
  if (!candidates.length) { showToast('Nothing left to check — everything unmatched has already been searched.'); return; }
  BULK_SWEEP.running = true;
  BULK_SWEEP.checked = 0;
  BULK_SWEEP.total = candidates.length;
  BULK_SWEEP.found = 0;
  BULK_SWEEP.cancel = false;
  if (STATE.view === 'database') render();
  for (const e of candidates) {
    if (BULK_SWEEP.cancel) break;
    try {
      const data = await findSuggestedMatchData(proxy, e);
      if (data) {
        e.suggestedMatch = dataToSuggestedMatch(data);
        e.suggestedMatchDismissed = false;
        await saveEntry(e, { silent: true });
        BULK_SWEEP.found++;
      }
    } catch (err) {
      console.error('Bulk match sweep item failed:', err);
    }
    BULK_SWEEP.checked++;
    if (STATE.view === 'database' && BULK_SWEEP.checked % 3 === 0) render();
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  const wasCancelled = BULK_SWEEP.cancel;
  BULK_SWEEP.running = false;
  if (STATE.view === 'database') render();
  showToast(wasCancelled
    ? `Stopped — found ${BULK_SWEEP.found} of ${BULK_SWEEP.checked} checked`
    : `Done — found ${BULK_SWEEP.found} new suggested match${BULK_SWEEP.found === 1 ? '' : 'es'} out of ${BULK_SWEEP.checked} checked`);
}
function cancelBulkMatchSweep() {
  BULK_SWEEP.cancel = true;
}

// One-time (or run-whenever-needed) backfill: images added BEFORE Drive
// storage existed — or added while Drive was disconnected — only ever got
// saved locally (IndexedDB) on the device that uploaded them, with no
// *DriveId set. That's exactly why a device with a fresh sign-in (like a
// laptop) never receives them: hydrateDriveImages() only pulls a copy down
// when the Firestore doc HAS a Drive id to fetch, and this device never
// pushed one up. This walks every entry/reaction, uploads anything still
// local-only, and saves the resulting id so it finally syncs.
const IMAGE_BACKFILL = { running: false, checked: 0, total: 0, uploaded: 0, cancel: false };
// #481: the Database > History panel's own date-range picker state -- just
// kept in memory for the session (not persisted anywhere), same as any
// other transient UI-only filter in the app. 'YYYY-MM-DD' strings matching
// what <input type="date"> reads/writes, or '' when unset.
let HISTORY_FROM = '';
let HISTORY_TO = '';
// #483: her follow-up -- filter History's results the same way the Journal
// homepage filters its shelves (Shelf/Story Status/Format/Tags/Link Status/
// Playlist), but kept as its own independent set of picks (her explicit
// choice) rather than sharing STATE's homepage filters -- so narrowing
// History to, say, Manhwa doesn't also silently change what the homepage
// shows afterward, and vice versa. Same shape as the relevant STATE fields,
// just under its own name.
const HISTORY_FILTERS = { shelf: 'ALL', storyStatus: null, mediaFormat: null, tagFilters: [], linkFilter: false, noLinkFilter: false, playlistFilter: null, rating: null };
let HISTORY_FILTERS_COLLAPSED = false;
// #483/#485: "sometimes the results are not fully displayed" -- a long date
// range can return enough entries that the whole panel's height blows past
// .home-section-body's max-height/overflow:hidden clipping. #483 tried an
// in-place "Show all" expansion first, but that still lived inside the same
// clipped container. #485: her follow-up -- a capped preview plus a
// "View all results" link to History's own dedicated page
// (renderHistoryFullPage, reached via navigate('history')) instead, same
// pattern as Playlists' own page (renderCollectionPage).
// Only actual base64 data: URLs can be uploaded to Drive (dataUrlToBlob()
// needs real base64 payload to decode) — a coverUrl copied straight from a
// confirmed cross-reference match is a plain https:// link to someone
// else's CDN, not a locally-stored image, and doesn't need (or support)
// backing up to Drive at all. Counting those as "pending" made this button
// permanently stuck reporting leftover items that could never actually
// succeed — every attempt failed with "atob: not correctly encoded" and the
// count never moved. Filtering to data: URLs only is the actual fix.
function isLocalDataUrl(v) {
  return typeof v === 'string' && v.startsWith('data:');
}
function imageBackfillCandidates() {
  const tasks = [];
  ALL_ENTRIES.forEach((e) => {
    if (isLocalDataUrl(e.coverUrl) && !e.coverDriveId) tasks.push({ kind: 'cover', entry: e });
    if (e.semi && isLocalDataUrl(e.semi.photo) && !e.semi.photoDriveId) tasks.push({ kind: 'semi', entry: e });
    if (e.uke && isLocalDataUrl(e.uke.photo) && !e.uke.photoDriveId) tasks.push({ kind: 'uke', entry: e });
    if (e.screencaps && e.screencaps.filter(isLocalDataUrl).length > (e.screencapDriveIds || []).length) tasks.push({ kind: 'screencaps', entry: e });
  });
  ALL_REACTIONS.forEach((r) => {
    if (isLocalDataUrl(r.dataUrl) && !r.driveId) tasks.push({ kind: 'reaction', reaction: r });
  });
  // H images were missing from this list entirely until now — they have the
  // exact same local-only-until-uploaded shape (dataUrl + driveId) as
  // reactions, they just live in a separate array/store. Without this, a
  // stuck H upload would never show up in the pending count or get picked up
  // by either the bulk sweep below or the Failed Uploads panel.
  ALL_H_IMAGES.forEach((h) => {
    if (isLocalDataUrl(h.dataUrl) && !h.driveId) tasks.push({ kind: 'himage', hImage: h });
  });
  return tasks;
}
async function runImageBackfill() {
  if (IMAGE_BACKFILL.running) return;
  if (!driveTokenValid()) { showToast('Reconnect Google Drive first, then try this again.'); return; }
  const candidates = imageBackfillCandidates();
  if (!candidates.length) { showToast('Nothing to upload — every image already has a Drive copy.'); return; }
  IMAGE_BACKFILL.running = true;
  IMAGE_BACKFILL.checked = 0;
  IMAGE_BACKFILL.total = candidates.length;
  IMAGE_BACKFILL.uploaded = 0;
  IMAGE_BACKFILL.cancel = false;
  if (STATE.view === 'database') render();
  for (const t of candidates) {
    if (IMAGE_BACKFILL.cancel) break;
    if (!driveTokenValid()) {
      // Token lapsed mid-run (redirect/reconnect isn't available from
      // inside this loop) — stop cleanly instead of burning through the
      // rest of the list failing silently.
      showToast('Google Drive disconnected mid-upload — reconnect and run this again to finish the rest.');
      break;
    }
    try {
      if (t.kind === 'cover') {
        const id = await tryUploadImageToDrive(t.entry.coverUrl, `${t.entry.id}-cover.jpg`);
        if (id) { t.entry.coverDriveId = id; await saveEntry(t.entry, { silent: true }); IMAGE_BACKFILL.uploaded++; }
      } else if (t.kind === 'semi') {
        const id = await tryUploadImageToDrive(t.entry.semi.photo, `${t.entry.id}-semi-photo.jpg`);
        if (id) { t.entry.semi.photoDriveId = id; await saveEntry(t.entry, { silent: true }); IMAGE_BACKFILL.uploaded++; }
      } else if (t.kind === 'uke') {
        const id = await tryUploadImageToDrive(t.entry.uke.photo, `${t.entry.id}-uke-photo.jpg`);
        if (id) { t.entry.uke.photoDriveId = id; await saveEntry(t.entry, { silent: true }); IMAGE_BACKFILL.uploaded++; }
      } else if (t.kind === 'screencaps') {
        const e = t.entry;
        e.screencapDriveIds = e.screencapDriveIds || [];
        for (let i = e.screencapDriveIds.length; i < e.screencaps.length; i++) {
          if (IMAGE_BACKFILL.cancel || !driveTokenValid()) break;
          const id = await tryUploadImageToDrive(e.screencaps[i], `${e.id}-screencap-${Date.now()}-${i}.jpg`);
          if (id) { e.screencapDriveIds.push(id); IMAGE_BACKFILL.uploaded++; }
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        await saveEntry(e, { silent: true });
      } else if (t.kind === 'reaction') {
        const id = await tryUploadImageToDrive(t.reaction.dataUrl, `reaction-${t.reaction.id}.jpg`, 'reaction');
        if (id) { t.reaction.driveId = id; await saveReaction(t.reaction); IMAGE_BACKFILL.uploaded++; }
      } else if (t.kind === 'himage') {
        const id = await tryUploadImageToDrive(t.hImage.dataUrl, `h-${t.hImage.id}.jpg`, 'h');
        if (id) { t.hImage.driveId = id; await saveHImage(t.hImage); IMAGE_BACKFILL.uploaded++; }
      }
    } catch (err) {
      console.error('Image backfill item failed:', err);
    }
    IMAGE_BACKFILL.checked++;
    if (STATE.view === 'database' && IMAGE_BACKFILL.checked % 2 === 0) render();
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  const wasCancelled = IMAGE_BACKFILL.cancel;
  IMAGE_BACKFILL.running = false;
  if (STATE.view === 'database') render();
  showToast(wasCancelled || !driveTokenValid()
    ? `Stopped — uploaded ${IMAGE_BACKFILL.uploaded} of ${IMAGE_BACKFILL.checked} checked`
    : `Done — uploaded ${IMAGE_BACKFILL.uploaded} image${IMAGE_BACKFILL.uploaded === 1 ? '' : 's'} to Drive`);
}
function cancelImageBackfill() {
  IMAGE_BACKFILL.cancel = true;
}

/* ---------------------------------------------------------------------- */
/* Failed Uploads panel (Database view)                                    */
/* Same underlying "local-only, no Drive id" candidates as the bulk        */
/* backfill sweep above, but surfaced one item at a time with a preview so */
/* she can actually see what's stuck, plus a per-item retry that shrinks   */
/* the file first — the bulk sweep re-uploads the ORIGINAL bytes, which is */
/* exactly what already failed once (usually for being too large), so on  */
/* its own it just fails the same way again for the true oversized cases. */
/* ---------------------------------------------------------------------- */

// Runs the original through compressDataUrlHarder first (skipped for
// video/gif/webp, where re-encoding would destroy the animation — those
// just get retried as-is), uploads whatever came out of that, and only on
// success patches the record's driveId (and, if it was actually shrunk,
// swaps in the smaller dataUrl too so it stays smaller going forward).
async function compressAndUploadField(getUrl, setUrl, setDriveId, filename, kind) {
  const original = getUrl();
  if (!original) return false;
  const skipCompression = isVideoUrl(original) || /^data:image\/(gif|webp)/.test(original);
  let toUpload = original;
  if (!skipCompression) {
    try { toUpload = await compressDataUrlHarder(original, 800, 0.7); } catch (err) { console.error('Compress-before-retry failed, uploading original instead:', err); toUpload = original; }
  }
  const fileId = await tryUploadImageToDrive(toUpload, filename, kind);
  if (!fileId) return false;
  setDriveId(fileId);
  // Recompression changes the bytes, which changes imageKey(dataUrl) — same
  // hazard the crop flow already guards against (see
  // migrateImageKeyMetadata's comment). Without this, a tag applied before
  // a failed-upload retry silently orphans onto the old, now-unreferenced
  // key and the image reappears in Untagged even though nothing was
  // actually untagged.
  if (toUpload !== original) { migrateImageKeyMetadata(original, toUpload); setUrl(toUpload); }
  return true;
}

async function retryFailedUpload(key) {
  const sep = key.indexOf('|');
  const kind = key.slice(0, sep);
  const id = key.slice(sep + 1);
  let ok = false;
  try {
    if (kind === 'cover') {
      const e = ALL_ENTRIES.find((x) => x.id === id);
      if (!e) return;
      ok = await compressAndUploadField(() => e.coverUrl, (v) => { e.coverUrl = v; }, (v) => { e.coverDriveId = v; }, `${e.id}-cover.jpg`, 'entry');
      if (ok) await saveEntry(e, { silent: true });
    } else if (kind === 'semi') {
      const e = ALL_ENTRIES.find((x) => x.id === id);
      if (!e || !e.semi) return;
      ok = await compressAndUploadField(() => e.semi.photo, (v) => { e.semi.photo = v; }, (v) => { e.semi.photoDriveId = v; }, `${e.id}-semi-photo.jpg`, 'entry');
      if (ok) await saveEntry(e, { silent: true });
    } else if (kind === 'uke') {
      const e = ALL_ENTRIES.find((x) => x.id === id);
      if (!e || !e.uke) return;
      ok = await compressAndUploadField(() => e.uke.photo, (v) => { e.uke.photo = v; }, (v) => { e.uke.photoDriveId = v; }, `${e.id}-uke-photo.jpg`, 'entry');
      if (ok) await saveEntry(e, { silent: true });
    } else if (kind === 'screencaps') {
      const e = ALL_ENTRIES.find((x) => x.id === id);
      if (!e) return;
      e.screencapDriveIds = e.screencapDriveIds || [];
      let anyOk = false;
      for (let i = e.screencapDriveIds.length; i < e.screencaps.length; i++) {
        const original = e.screencaps[i];
        if (!isLocalDataUrl(original)) continue;
        const skipCompression = isVideoUrl(original) || /^data:image\/(gif|webp)/.test(original);
        let toUpload = original;
        if (!skipCompression) {
          try { toUpload = await compressDataUrlHarder(original, 800, 0.7); } catch (err) { toUpload = original; }
        }
        const fileId = await tryUploadImageToDrive(toUpload, `${e.id}-screencap-${Date.now()}-${i}.jpg`, 'entry');
        if (!fileId) break; // still failing — stop here rather than skip ahead out of order
        e.screencapDriveIds.push(fileId);
        // Same imageKey-orphaning hazard as compressAndUploadField() above —
        // carry the tag over to the recompressed image's new key.
        if (toUpload !== original) { migrateImageKeyMetadata(original, toUpload); e.screencaps[i] = toUpload; }
        anyOk = true;
      }
      ok = anyOk;
      await saveEntry(e, { silent: true });
    } else if (kind === 'reaction') {
      const r = ALL_REACTIONS.find((x) => x.id === id);
      if (!r) return;
      ok = await compressAndUploadField(() => r.dataUrl, (v) => { r.dataUrl = v; }, (v) => { r.driveId = v; }, `reaction-${r.id}.jpg`, 'reaction');
      if (ok) await saveReaction(r);
    } else if (kind === 'himage') {
      const h = ALL_H_IMAGES.find((x) => x.id === id);
      if (!h) return;
      ok = await compressAndUploadField(() => h.dataUrl, (v) => { h.dataUrl = v; }, (v) => { h.driveId = v; }, `h-${h.id}.jpg`, 'h');
      if (ok) await saveHImage(h);
    }
  } catch (err) {
    console.error('Failed-upload retry errored:', err);
  }
  showToast(ok ? '☁️ Uploaded to Drive' : "Still couldn't upload — check your connection and try again.");
  if (STATE.view === 'database') render();
}

// One card per pending item — a thumbnail plus a Compress & Retry (or, for
// video/gif/webp, a plain Retry) button. Built from the exact same task
// shape imageBackfillCandidates() already produces for the bulk sweep, just
// rendered individually instead of only shown as a single aggregate count.
function renderFailedUploadCard(t) {
  let preview, key, label, sub = '';
  if (t.kind === 'cover') { preview = t.entry.coverUrl; key = `cover|${t.entry.id}`; label = t.entry.title || 'Untitled'; sub = 'Cover image'; }
  else if (t.kind === 'semi') { preview = t.entry.semi.photo; key = `semi|${t.entry.id}`; label = t.entry.title || 'Untitled'; sub = 'Semi photo'; }
  else if (t.kind === 'uke') { preview = t.entry.uke.photo; key = `uke|${t.entry.id}`; label = t.entry.title || 'Untitled'; sub = 'Uke photo'; }
  else if (t.kind === 'screencaps') {
    const doneCount = (t.entry.screencapDriveIds || []).length;
    const pendingCount = t.entry.screencaps.filter(isLocalDataUrl).length - doneCount;
    preview = t.entry.screencaps[doneCount];
    key = `screencaps|${t.entry.id}`;
    label = t.entry.title || 'Untitled';
    sub = `${pendingCount} screencap${pendingCount === 1 ? '' : 's'}`;
  } else if (t.kind === 'reaction') {
    preview = t.reaction.dataUrl;
    key = `reaction|${t.reaction.id}`;
    label = t.reaction.source === 'images' ? 'Image' : t.reaction.source === 'reactions' ? 'Reaction' : 'Image/Reaction';
  } else if (t.kind === 'himage') {
    preview = t.hImage.dataUrl;
    key = `himage|${t.hImage.id}`;
    label = 'H image';
  }
  if (!preview) return '';
  const skipCompression = isVideoUrl(preview) || /^data:image\/(gif|webp)/.test(preview);
  const media = isVideoUrl(preview)
    ? `<video src="${preview}" muted playsinline style="width:100%;height:110px;object-fit:cover;border-radius:8px;background:#000;"></video>`
    : `<img src="${preview}" alt="" style="width:100%;height:110px;object-fit:cover;border-radius:8px;background:#000;">`;
  return `
    <div class="failed-upload-card" style="width:128px;">
      ${media}
      <div style="font-size:11px;margin-top:4px;line-height:1.3;">${escapeHtml(label)}${sub ? `<br><span style="color:var(--text-dim);">${escapeHtml(sub)}</span>` : ''}</div>
      <button class="ref-btn" style="width:100%;margin-top:4px;font-size:11px;padding:4px;" data-retry-failed-upload="${escapeHtml(key)}">${skipCompression ? '🔄 Retry' : '🗜️ Compress & Retry'}</button>
    </div>`;
}

// A stale service worker used to be able to get permanently stuck in the
// "waiting" state — new code would deploy and pass CI, but the browser tab
// kept being served by the old cached copy indefinitely (even after a hard
// refresh, since a service worker intercepts requests below the HTTP cache
// layer). This forces any waiting worker to take over immediately and does
// one automatic reload so new deploys are visible without any manual steps
// (closing tabs, clearing site data, etc.) on the user's end.
function setupAutoUpdatingServiceWorker() {
  let reloading = false;
  // #420: the most common case for this firing is the VERY common one --
  // she opens the app, a worker left "waiting" from a deploy earlier in the
  // same browsing session (or one that just landed) gets promoted within
  // the first second or two, and controllerchange used to reload instantly.
  // That collided with this exact boot's own entries/covers still loading
  // (loadAllEntries/sync/render haven't finished yet), aborting all of it
  // mid-flight and restarting the WHOLE boot from scratch -- which is why
  // the network panel shows every homepage cover fetched twice back to
  // back on a fresh load. Giving the current boot a few seconds' grace
  // before reloading lets it reach a stable first paint first, so the
  // common case (opening the app shortly after a deploy) only pays for one
  // full set of image loads instead of two. The update is still applied
  // automatically, just not mid-boot.
  const PAGE_BOOT_AT = Date.now();
  const RELOAD_GRACE_MS = 3000;
  const doReload = () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const elapsed = Date.now() - PAGE_BOOT_AT;
    if (elapsed >= RELOAD_GRACE_MS) { doReload(); return; }
    setTimeout(doReload, RELOAD_GRACE_MS - elapsed);
  });
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    const activateWaiting = () => { if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' }); };
    activateWaiting();
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) activateWaiting();
      });
    });
    // Also proactively check for an update on every load, since GitHub
    // Pages/CDN caching can otherwise delay when the browser even notices
    // sw.js itself changed.
    reg.update().catch(() => {});
  }).catch(() => {});
}

async function boot() {
  try {
    // Rehydrate whatever screen/history the user was on before this reload —
    // see the big comment above NAV_HISTORY for why a reload can happen
    // without the user ever touching the back button.
    restoreNavState();
    db = await openDB();
    await ensureSeeded();
    await loadAllEntries();
    await loadAllReactions();
    await loadAllHImages();
    repairCorruptedHDataUrls().catch((err) => console.error('H dataUrl repair failed:', err));
    const savedDeleted = await idbGet(STORE_META, 'deletedTagKeys');
    if (savedDeleted && Array.isArray(savedDeleted.value)) DELETED_TAG_KEYS = new Set(savedDeleted.value);
    const savedResolved = await idbGet(STORE_META, 'hdResolvedRaw');
    if (savedResolved && Array.isArray(savedResolved.value)) HD_RESOLVED_RAW = new Set(savedResolved.value);
    const savedIgnoredDup = await idbGet(STORE_META, 'ignoredDupGroups');
    if (savedIgnoredDup && Array.isArray(savedIgnoredDup.value)) IGNORED_DUP_GROUPS = new Set(savedIgnoredDup.value);
    const savedDeletedIds = await idbGet(STORE_META, 'deletedEntryIds');
    if (savedDeletedIds && Array.isArray(savedDeletedIds.value)) DELETED_ENTRY_IDS = new Set(savedDeletedIds.value);
    const savedDeletedReactionIds = await idbGet(STORE_META, 'deletedReactionIds');
    if (savedDeletedReactionIds && Array.isArray(savedDeletedReactionIds.value)) DELETED_REACTION_IDS = new Set(savedDeletedReactionIds.value);
    const savedUserHidden = await idbGet(STORE_META, 'userHiddenTagKeys');
    if (savedUserHidden && Array.isArray(savedUserHidden.value)) USER_HIDDEN_TAG_KEYS = new Set(savedUserHidden.value);
    const savedTagHideTs = await idbGet(STORE_META, 'tagHideTs');
    if (savedTagHideTs && savedTagHideTs.value && typeof savedTagHideTs.value === 'object') TAG_HIDE_TS = savedTagHideTs.value;
    const savedTagSectionOverrides = await idbGet(STORE_META, 'tagSectionOverrides');
    if (savedTagSectionOverrides && savedTagSectionOverrides.value && typeof savedTagSectionOverrides.value === 'object') TAG_SECTION_OVERRIDES = savedTagSectionOverrides.value;
    const savedTagFirstSeen = await idbGet(STORE_META, 'tagFirstSeen');
    if (savedTagFirstSeen && savedTagFirstSeen.value && typeof savedTagFirstSeen.value === 'object') TAG_FIRST_SEEN = savedTagFirstSeen.value;
    // #452: one-time (well, re-runs every load, but it's a no-op once every
    // existing tag has a first-seen entry) backfill from the entries that
    // just loaded above, so "order added" has something to sort by for her
    // whole existing tag library, not just tags added from today forward.
    backfillTagFirstSeen();
    const savedDeletedPersonalityWordKeys = await idbGet(STORE_META, 'deletedPersonalityWordKeys');
    if (savedDeletedPersonalityWordKeys && Array.isArray(savedDeletedPersonalityWordKeys.value)) DELETED_PERSONALITY_WORD_KEYS = new Set(savedDeletedPersonalityWordKeys.value);
    // #444: this device's own record of when each tombstone last changed --
    // see DELETED_PERSONALITY_WORD_TS's declaration.
    const savedDeletedPersonalityWordTs = await idbGet(STORE_META, 'deletedPersonalityWordTs');
    if (savedDeletedPersonalityWordTs && savedDeletedPersonalityWordTs.value && typeof savedDeletedPersonalityWordTs.value === 'object') DELETED_PERSONALITY_WORD_TS = savedDeletedPersonalityWordTs.value;
    const savedCustomPersonalityWords = await idbGet(STORE_META, 'customPersonalityWords');
    // #427: filter against the tombstone set on load too, not just on
    // incoming merges -- belt-and-suspenders in case this device's own
    // locally-saved copy predates the tombstone system or somehow has a
    // word that's since been deleted elsewhere but hasn't filtered out yet.
    if (savedCustomPersonalityWords && Array.isArray(savedCustomPersonalityWords.value)) {
      CUSTOM_PERSONALITY_WORDS = new Set(savedCustomPersonalityWords.value.filter((w) => !DELETED_PERSONALITY_WORD_KEYS.has(normalizeTagKey(w))));
    }
    const savedCustomTagSections = await idbGet(STORE_META, 'customTagSections');
    if (savedCustomTagSections && Array.isArray(savedCustomTagSections.value)) CUSTOM_TAG_SECTIONS = savedCustomTagSections.value;
    const savedPersonalitySubsections = await idbGet(STORE_META, 'personalitySubsections');
    if (savedPersonalitySubsections && Array.isArray(savedPersonalitySubsections.value)) PERSONALITY_SUBSECTIONS = savedPersonalitySubsections.value;
    const savedPersonalityTagSubsection = await idbGet(STORE_META, 'personalityTagSubsection');
    if (savedPersonalityTagSubsection && savedPersonalityTagSubsection.value && typeof savedPersonalityTagSubsection.value === 'object') PERSONALITY_TAG_SUBSECTION = savedPersonalityTagSubsection.value;
    // #464: her request -- the entry page's personality picker should show
    // every tag she's filed under Personality in Manage Tags, not just the
    // fixed attribute presets/words added through this picker's own search
    // box. Runs after every piece of state it depends on (entries,
    // TAG_SECTION_OVERRIDES, CUSTOM_PERSONALITY_WORDS, the deleted-word
    // tombstones) has loaded above, and before the first render.
    await ensurePersonalityWordsPromoted().catch((err) => console.error('Personality word promotion failed:', err));
    // #466: her catch -- "still seeing some tags in the personality dropdown
    // on read item, but they're not showing up in the manage tags page."
    // pruneUnusedCustomPersonalityWords() already exists for exactly this
    // (see its own comment -- a custom word whose usage drops to zero used to
    // sit in CUSTOM_PERSONALITY_WORDS forever, "invisible to Manage Tags and
    // only discoverable by scrolling the Personality dropdown"), but it was
    // only ever called reactively (unpicking a word, deleting an entry) --
    // never as a sweep for orphans that already existed before today, or
    // from edge cases it isn't wired into (merges, direct tag deletes, a
    // word that predates this cleanup existing at all). Running it once here
    // on every load catches those too; it's already designed to be a cheap
    // no-op when there's nothing to prune.
    await pruneUnusedCustomPersonalityWords().catch((err) => console.error('Personality word pruning failed:', err));
    const savedTagSectionCustomOrder = await idbGet(STORE_META, 'tagSectionCustomOrder');
    if (savedTagSectionCustomOrder && Array.isArray(savedTagSectionCustomOrder.value)) TAG_SECTION_CUSTOM_ORDER = savedTagSectionCustomOrder.value;
    const savedIgnoredSugg = await idbGet(STORE_META, 'ignoredTagSuggestions');
    if (savedIgnoredSugg && Array.isArray(savedIgnoredSugg.value)) IGNORED_TAG_SUGGESTIONS = new Set(savedIgnoredSugg.value);
    const savedCustomMoods = await idbGet(STORE_META, 'customMoods');
    const savedSuggCollapsed = await idbGet(STORE_META, 'tagSuggestionsCollapsed');
    if (savedSuggCollapsed && typeof savedSuggCollapsed.value === 'boolean') TAG_SUGGESTIONS_COLLAPSED = savedSuggCollapsed.value;
    const savedHomeCollapsed = await idbGet(STORE_META, 'homeCollapsedSections');
    if (savedHomeCollapsed && Array.isArray(savedHomeCollapsed.value)) HOME_COLLAPSED_SECTIONS = new Set(savedHomeCollapsed.value);
    const savedImageGroups = await idbGet(STORE_META, 'imageGroups');
    // CUSTOM_MOODS and IMAGE_GROUPS are the same shared Set (see its
    // declaration) — merge both legacy meta keys into one Set on load and
    // assign it to both variables so they start out unified.
    if ((savedCustomMoods && Array.isArray(savedCustomMoods.value)) || (savedImageGroups && Array.isArray(savedImageGroups.value))) {
      const mergedGroups = new Set([...(savedCustomMoods && savedCustomMoods.value || []), ...(savedImageGroups && savedImageGroups.value || [])]);
      CUSTOM_MOODS = mergedGroups;
      IMAGE_GROUPS = mergedGroups;
    }
    const savedCollections = await idbGet(STORE_META, 'collections');
    if (savedCollections && savedCollections.value && typeof savedCollections.value === 'object') COLLECTIONS = savedCollections.value;
    const savedCollectionsTs = await idbGet(STORE_META, 'collectionsTs');
    if (savedCollectionsTs && savedCollectionsTs.value && typeof savedCollectionsTs.value === 'object') COLLECTIONS_TS = savedCollectionsTs.value;
    // #419: merge Awards into Playlists (one-time, idempotent) -- runs here,
    // right after COLLECTIONS loads and before the first render, same as the
    // other local-only migrations below run after sign-in. Doesn't need a
    // signed-in user: it only flips a field on collections already loaded
    // from this device's own IndexedDB, same as ensureSystemCollections().
    await runAwardToPlaylistMigrationOnce();
    const savedImageTagMap = await idbGet(STORE_META, 'imageTagMap');
    if (savedImageTagMap && savedImageTagMap.value && typeof savedImageTagMap.value === 'object') IMAGE_TAG_MAP = savedImageTagMap.value;
    const savedImageTagMapTs = await idbGet(STORE_META, 'imageTagMapTs');
    if (savedImageTagMapTs && savedImageTagMapTs.value && typeof savedImageTagMapTs.value === 'object') IMAGE_TAG_MAP_TS = savedImageTagMapTs.value;
    const savedHiddenGroups = await idbGet(STORE_META, 'hiddenGroupKeys');
    if (savedHiddenGroups && Array.isArray(savedHiddenGroups.value)) HIDDEN_GROUP_KEYS = new Set(savedHiddenGroups.value);
    const savedDeletedGroups = await idbGet(STORE_META, 'deletedGroupKeys');
    if (savedDeletedGroups && Array.isArray(savedDeletedGroups.value)) DELETED_GROUP_KEYS = new Set(savedDeletedGroups.value);
    const savedIgnoredImageDup = await idbGet(STORE_META, 'ignoredImageDupGroups');
    if (savedIgnoredImageDup && Array.isArray(savedIgnoredImageDup.value)) IGNORED_IMAGE_DUP_GROUPS = new Set(savedIgnoredImageDup.value);
    const savedIgnoredMemeDup = await idbGet(STORE_META, 'ignoredMemeDupGroups');
    if (savedIgnoredMemeDup && Array.isArray(savedIgnoredMemeDup.value)) IGNORED_MEME_DUP_GROUPS = new Set(savedIgnoredMemeDup.value);
    const savedIgnoredHDup = await idbGet(STORE_META, 'ignoredHDupGroups');
    if (savedIgnoredHDup && Array.isArray(savedIgnoredHDup.value)) IGNORED_H_DUP_GROUPS = new Set(savedIgnoredHDup.value);
    const savedHImageKeys = await idbGet(STORE_META, 'hImageKeys');
    if (savedHImageKeys && Array.isArray(savedHImageKeys.value)) H_IMAGE_KEYS = new Set(savedHImageKeys.value);
    const savedHGroups = await idbGet(STORE_META, 'hGroups');
    if (savedHGroups && Array.isArray(savedHGroups.value)) H_GROUPS = new Set(savedHGroups.value);
    const savedHTagMap = await idbGet(STORE_META, 'hTagMap');
    if (savedHTagMap && savedHTagMap.value && typeof savedHTagMap.value === 'object') H_TAG_MAP = savedHTagMap.value;
    const savedHTagMapTs = await idbGet(STORE_META, 'hTagMapTs');
    if (savedHTagMapTs && savedHTagMapTs.value && typeof savedHTagMapTs.value === 'object') H_TAG_MAP_TS = savedHTagMapTs.value;
    const savedHHiddenGroups = await idbGet(STORE_META, 'hHiddenGroupKeys');
    if (savedHHiddenGroups && Array.isArray(savedHHiddenGroups.value)) H_HIDDEN_GROUP_KEYS = new Set(savedHHiddenGroups.value);
    const savedHDeletedGroups = await idbGet(STORE_META, 'hDeletedGroupKeys');
    if (savedHDeletedGroups && Array.isArray(savedHDeletedGroups.value)) H_DELETED_GROUP_KEYS = new Set(savedHDeletedGroups.value);
    const savedHNoteMap = await idbGet(STORE_META, 'hNoteMap');
    if (savedHNoteMap && savedHNoteMap.value && typeof savedHNoteMap.value === 'object') H_NOTE_MAP = savedHNoteMap.value;
    const savedHNoteMapTs = await idbGet(STORE_META, 'hNoteMapTs');
    if (savedHNoteMapTs && savedHNoteMapTs.value && typeof savedHNoteMapTs.value === 'object') H_NOTE_MAP_TS = savedHNoteMapTs.value;
    const savedThemeMode = await idbGet(STORE_META, 'themeMode');
    if (savedThemeMode && typeof savedThemeMode.value === 'string') THEME_MODE = savedThemeMode.value;
    const savedBgMode = await idbGet(STORE_META, 'bgMode');
    if (savedBgMode && typeof savedBgMode.value === 'string') BG_MODE = savedBgMode.value;
    if ('serviceWorker' in navigator) {
      setupAutoUpdatingServiceWorker();
    }
    // Completes the signInWithRedirect() round trip used ONLY for
    // standalone/PWA identity sign-in now (see isStandalonePWA() in
    // signInWithGoogle()) — the Drive token itself no longer goes through
    // Firebase's redirect/popup result at all (see requestDriveToken()),
    // so this just needs to surface a sign-in error if one occurred.
    // onAuthStateChanged below picks up the signed-in user regardless of
    // whether this call itself succeeds.
    try {
      const redirectResult = await fbAuth.getRedirectResult();
      if (redirectResult && redirectResult.user && isStandalonePWA()) {
        // Just signed in via redirect (standalone PWA) — no Drive token yet
        // (GIS needs a fresh tap), so let her know the Reconnect banner is
        // expected right after this.
        showToast('Signed in — tap "Reconnect Google Drive" to enable image sync.');
      }
    } catch (err) {
      console.error('Redirect sign-in failed:', err);
      if (err && err.code !== 'auth/no-auth-event') AUTH_ERROR = authErrorMessage(err);
    }
    fbAuth.onAuthStateChanged(async (user) => {
      CURRENT_USER = user;
      if (user) {
        SYNC_BUSY = true;
        try {
          // Pull meta (deletedEntryIds tombstones, ignored-dup decisions,
          // etc.) BEFORE entries sync — otherwise a device syncing back
          // after a merge/delete happened on another device doesn't find
          // out about the deletion until after it's already decided to
          // push its own stale local copy back up as "new" data.
          await pullMetaState();
          await syncWithFirestore(user);
          await syncReactionsWithFirestore(user);
          await syncHImagesWithFirestore(user);
          startFirestoreListener(user);
          startReactionsFirestoreListener(user);
          startHImagesFirestoreListener(user);
          startMetaFirestoreListener(user);
        } catch (err) {
          console.error('Firestore sync failed:', err);
          showToast("Couldn't sync — check your connection");
        }
        SYNC_BUSY = false;
        // Daily auto match-sweep removed (Oct 2026): the proxy can only reach
        // MangaDex (Anime-Planet blocks Apps Script), which gave poor matches.
        runFavoriteTagMigrationOnce();
        runFlagTagBackfillOnce();
        // #467: these three run in sequence, awaited, rather than fire-and-
        // forget like the others below -- convertAutomatedAttrTagsToRegularOnce
        // depends on both backfills above it having actually finished writing
        // (it freezes whatever's in e.customTags at the moment it runs), so
        // firing all three at once risked it reading stale data and setting
        // its own "done" flag before the backfills caught everything up.
        await runComboTagBackfillOnce();
        await runStandaloneAttrTagBackfillOnce();
        await convertAutomatedAttrTagsToRegularOnce();
        await unhideBasicsAttrTagsOnce();
        runCoupleToPersonalityMigrationOnce();
        runTagCaseDedupeOnce();
        runPersonalitySectionSyncOnce();
        runPersonalityCaseDedupeOnce();
        runCompletedAtBackfillOnce();
      }
      render();
      // A genuinely brand-new account (no entries/reactions/H images ever
      // synced) with no theme chosen yet gets the picker automatically, once
      // per session — this is the "asked upon new user creation" flow. An
      // EXISTING account that predates this feature also has no themeMode,
      // but forcing the modal on someone returning to an app they already
      // use would be jarring, so those instead just see a one-time button
      // under Database > Synced Account (see renderDatabase()).
      if (user && !THEME_MODE && !THEME_PICKER_AUTO_SHOWN && !ALL_ENTRIES.length && !ALL_REACTIONS.length && !ALL_H_IMAGES.length) {
        THEME_PICKER_AUTO_SHOWN = true;
        openThemePickerModal({ autoForced: true });
      }
    });
  } catch (err) {
    const isFileProtocol = location.protocol === 'file:';
    document.getElementById('view-root').innerHTML = `
      <div style="max-width:520px;margin:60px auto;padding:20px;font-family:-apple-system,sans-serif;color:#f4f2ff;">
        <h2 style="color:#ff4fc3;">Couldn't load the app</h2>
        <p style="color:#a99fc0;font-size:14px;line-height:1.5;">${
          isFileProtocol
            ? "You're opening this file directly (file://). Browsers block apps like this from loading their data file that way. Serve the folder over http instead — see the instructions you were given, or run a local server (e.g. <code>python3 -m http.server</code> in this folder, then open http://localhost:8000)."
            : 'Something went wrong loading your data. Check that seed_data.json is in the same folder as index.html, and check the browser console (right-click → Inspect → Console) for the exact error.'
        }</p>
        <p style="color:#6b6b7a;font-size:12px;">Technical detail: ${escapeHtml(err.message || String(err))}</p>
      </div>`;
    console.error('Boot failed:', err);
  }
}

/* ---------------------------------------------------------------------- */
/* Pull-to-refresh (mobile)                                               */
/* Installed/standalone PWAs don't reliably get the browser's native pull-*/
/* to-refresh gesture (iOS Safari in particular suppresses it once "Add to*/
/* Home Screen" is used), so this adds a manual equivalent: dragging down  */
/* from the very top of the page reloads the app. Only arms while at the  */
/* very top of the page scroll AND no modal is open (a modal has its own  */
/* internal scroll — e.g. a long Groups/Manage list — and shouldn't get   */
/* hijacked into reloading the whole app mid-scroll).                     */
/* ---------------------------------------------------------------------- */
(function setupPullToRefresh() {
  const THRESHOLD = 170; // long pull: roughly twice the old distance, with a visible indicator
  let startY = null;
  let armed = false;
  let ind = null;
  function indicator() {
    if (ind) return ind;
    ind = document.createElement('div');
    ind.style.cssText = 'position:fixed;top:0;left:50%;transform:translate(-50%,-60px);z-index:9999;background:#fff;border:2px solid #0b0f2b;border-radius:999px;padding:7px 14px;font:800 12px/1 -apple-system,sans-serif;color:#0b0f2b;pointer-events:none;box-shadow:2px 2px 0 #0b0f2b;';
    document.body.appendChild(ind);
    return ind;
  }
  function hideInd() { if (ind) ind.style.transform = 'translate(-50%,-60px)'; }
  window.addEventListener('touchstart', (ev) => {
    const overlay = document.getElementById('overlay');
    if (overlay && overlay.classList.contains('open')) { startY = null; return; }
    // #454: reported bug -- opening the Tags/Playlist/Personality dropdowns
    // and trying to scroll their inner list took several attempts before it
    // actually scrolled. Root cause: a .dd-panel's own .tag-pool has its own
    // internal scroll (overflow-y:auto), same as a modal's internal list --
    // but unlike a modal, it wasn't excluded from this pull-to-refresh
    // tracker, so a downward drag starting inside one, while the page
    // happened to be scrolled to the very top, got armed as a pull-to-
    // refresh gesture instead of just scrolling the list underneath it.
    if (ev.target.closest && ev.target.closest('.dd-panel, .tag-pool')) { startY = null; return; }
    if (window.scrollY > 0 || ev.touches.length !== 1) { startY = null; return; }
    startY = ev.touches[0].clientY;
    armed = false;
  }, { passive: true });
  window.addEventListener('touchmove', (ev) => {
    if (startY === null) return;
    const dy = ev.touches[0].clientY - startY;
    if (dy > 30 && window.scrollY === 0) {
      const el = indicator();
      armed = dy > THRESHOLD;
      el.textContent = armed ? '↑ Release to refresh' : '↓ Pull to refresh';
      el.style.transform = 'translate(-50%,' + (Math.min(dy, THRESHOLD) / 3 + 8) + 'px)';
    } else {
      armed = false;
      hideInd();
    }
  }, { passive: true });
  window.addEventListener('touchend', () => {
    if (armed) { armed = false; startY = null; if (ind) ind.textContent = 'Refreshing…'; location.reload(); return; }
    startY = null;
    hideInd();
  });
})();

// Installed (home-screen) mode has no native swipe-back, so mimic it: swipe in from the
// left edge = back, from the right edge = forward. Skipped in a normal browser tab,
// where the browser's own gesture already does this.
(function setupEdgeSwipe() {
  const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  if (!standalone) return;
  let sx = null, sy = null, side = null;
  window.addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1) { sx = null; return; }
    const x = ev.touches[0].clientX;
    side = x < 24 ? 'left' : (x > window.innerWidth - 24 ? 'right' : null);
    sx = side ? x : null;
    sy = ev.touches[0].clientY;
  }, { passive: true });
  window.addEventListener('touchend', (ev) => {
    if (sx === null || !ev.changedTouches.length) return;
    const dx = ev.changedTouches[0].clientX - sx;
    const dy = Math.abs(ev.changedTouches[0].clientY - sy);
    // Bug fix: this used to call history.back() directly. On the very first
    // screen of a session (or any time NAV_HISTORY is already exhausted --
    // e.g. after a few of these swipes in a row), there's nothing behind the
    // app's own root history entry, so history.back() walked the installed
    // PWA's webview itself back past its one loaded document instead of
    // doing nothing -- which is what left it on a blank blue screen needing
    // a force-close. navigateBack() is the same function the in-app "←
    // Back" button calls: it only ever touches STATE/NAV_HISTORY and falls
    // back to Home when the stack is empty, so it can never exit the
    // document the way a raw history.back() could.
    if (dy < 60 && side === 'left' && dx > 70) navigateBack();
    else if (dy < 60 && side === 'right' && dx < -70) history.forward();
    sx = null;
  });
})();

/* ---------------------------------------------------------------------- */
/* Drive hydration auto-retry                                             */
/* hydrateMissingEntryImages()/hydrateMissingReactions()/                 */
/* hydrateMissingHImages() previously only ever fired once — right when   */
/* navigate() switched to the relevant tab. If the Drive token wasn't     */
/* valid at that exact instant (e.g. it had just expired, or a reconnect  */
/* was still in flight), the placeholder was stuck until the user left    */
/* and came back to the tab. This ticks every ~30s and retries whichever  */
/* gallery is currently open, so a stuck "?" placeholder resolves itself  */
/* on its own while she's sitting right there looking at it.              */
/* ---------------------------------------------------------------------- */
setInterval(() => {
  // #332 fix: this used to only retry entry images (screencaps/cover/
  // semi/uke) while sitting on the Reactions view -- but those same images
  // are what render on the Images gallery and on individual detail pages,
  // which never got a periodic retry at all. A user could reconnect Drive
  // while looking straight at a broken placeholder on a detail page and
  // still have to wait for the one-shot navigate()-triggered attempt (which
  // may have already failed before the reconnect) instead of getting
  // picked up by this loop.
  if (['images', 'reactions', 'detail'].includes(STATE.view)) hydrateMissingEntryImages().catch(() => {});
  if (STATE.view === 'meme') hydrateMissingReactions().catch(() => {});
  if (STATE.view === 'h') hydrateMissingHImages().catch(() => {});
}, 30000);

boot();
