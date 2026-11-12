/**
 * Membuang data internal dari media sebelum keluar ke klien. `_source` berisi
 * kunci unduhan WhatsApp (mediaKey) untuk media yang belum diunduh penuh, dan
 * hanya boleh dipakai di server.
 */
export const toPublicMedia = (media) => {
  if (!media || typeof media !== "object" || !("_source" in media)) {
    return media ?? null;
  }

  const { _source: _hiddenSource, ...publicMedia } = media;

  return publicMedia;
};
