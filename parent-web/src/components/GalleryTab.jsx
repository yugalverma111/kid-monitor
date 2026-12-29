import React, { useEffect, useMemo, useState } from 'react';
import { Image, Video, X, Download, Loader2 } from 'lucide-react';
import { apiRequest, getApiBase, getToken } from '../api';
import { formatTimestamp } from '../utils/formatters';

function formatBytes(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function GalleryTab({ device, lastEvent, sendWsMessage, wsConnected, refreshTick }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filterType, setFilterType] = useState('ALL');
  const [selectedItem, setSelectedItem] = useState(null);
  const [fullMediaUrl, setFullMediaUrl] = useState('');
  const [fetchingFull, setFetchingFull] = useState(false);

  async function fetchGallery() {
    if (!device?.id) return;
    try {
      const data = await apiRequest(`/api/devices/${encodeURIComponent(device.id)}/gallery?limit=80`);
      setItems(data.items || []);
    } catch (err) {
      setError(err?.message || 'Unable to load gallery metadata.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchGallery();
  }, [device?.id, refreshTick]);

  useEffect(() => {
    if (!lastEvent || lastEvent.deviceId !== device?.id) return;
    if (lastEvent.type === 'gallery_updated') {
      fetchGallery();
    } else if (
      lastEvent.type === 'media_ready' &&
      selectedItem &&
      lastEvent.mediaId === selectedItem.mediaId
    ) {
      const token = getToken();
      const url = `${getApiBase()}/api/devices/${encodeURIComponent(device.id)}/gallery/${encodeURIComponent(selectedItem.mediaId)}/full?token=${encodeURIComponent(token)}&t=${Date.now()}`;
      setFullMediaUrl(url);
      setFetchingFull(false);
    }
  }, [lastEvent, device?.id, selectedItem]);

  function openItem(item) {
    setSelectedItem(item);
    setFullMediaUrl('');
    setError('');
    if (!wsConnected) {
      setError('WebSocket offline — showing thumbnail only.');
      setFetchingFull(false);
      return;
    }
    setFetchingFull(true);
    sendWsMessage({
      type: 'command',
      deviceId: device.id,
      action: 'fetch_media',
      mediaId: item.mediaId,
      mediaType: item.mediaType,
    });
  }

  const filtered = useMemo(() => {
    if (filterType === 'ALL') return items;
    return items.filter((i) => i.mediaType === filterType);
  }, [items, filterType]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-3xl border border-slate-200/80 bg-white p-4 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-5">
        <div className="flex gap-1.5">
          {[
            { id: 'ALL', label: `All (${items.length})` },
            { id: 'image', label: 'Photos' },
            { id: 'video', label: 'Videos' },
          ].map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilterType(f.id)}
              className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                filterType === f.id
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-slate-400">
          Click any thumbnail to fetch full resolution on demand
        </span>
      </div>

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <Image className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No gallery items synced yet
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Grant <strong>Photos &amp; Videos Access</strong> in KidMonitor v6.0 on the S23 FE and tap <strong>Sync All Now</strong>.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {filtered.map((item) => {
            const isVideo = item.mediaType === 'video';
            return (
              <button
                key={item.mediaId}
                type="button"
                onClick={() => openItem(item)}
                className="group relative aspect-square overflow-hidden rounded-2xl border border-slate-200/80 bg-slate-100 text-left shadow-sm transition hover:border-indigo-400 dark:border-slate-800 dark:bg-slate-800"
              >
                {item.thumbnailB64 ? (
                  <img
                    src={`data:image/jpeg;base64,${item.thumbnailB64}`}
                    alt={item.name}
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-slate-400">
                    {isVideo ? <Video className="h-7 w-7" /> : <Image className="h-7 w-7" />}
                  </div>
                )}

                {isVideo && (
                  <span className="absolute right-2 top-2 rounded-full bg-slate-950/75 px-2 py-0.5 text-[10px] font-semibold text-white">
                    Video
                  </span>
                )}

                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/80 via-slate-950/35 to-transparent p-2">
                  <p className="truncate text-[11px] font-medium text-white">{item.name}</p>
                  <p className="text-[10px] text-slate-300">{formatBytes(item.sizeBytes)}</p>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Full-Resolution Lightbox Modal */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
          onClick={() => {
            setSelectedItem(null);
            setFullMediaUrl('');
            setFetchingFull(false);
          }}
        >
          <div
            className="w-full max-w-3xl overflow-hidden rounded-3xl border border-slate-700 bg-slate-900 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3 text-white">
              <div className="min-w-0">
                <p className="truncate text-sm font-bold">{selectedItem.name}</p>
                <p className="text-[11px] text-slate-400">
                  {formatBytes(selectedItem.sizeBytes)} · {formatTimestamp(selectedItem.dateTaken)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {fullMediaUrl && (
                  <a
                    href={fullMediaUrl}
                    download={selectedItem.name}
                    className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Download</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setSelectedItem(null);
                    setFullMediaUrl('');
                    setFetchingFull(false);
                  }}
                  className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            <div className="relative flex min-h-[340px] max-h-[75vh] items-center justify-center bg-black">
              {fullMediaUrl ? (
                selectedItem.mediaType === 'video' ? (
                  <video src={fullMediaUrl} controls autoPlay className="max-h-[75vh] w-full" />
                ) : (
                  <img src={fullMediaUrl} alt={selectedItem.name} className="max-h-[75vh] w-auto object-contain" />
                )
              ) : (
                <div className="flex flex-col items-center gap-3 p-8 text-center text-white">
                  {selectedItem.thumbnailB64 && (
                    <img
                      src={`data:image/jpeg;base64,${selectedItem.thumbnailB64}`}
                      alt={selectedItem.name}
                      className="max-h-52 rounded-xl opacity-60"
                    />
                  )}
                  {fetchingFull ? (
                    <div className="inline-flex items-center gap-2 text-xs text-slate-300">
                      <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
                      <span>Fetching full resolution from S23 FE…</span>
                    </div>
                  ) : (
                    <span className="text-xs text-slate-400">Preview thumbnail</span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
