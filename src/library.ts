// The listener's library: what they played lately, their songs, albums and
// playlists, and what they favorite.

import { advanceLibraryEpoch, allPages, catalog, first, libraryEpoch, me } from "./api.ts";
import { ensureCovers } from "./artwork.ts";
import { forget, forgetAll, kept } from "./background.ts";
import { songID, songsOf, toAlbum, toPlaylist } from "./models.ts";
import { prefetch, shown } from "./prefetch.ts";
import { signedIn } from "./session.ts";
import type { Resource } from "./types/apple.ts";
import type { Album, Playlist, Track } from "./types/music.ts";
import { codeOf, fail, isCatalogID, isLibrarySong, t } from "./util.ts";

/** How long what can't tell when it changed is kept: favorites, albums, stations. */
export const LIST_KEPT = 10 * 60 * 1000;

// The listener's playlists as last listed, each with when it last changed,
// which tells whether a playlist fetched before is still as it was.
const changed = new Map<string, string>();
const pendingOrders = new Map<string, Promise<Resource[]>>();
// The listener's playlists' catalog IDs, which those they shared or saved have.
const catalogIDs = new Map<string, string>();
// Favorite Songs: the playlist Apple keeps of the songs they favorite,
// which can't be deleted and isn't in the catalog. null when there's none.
let favoritesID: string | null | undefined;
let heartRevision = 0;

// 切换账号后，不能让旧操作继续发起写入或把回执应用到新曲库。
function checkLibrary(epoch: number) {
  if (epoch !== libraryEpoch) throw fail("signIn");
}

/** Forgets what was kept of the listener, who signed out or in. */
export function forgetLibrary(): void {
  advanceLibraryEpoch();
  heartRevision++;
  forgetAll();
  changed.clear();
  catalogIDs.clear();
  edits.clear();
  pendingOrders.clear();
  favoritesID = undefined;
}

/** The listener's playlists, Favorite Songs among them, from Apple. */
export function libraryPlaylists(ahead = false): Promise<Resource[]> {
  const epoch = libraryEpoch;
  // The app's own ask always goes to Apple: the list is what says what changed.
  return kept(
    "playlists",
    { maxAge: ahead ? 60 * 1000 : 0 },
    async (pause, urgent) => {
      const lists = await allPages("/v1/me/library/playlists", { limit: 100 }, 500, pause, urgent);
      if (epoch !== libraryEpoch) throw fail("signIn");
      changed.clear();
      favoritesID = null;
      for (const p of lists) {
        const a = p.attributes ?? {};
        if (a.lastModifiedDate) changed.set(p.id, a.lastModifiedDate);
        if (a.playParams?.globalId) catalogIDs.set(p.id, a.playParams.globalId);
        if (a.canDelete === false && !a.hasCatalog) favoritesID = p.id;
      }
      return lists;
    },
    ahead,
  );
}

/** A library playlist's catalog ID, if it has one and the list of them said so. */
export const playlistCatalogID = (id: string): string | undefined => catalogIDs.get(id);

/** How a library playlist fetched before stays good: as long as it hasn't changed. */
export function playlistFreshness(id: string) {
  const version = changed.get(id);
  return version ? { version, maxAge: Infinity } : { maxAge: LIST_KEPT };
}

/** The listener's playlists by when they last changed, the latest first, but Favorite Songs. */
export const recentlyChanged = (): string[] =>
  [...changed.entries()]
    .filter(([id]) => id !== favoritesID)
    .sort((a, b) => b[1].localeCompare(a[1]))
    .map(([id]) => id);

export async function recentTracks(): Promise<Track[]> {
  const out: Track[] = [];
  for (let offset = 0; offset < 50; offset += 10) {
    const body = await me("/recent/played/tracks", { limit: 10, offset, types: "songs,library-songs" });
    out.push(...songsOf(body?.data));
    if (!body?.next) break;
  }
  return out;
}

// The app lists these in place of home, when it has nothing, and loads them
// as it loads home.
export const recent = (): Promise<Track[]> =>
  recentTracks().then((tracks) => {
    shown(tracks);
    return tracks;
  });

// Liked songs are Favorite Songs, newest first, as Apple's apps list them.
// Liking a song favorites it, as the star in Apple's apps does, which puts it
// in Favorite Songs and the library. An account without Favorite Songs lists
// its library's songs.

