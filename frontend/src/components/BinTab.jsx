import { useState, useEffect } from "react";
import { fetchBin, restoreFromBin, purgeFromBin, emptyBin, thumbnailUrl } from "../api";

export default function BinTab({ onBack }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busyIds, setBusyIds] = useState({});

  const load = () => {
    setLoading(true);
    fetchBin()
      .then((data) => { setItems(data); setError(null); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const setBusy = (id, val) => setBusyIds((s) => ({ ...s, [id]: val }));

  const handleRestore = async (id) => {
    setBusy(id, true);
    try {
      await restoreFromBin(id);
      setItems((prev) => prev.filter((i) => i.id !== id));
    } catch (e) {
      window.alert("Failed to restore: " + e.message);
    } finally {
      setBusy(id, false);
    }
  };

  const handlePurgeOne = async (id) => {
    if (!window.confirm("Permanently delete this file? This cannot be undone.")) return;
    setBusy(id, true);
    try {
      const r = await purgeFromBin(id);
      if (!r.ok) throw new Error(`purge failed: ${r.status}`);
      setItems((prev) => prev.filter((i) => i.id !== id));
    } catch (e) {
      window.alert("Failed to permanently delete: " + e.message);
      setBusy(id, false);
    }
  };

  const handleEmptyBin = async () => {
    if (!window.confirm(`Permanently delete all ${items.length} file(s) in the bin? This cannot be undone.`)) return;
    try {
      const r = await emptyBin();
      if (!r.ok) throw new Error(`empty bin failed: ${r.status}`);
      setItems([]);
    } catch (e) {
      window.alert("Failed to empty the bin: " + e.message);
    }
  };

  return (
    <div className="bin-page">
      <div className="bin-header">
        <button className="bin-back-btn" onClick={onBack}>← Back to Gallery</button>
        <h2>Bin</h2>
      </div>
      <p className="config-hint">
        Files deleted from Gallery or purged from Duplicates land here first, not gone immediately —
        restore one if it was a mistake, or permanently remove it yourself. Anything left untouched is
        automatically removed after 30 days.
      </p>

      {loading && <p className="config-hint">Loading bin…</p>}
      {error && <p className="config-status-error">Couldn't load the bin: {error}</p>}
      {!loading && !error && items.length === 0 && <p className="config-hint">The bin is empty.</p>}

      {!loading && !error && items.length > 0 && (
        <div className="bin-content">
          <button className="bin-empty-btn" onClick={handleEmptyBin}>
            Empty Bin ({items.length})
          </button>
          <div className="bin-list">
            {items.map((item) => (
              <div key={item.id} className="bin-row">
                <img
                  src={thumbnailUrl(item.id)}
                  alt=""
                  className="bin-thumb"
                  onError={(e) => { e.target.style.visibility = "hidden"; }}
                />
                <div className="bin-info">
                  <span className="bin-filename">{item.filename}</span>
                  <span className="config-hint">
                    {item.days_remaining > 0
                      ? `Auto-removed in ${item.days_remaining} day${item.days_remaining === 1 ? "" : "s"}`
                      : "Due to be auto-removed soon"}
                  </span>
                </div>
                <div className="bin-actions">
                  <button disabled={busyIds[item.id]} onClick={() => handleRestore(item.id)}>Restore</button>
                  <button disabled={busyIds[item.id]} className="bin-delete-btn" onClick={() => handlePurgeOne(item.id)}>
                    Delete Forever
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
