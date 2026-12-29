import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Video, X, Download, Loader2, Trash2, Pencil, Check } from 'lucide-react';
import { apiRequest, getApiBase, getToken } from '../api';
import { formatTimestamp } from '../utils/formatters';

const PAGE_SIZE = 40;

function formatBytes(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function GalleryTab({ device, lastEvent, sendWsMessage, wsConnected, refreshTick }) {
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [allTotal, setAllTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null); // { ok: boolean, message: string }
  const [filterType, setFilterType] = useState('ALL');
  const [selectedItem, setSelectedItem] = useState(null);
  const [fullMediaUrl, setFullMediaUrl] = useState('');
  const [fetchingFull, setFetchingFull] = useState(false);

  // Edit / Rename modal state
  const [editingItem, setEditingItem] = useState(null);
  const [editName, setEditName] = useState('');
  const [editCaption, setEditCaption] = useState('');
  const [renameOnDevice, setRenameOnDevice] = useState(true);
  const [savingEdit, setSavingEdit] = useState(false);
  const [deletingId, setDeletingId] = useState(null);

  const pendingDownloadRef = useRef(null);
  const toastTimerRef = useRef(null);

  function showToast(ok, message) {
    if (!message) return;
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ ok, message });
    toastTimerRef.current = setTimeout(() => setToast(null), 5000);
  }

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const fetchGallery = useCallback(
    async ({ offset = 0, append = false } = {}) => {
      if (!device?.id) return;
      if (append) setLoadingMore(true);
      try {
        const params = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (filterType === 'image' || filterType === 'video') {
          params.set('type', filterType);
        }
        const data = await apiRequest(
          `/api/devices/${encodeURIComponent(device.id)}/gallery?${params.toString()}`
        );
        const rows = data.items || [];
        setItems((prev) => {
          if (!append) return rows;
          const seen = new Set(prev.map((it) => it.mediaId));
          return [...prev, ...rows.filter((it) => !seen.has(it.mediaId))];
        });
        setTotal(Number(data.total ?? rows.length));
        setAllTotal(Number(data.allTotal ?? data.total ?? rows.length));
        setHasMore(Boolean(data.hasMore));
      } catch (err) {
        setError(err?.message || 'Unable to load gallery metadata.');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [device?.id, filterType]
  );

  useEffect(() => {
    setLoading(true);
    setError('');
    fetchGallery({ offset: 0, append: false });
  }, [fetchGallery, refreshTick]);

  function triggerDownload(url, fileName) {
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || 'media';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  useEffect(() => {
    if (!lastEvent || lastEvent.deviceId !== device?.id) return;
    if (lastEvent.type === 'gallery_updated') {
      if (lastEvent.item?.mediaId) {
        const updated = lastEvent.item;
        setItems((prev) =>
          prev.map((it) => (it.mediaId === updated.mediaId ? { ...it, ...updated } : it))
        );
        setSelectedItem((prev) =>
          prev && prev.mediaId === updated.mediaId ? { ...prev, ...updated } : prev
        );
      } else {
        if (Number.isFinite(lastEvent.total)) {
          const nextTotal = Number(lastEvent.total);
          setAllTotal(nextTotal);
          if (filterType === 'ALL') {
            setTotal(nextTotal);
            setHasMore((prev) => prev || items.length < nextTotal);
          }
        }
        // Only auto-reload page 1 while user hasn't scrolled deep into Load More pages
        if (items.length <= PAGE_SIZE) {
          fetchGallery({ offset: 0, append: false });
        }
      }
    } else if (lastEvent.type === 'gallery_deleted' && lastEvent.mediaId) {
      const removedId = lastEvent.mediaId;
      setItems((prev) => {
        const exists = prev.some((it) => it.mediaId === removedId);
        if (exists) {
          setTotal((t) => Math.max(0, t - 1));
          setAllTotal((t) => Math.max(0, t - 1));
        }
        return prev.filter((it) => it.mediaId !== removedId);
      });
      setSelectedItem((prev) => {
        if (prev && prev.mediaId === removedId) {
          setFullMediaUrl('');
          setFetchingFull(false);
          return null;
        }
        return prev;
      });
    } else if (lastEvent.type === 'media_action_result') {
      showToast(
        Boolean(lastEvent.ok),
        lastEvent.message || (lastEvent.ok ? 'Done on S23 FE.' : 'Action failed on S23 FE.')
      );
    } else if (
      lastEvent.type === 'media_ready' &&
      selectedItem &&
      lastEvent.mediaId === selectedItem.mediaId
    ) {
      const token = getToken();
      const url = `${getApiBase()}/api/devices/${encodeURIComponent(device.id)}/gallery/${encodeURIComponent(selectedItem.mediaId)}/full?token=${encodeURIComponent(token)}&t=${Date.now()}`;
      setFullMediaUrl(url);
      setFetchingFull(false);
      if (pendingDownloadRef.current === selectedItem.mediaId) {
        pendingDownloadRef.current = null;
        triggerDownload(url, selectedItem.name);
      }
    }
  }, [lastEvent, device?.id, selectedItem, filterType, items.length, fetchGallery]);

  function openItem(item) {
    setSelectedItem(item);
    setFullMediaUrl('');
    setError('');
    pendingDownloadRef.current = null;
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

  function handleDownloadClick(e) {
    e?.stopPropagation();
    if (!selectedItem) return;
    if (fullMediaUrl) {
      triggerDownload(fullMediaUrl, selectedItem.name);
      return;
    }
    if (!wsConnected) {
      showToast(false, 'Phone is offline — cannot download full resolution right now.');
      return;
    }
    pendingDownloadRef.current = selectedItem.mediaId;
    setFetchingFull(true);
    sendWsMessage({
      type: 'command',
      deviceId: device.id,
      action: 'fetch_media',
      mediaId: selectedItem.mediaId,
      mediaType: selectedItem.mediaType,
    });
    showToast(true, 'Fetching full resolution to download…');
  }

  function openEditModal(item, e) {
    e?.stopPropagation();
    setEditingItem(item);
    setEditName(item.name || '');
    setEditCaption(item.caption || '');
    setRenameOnDevice(true);
  }

  async function handleSaveEdit(e) {
    e.preventDefault();
    if (!editingItem || !device?.id) return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      showToast(false, 'File name cannot be empty.');
      return;
    }
    setSavingEdit(true);
    try {
      const data = await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/gallery/${encodeURIComponent(editingItem.mediaId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            name: trimmedName,
            caption: editCaption.trim(),
            renameOnDevice,
          }),
        }
      );
      if (data?.item) {
        setItems((prev) =>
          prev.map((it) => (it.mediaId === data.item.mediaId ? { ...it, ...data.item } : it))
        );
        setSelectedItem((prev) =>
          prev && prev.mediaId === data.item.mediaId ? { ...prev, ...data.item } : prev
        );
      }
      showToast(
        true,
        renameOnDevice && trimmedName !== editingItem.name
          ? 'Saved — renaming file on S23 FE…'
          : 'Updated name & caption.'
      );
      setEditingItem(null);
    } catch (err) {
      showToast(false, err?.message || 'Failed to update media item.');
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleDelete(item, e) {
    e?.stopPropagation();
    if (!item || !device?.id) return;
    const confirmed = window.confirm(
      `Delete "${item.name}" from both the server and S23 FE storage?`
    );
    if (!confirmed) return;

    setDeletingId(item.mediaId);
    try {
      await apiRequest(
        `/api/devices/${encodeURIComponent(device.id)}/gallery/${encodeURIComponent(item.mediaId)}`,
        { method: 'DELETE' }
      );
      setItems((prev) => prev.filter((it) => it.mediaId !== item.mediaId));
      setTotal((t) => Math.max(0, t - 1));
      setAllTotal((t) => Math.max(0, t - 1));
      if (selectedItem?.mediaId === item.mediaId) {
        setSelectedItem(null);
        setFullMediaUrl('');
        setFetchingFull(false);
      }
      showToast(true, `Deleted "${item.name}" — removing from S23 FE…`);
    } catch (err) {
      showToast(false, err?.message || 'Failed to delete media item.');
    } finally {
      setDeletingId(null);
    }
  }

  const remaining = Math.max(0, total - items.length);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-3xl border border-slate-200/80 bg-white p-4 shadow-soft dark:border-slate-800 dark:bg-slate-900 sm:p-5">
        <div className="flex gap-1.5">
          {[
            { id: 'ALL', label: `All (${allTotal.toLocaleString()})` },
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
          {!loading && total > 0 ? (
            <>
              Showing{' '}
              <strong className="text-slate-600 dark:text-slate-300">
                {items.length.toLocaleString()}
              </strong>{' '}
              of{' '}
              <strong className="text-slate-600 dark:text-slate-300">
                {total.toLocaleString()}
              </strong>
            </>
          ) : (
            'Tap any item for full resolution, Rename & Delete'
          )}
        </span>
      </div>

      {toast && (
        <div
          className={`flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-sm ${
            toast.ok
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200'
              : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200'
          }`}
        >
          <span>{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="rounded-lg p-1 opacity-70 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-3xl border border-slate-200/80 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <Image className="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600" />
          <h3 className="mt-3 text-base font-bold text-slate-900 dark:text-white">
            No gallery items synced yet
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Grant <strong>Photos &amp; Videos Access</strong> in KidMonitor v6.4 on the S23 FE and tap <strong>Sync All Now</strong>.
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {items.map((item) => {
              const isVideo = item.mediaType === 'video';
              const isDeleting = deletingId === item.mediaId;
              return (
                <div
                  key={item.mediaId}
                  role="button"
                  tabIndex={0}
                  onClick={() => openItem(item)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openItem(item);
                    }
                  }}
                  className="group relative aspect-square cursor-pointer overflow-hidden rounded-2xl border border-slate-200/80 bg-slate-100 text-left shadow-sm transition hover:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:border-slate-800 dark:bg-slate-800"
                >
                  {item.thumbnailB64 ? (
                    <img
                      src={`data:image/jpeg;base64,${item.thumbnailB64}`}
                      alt={item.name}
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-400">
                      {isVideo ? <Video className="h-7 w-7" /> : <Image className="h-7 w-7" />}
                    </div>
                  )}

                  {/* Quick Edit & Delete buttons */}
                  <div className="absolute left-2 top-2 flex items-center gap-1 opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100">
                    <button
                      type="button"
                      title="Rename / Edit Caption"
                      onClick={(e) => openEditModal(item, e)}
                      className="rounded-lg bg-slate-950/75 p-1.5 text-white backdrop-blur-sm transition hover:bg-indigo-600"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Delete from Server & Phone"
                      disabled={isDeleting}
                      onClick={(e) => handleDelete(item, e)}
                      className="rounded-lg bg-slate-950/75 p-1.5 text-white backdrop-blur-sm transition hover:bg-rose-600 disabled:opacity-50"
                    >
                      {isDeleting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>

                  {isVideo && (
                    <span className="absolute right-2 top-2 rounded-full bg-slate-950/75 px-2 py-0.5 text-[10px] font-semibold text-white">
                      Video
                    </span>
                  )}

                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/85 via-slate-950/45 to-transparent p-2">
                    <p className="truncate text-[11px] font-medium text-white">{item.name}</p>
                    {item.caption && (
                      <p className="truncate text-[10px] text-indigo-200">{item.caption}</p>
                    )}
                    <p className="text-[10px] text-slate-300">{formatBytes(item.sizeBytes)}</p>
                  </div>
                </div>
              );
            })}
          </div>

          {hasMore && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => fetchGallery({ offset: items.length, append: true })}
                className="inline-flex items-center gap-2 rounded-2xl bg-indigo-600 px-6 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-60"
              >
                {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Load More ({remaining.toLocaleString()} remaining)</span>
              </button>
            </div>
          )}
        </>
      )}

      {/* Full-Resolution Lightbox Modal */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
          onClick={() => {
            setSelectedItem(null);
            setFullMediaUrl('');
            setFetchingFull(false);
            pendingDownloadRef.current = null;
          }}
        >
          <div
            className="w-full max-w-3xl overflow-hidden rounded-3xl border border-slate-700 bg-slate-900 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-3 text-white">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-bold">{selectedItem.name}</p>
                {selectedItem.caption && (
                  <p className="truncate text-xs text-indigo-300">{selectedItem.caption}</p>
                )}
                <p className="text-[11px] text-slate-400">
                  {formatBytes(selectedItem.sizeBytes)} · {formatTimestamp(selectedItem.dateTaken)}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={(e) => openEditModal(selectedItem, e)}
                  className="inline-flex items-center gap-1 rounded-xl bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-700"
                >
                  <Pencil className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Edit</span>
                </button>
                <button
                  type="button"
                  onClick={(e) => handleDelete(selectedItem, e)}
                  disabled={deletingId === selectedItem.mediaId}
                  className="inline-flex items-center gap-1 rounded-xl bg-rose-600/90 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-600 disabled:opacity-60"
                >
                  {deletingId === selectedItem.mediaId ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">Delete</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadClick}
                  className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedItem(null);
                    setFullMediaUrl('');
                    setFetchingFull(false);
                    pendingDownloadRef.current = null;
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
                  <img
                    src={fullMediaUrl}
                    alt={selectedItem.name}
                    className="max-h-[75vh] w-auto object-contain"
                  />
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

      {/* Rename / Edit Caption Modal */}
      {editingItem && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm"
          onClick={() => setEditingItem(null)}
        >
          <form
            onSubmit={handleSaveEdit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-4 rounded-3xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Rename / Edit Caption
              </h3>
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                File Name
              </label>
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                required
                className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Caption / Note (optional)
              </label>
              <input
                type="text"
                value={editCaption}
                onChange={(e) => setEditCaption(e.target.value)}
                placeholder="e.g. School trip photo"
                className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={renameOnDevice}
                onChange={(e) => setRenameOnDevice(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
              />
              <span>Also rename file on S23 FE storage</span>
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {savingEdit ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                <span>Save Changes</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