export async function liked(
  { offset = 0 }: { offset?: number },
  ahead = false,
): Promise<{ tracks: Track[]; more: boolean }> {
  if (favoritesID === undefined) await libraryPlaylists(ahead);
  const favorites = favoritesID;
  const version = favorites ? changed.get(favorites) : undefined;
  return kept(
    `liked:${offset}`,
    { version, maxAge: LIST_KEPT },
    async () => {
      const path = favorites ? `/library/playlists/${favorites}/tracks` : "/library/songs";
      const body = await me(path, { limit: 100, offset: offset || undefined, include: "catalog" }).catch((e) => {
        if (codeOf(e) === "unavailable") return null; // none yet
        throw e;
      });
      return { tracks: songsOf(body?.data), more: !!body?.next };
    },
    ahead,
  ).then((page) => {
    if (!ahead) prefetch(page.tracks);
    return page;
  });
}

export async function isLiked({ ids }: { ids: string[] }): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = Object.fromEntries(ids.map((id) => [id, false]));
  const catalogIds = [...new Set(ids.filter(isCatalogID))].sort();
  if (!signedIn() || !catalogIds.length) return out;
  const revision = heartRevision;
  for (let i = 0; i < catalogIds.length; i += 100) {
    const batch = catalogIds.slice(i, i + 100).join(",");
    const ratings = await kept(`hearts:${batch}`, { maxAge: 30_000 }, async () => {
      const body = await me("/ratings/songs", { ids: batch });
      if (!Array.isArray(body?.data)) throw fail("unavailable");
      return body.data;
    });
    if (revision !== heartRevision) throw changedElsewhere();
    for (const r of ratings) out[r.id] = r.attributes?.value === 1;
  }
  return out;
}

export async function like({ id, on }: { id: string; on: boolean }): Promise<void> {
  if (!isCatalogID(id)) throw fail("unsupported");
  const epoch = libraryEpoch;
  if (on) {
    await me(`/ratings/songs/${id}`, null, { method: "PUT", body: { type: "rating", attributes: { value: 1 } } });
    checkLibrary(epoch);
    await me("/library", { "ids[songs]": id }, { method: "POST" }).catch(() => {});
    checkLibrary(epoch);
    forget("recentlyAdded");
  } else {
    await me(`/ratings/songs/${id}`, null, { method: "DELETE" });
  }
  checkLibrary(epoch);
  heartRevision++;
  forget("hearts:");
  forget("liked:");
  if (favoritesID) forget(`playlist:${favoritesID}`);
}

export function savedAlbums(
  { offset = 0 }: { offset?: number },
  ahead = false,
): Promise<{ albums: Album[]; more: boolean }> {
  return kept(
    `albums:${offset}`,
    { maxAge: LIST_KEPT },
    async () => {
      const body = await me("/library/albums", { limit: 100, offset: offset || undefined });
      const items = body?.data ?? [];
      await ensureCovers(items.map((a) => a.attributes?.artwork));
      return { albums: items.map(toAlbum), more: !!body?.next };
    },
    ahead,
  );
}

/** The library's own resource for what of the catalog is in the library. */
export async function inLibrary(type: "albums" | "playlists", id: string): Promise<Resource | null> {
  if (!signedIn() || !/^(\d+|pl\.[\w.-]+)$/.test(id)) return null;
  const body = await catalog(`/${type}/${id}`, { relate: "library" }).catch(() => null);
  return body?.data?.[0]?.relationships?.library?.data?.[0] ?? null;
}

export async function saveAlbum({ id, on }: { id: string; on: boolean }): Promise<void> {
  forget("albums:");
  forget("recentlyAdded");
  if (on) {
    await me("/library", { "ids[albums]": id }, { method: "POST" });
    return;
  }
  const own = id.startsWith("l.") ? { id } : await inLibrary("albums", id);
  if (own) await me(`/library/albums/${own.id}`, null, { method: "DELETE" });
}

export async function savePlaylist({ id, on }: { id: string; on: boolean }): Promise<void> {
  forget("recentlyAdded");
  if (on) {
    await me("/library", { "ids[playlists]": id }, { method: "POST" });
    return;
  }
  const own = id.startsWith("p.") ? { id } : await inLibrary("playlists", id);
  if (!own) return;
  // Unsaving takes a playlist out of the library, which for one the listener
  // made deletes it: only one saved from someone else goes.
  if (first(await me(`/library/playlists/${own.id}`)).attributes?.canEdit) throw fail("unsupported");
  await me(`/library/playlists/${own.id}`, null, { method: "DELETE" });
}

/** The sidebar's playlists: Favorite Songs is the app's own Liked page. */
export async function playlists(): Promise<Playlist[]> {
  const lists = await libraryPlaylists();
  const shown = lists.filter((p) => p.id !== favoritesID);
  await ensureCovers(shown.map((p) => p.attributes?.artwork));
  return shown.map((p) => asEdited(toPlaylist(p))).filter((p): p is Playlist => !!p);
}

export async function createPlaylist({ name }: { name: string }): Promise<Playlist> {
  const body = await me("/library/playlists", null, { method: "POST", body: { attributes: { name } } });
  const made = body?.data?.[0];
  if (!made) throw new Error("Apple Music didn't make the playlist");
  return { ...toPlaylist(made), mine: true, tracks: [] };
}

export async function addToPlaylist({ id, trackIds }: { id: string; trackIds: string[] }): Promise<void> {
  // An upload goes by its library ID, as Apple's API takes it.
  const data = trackIds
    .filter((song) => isCatalogID(song) || isLibrarySong(song))
    .map((song) => ({ id: song, type: isCatalogID(song) ? "songs" : "library-songs" }));
  if (!data.length) return;
  const epoch = libraryEpoch;
  await me(`/library/playlists/${id}/tracks`, null, { method: "POST", body: { data } });
  checkLibrary(epoch);
  // What it now holds is Apple's to say: songs kept from an edit would leave these out.
  const e = edits.get(id);
  if (e) e.tracks = undefined;
  forget(`playlist:${id}`);
  pendingOrders.delete(id);
}

// Editing the listener's own playlists, as the web player does: a new name
// is PATCHed, a playlist is DELETEd, a song is taken out by its library ID,
// and a new order is PUT as the whole list of its tracks.
//
// Apple takes a change at once but may answer with the playlist as it was
// for a minute or two after, with the date it last changed as it was too, so
// that what's kept of it would be the old one again. Until Apple catches up,
// the plugin answers with what the listener made of it, so that what the app
// shows isn't undone by reading it back, and the next change starts from it,
// not from the past.

/** How long the plugin answers with a change: by then Apple has it, or someone changed it elsewhere. */
const EDIT_SETTLES = 5 * 60 * 1000;

interface Edit {
  at: number;
  /** Its new name, if it was renamed. */
  name?: string;
  deleted?: boolean;
  /** All its tracks as they are now, music videos among them, if they changed. */
  tracks?: Resource[];
}

const edits = new Map<string, Edit>();

/** What the listener lately changed of playlist id. */
export function edited(id: string): Edit | undefined {
  const e = edits.get(id);
  if (e && Date.now() - e.at > EDIT_SETTLES) {
    edits.delete(id);
    return undefined;
  }
  return e;
}

/** Keeps what change made of playlist id, which Apple took, and forgets it as it was kept. */
function noteEdit(id: string, change: (e: Edit) => void): void {
  const e = edited(id) ?? { at: 0 };
  change(e);
  e.at = Date.now();
  edits.set(id, e);
  forget(`playlist:${id}`);
  pendingOrders.delete(id);
}

/** pl as the listener last changed it, or null for one they deleted. Its tracks are left as they are. */
export function asEdited(pl: Playlist): Playlist | null {
  const e = edited(pl.id);
  if (e?.deleted) return null;
  return e?.name ? { ...pl, name: e.name } : pl;
}

const changedElsewhere = () => fail("unsupported", t("The playlist changed elsewhere. Try again in a moment."));

// 同一轮只读一次云端顺序。刚完成编辑时沿用现有的本机回执，避免服务器延迟覆盖修改。
export async function playlistOrder({
  id,
  known = [],
  liked = false,
}: {
  id: string;
  known?: string[];
  liked?: boolean;
}) {
  if (liked || !/^p\.[\w-]+$/.test(id) || !Array.isArray(known)) throw fail("unsupported");
  const epoch = libraryEpoch;
  const version = changed.get(id);
  const edit = edited(id);
  if (edit?.deleted) throw fail("unavailable");
  let rows = edit?.tracks;
  if (!rows) {
    let pending = pendingOrders.get(id);
    if (!pending) {
      pending = allPages(`/v1/me/library/playlists/${id}/tracks`, { limit: 100 }, 5000, undefined, undefined, true)
        .then((items) => {
          if (pendingOrders.get(id) !== pending) throw changedElsewhere();
          return items;
        })
        .finally(() => {
          if (pendingOrders.get(id) === pending) pendingOrders.delete(id);
        });
      pendingOrders.set(id, pending);
    }
    rows = await pending;
  }
  if (epoch !== libraryEpoch || changed.get(id) !== version || edited(id) !== edit) throw changedElsewhere();
  const cached = new Set(known);
  const songs = songsOf(rows);
  const ids = songs.map((song) => song.id);
  if (new Set(ids).size !== ids.length) throw changedElsewhere();
  return { ids, tracks: songs.filter((song) => !cached.has(song.id)), revision: version };
}

/** All of playlist id's tracks as they are now: as the listener last changed them, or else as Apple answers, asked anew. */
async function playlistTracks(id: string): Promise<Resource[]> {
  const e = edited(id);
  if (e?.tracks) return e.tracks;
  // 移动会回写整单，删除也会留下本地快照，两者都不能接受截断的分页。
  return allPages(`/v1/me/library/playlists/${id}/tracks`, { limit: 100 }, 5000, undefined, undefined, true);
}

export async function renamePlaylist({ id, name }: { id: string; name: string }): Promise<void> {
  const epoch = libraryEpoch;
  await me(`/library/playlists/${id}`, null, { method: "PATCH", body: { attributes: { name } } });
  checkLibrary(epoch);
  noteEdit(id, (e) => (e.name = name));
}

export async function deletePlaylist({ id }: { id: string }): Promise<void> {
  const epoch = libraryEpoch;
  await me(`/library/playlists/${id}`, null, { method: "DELETE" });
  checkLibrary(epoch);
  noteEdit(id, (e) => (e.deleted = true));
  forget("recentlyAdded");
}

/**
 * Takes songs out by their library IDs, which the playlist's tracks are: the
 * app knows a song by its catalog ID, and an upload by its library ID
 * already. mode=all takes out every time a song is listed, as the app does.
 */
export async function removeFromPlaylist({ id, trackIds }: { id: string; trackIds: string[] }): Promise<void> {
  const epoch = libraryEpoch;
  const tracks = await playlistTracks(id);
  checkLibrary(epoch);
  const out = new Set(trackIds);
  const gone = [
    ...new Set(
      tracks.filter((x) => x.type === "library-songs" && (out.has(songID(x)) || out.has(x.id))).map((x) => x.id),
    ),
  ];
  if (!gone.length) {
    forget(`playlist:${id}`);
    throw changedElsewhere();
  }
  const done: string[] = [];
  try {
    for (const song of gone) {
      await me(`/library/playlists/${id}/tracks`, { "ids[library-songs]": song, mode: "all" }, { method: "DELETE" });
      checkLibrary(epoch);
      done.push(song);
    }
  } finally {
    if (done.length && epoch === libraryEpoch)
      noteEdit(id, (e) => (e.tracks = tracks.filter((x) => !done.includes(x.id))));
  }
}

/** Moves a song from and to places among the songs, which are what the app lists: music videos stay where they are. */
export async function movePlaylistTrack({ id, from, to }: { id: string; from: number; to: number }): Promise<void> {
  const epoch = libraryEpoch;
  const tracks = await playlistTracks(id);
  checkLibrary(epoch);
  const at = tracks.flatMap((x, i) => (x.type === "songs" || x.type === "library-songs" ? [i] : []));
  if (from < 0 || to < 0 || from >= at.length || to >= at.length) {
    forget(`playlist:${id}`);
    throw changedElsewhere();
  }
  const songs = at.map((i) => tracks[i]);
  const [moving] = songs.splice(from, 1);
  songs.splice(to, 0, moving);
  const order = [...tracks];
  at.forEach((i, n) => (order[i] = songs[n]));
  const data = order.map((x) => ({ id: x.id, type: x.type }));
  await me(`/library/playlists/${id}/tracks`, null, { method: "PUT", body: { data } });
  checkLibrary(epoch);
  noteEdit(id, (e) => (e.tracks = order));
}
