import { useState, useEffect, useRef, useCallback } from "react";
import { mediaUrl, originalMediaUrl, enhanceFile, fetchLayers, setLayerShow, layerImageUrl, keepLayer,
  discardLayer, deleteLayer, fetchFeatureFlags, fetchDeblurModel, rotateFile } from "../api";

const STRENGTHS = [["light", "Light"], ["medium", "Medium"], ["strong", "Strong"]];
const DEBLUR = ["deblur", "AI deblur"];
const label = (s) => ([...STRENGTHS, DEBLUR].find(([k]) => k === s) || [s, s])[1];
const IMG_STYLE = { maxHeight: "72vh", maxWidth: "80vw", display: "block" };
const PLAIN_STYLE = { maxHeight: "80vh", maxWidth: "90vw" }; // the viewer's size before
// labels of a rotation (net clockwise turn against the original) and of any version.
const rotLabel = (r) => ({ 90: "↻ Rotated 90° right", 180: "↻ Rotated 180°", 270: "↺ Rotated 90° left" }[r] || "Rotated");
const verLabel = (l) => (l.strength === "rotate" ? rotLabel(l.rotation) : `✨ Enhanced (${label(l.strength)})`);
const shortLabel = (l) => (l.strength === "rotate" ? rotLabel(l.rotation).slice(2) : label(l.strength));

// Short method chips (full name in the tooltip), so the bar stays one short row.
const CHIPS = { light: "L", medium: "M", strong: "S", deblur: "AI" };

// Rotate compass. A click (or Enter) turns 90° right; dragging the needle points it to the nearest quarter
// turn (0, 90, 180, 270). Pointer events, so a mouse and a finger work the same.
function Compass({ turn, onTurn, disabled }) {
  const ref = useRef(null);
  const drag = useRef(null);
  const angleAt = (e) => {
    const r = ref.current.getBoundingClientRect();
    const a = (Math.atan2(e.clientX - (r.left + r.width / 2), -(e.clientY - (r.top + r.height / 2))) * 180) / Math.PI;
    return (a + 360) % 360;
  };
  return (
    <div ref={ref} className={"layer-compass" + (disabled ? " off" : "")} role="button" tabIndex={0}
      aria-label={`Rotate, now ${turn}°: click to turn 90° right, drag the needle to point it`}
      title="Rotate: click = 90° right, drag the needle = point it. The original is never changed."
      onKeyDown={(e) => { if (!disabled && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onTurn((turn + 90) % 360); } }}
      onPointerDown={(e) => { if (disabled) return; drag.current = { x: e.clientX, y: e.clientY, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 8) return;
        d.moved = true;
        onTurn((Math.round(angleAt(e) / 90) % 4) * 90);
      }}
      onPointerUp={() => { const d = drag.current; drag.current = null; if (d && !d.moved) onTurn((turn + 90) % 360); }}>
      <span className="layer-compass-n">N</span>
      <span className="layer-compass-needle" style={{ transform: `rotate(${turn}deg)` }} />
      <span className="layer-compass-deg">{turn}°</span>
    </div>
  );
}

// the picture turned by `turn` degrees (preview); the box is sized to the turned picture so it never
// overlaps the bar. turn 0 = an ordinary <img>.
function RotatedImg({ src, turn }) {
  const [dim, setDim] = useState(null);
  const side = turn === 90 || turn === 270;
  let box = null, img = { ...IMG_STYLE };
  if (turn && dim) {
    const vw = side ? dim.h : dim.w, vh = side ? dim.w : dim.h;
    const s = Math.min((window.innerWidth * 0.8) / vw, (window.innerHeight * 0.72) / vh, 1);
    box = { width: vw * s, height: vh * s, display: "flex", alignItems: "center", justifyContent: "center" };
    img = { width: dim.w * s, height: dim.h * s, maxWidth: "none", maxHeight: "none", display: "block",
      transform: `rotate(${turn}deg)`, flex: "none" };
  }
  const el = <img src={src} alt="" style={img} className={turn ? "layer-rotating" : undefined}
    onLoad={(e) => setDim({ w: e.target.naturalWidth, h: e.target.naturalHeight })} />;
  return box ? <div className="layer-rotate-box" style={box}>{el}</div> : el;
}

// Drag the handle (or ← →) to see the left picture over the right one.
function CompareSlider({ left, right, leftLabel, rightLabel }) {
  const [pos, setPos] = useState(50);
  const box = useRef(null);
  const drag = useRef(false);
  const move = (e) => {
    const r = box.current.getBoundingClientRect();
    setPos(Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)));
  };
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); setPos((p) => Math.max(0, p - 5)); }
      if (e.key === "ArrowRight") { e.preventDefault(); setPos((p) => Math.min(100, p + 5)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="layer-compare" ref={box}
      onPointerDown={(e) => { drag.current = true; e.currentTarget.setPointerCapture(e.pointerId); move(e); }}
      onPointerMove={(e) => { if (drag.current) move(e); }}
      onPointerUp={() => { drag.current = false; }}>
      <img src={right} alt="" style={IMG_STYLE} draggable={false} />
      <div className="layer-compare-top" style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}>
        <img src={left} alt="" draggable={false} />
      </div>
      <div className="layer-compare-bar" style={{ left: `${pos}%` }} />
      <div className="layer-compare-knob" style={{ left: `${pos}%` }}>‹ ›</div>
      <span className="layer-label layer-label-left">{leftLabel}</span>
      <span className="layer-label layer-label-right">{rightLabel}</span>
    </div>
  );
}

export default function LayerViewer({ item, blurFinderEnabled, onLayersChanged }) {
  const [info, setInfo] = useState(null);       // {show_enhanced, layers: [{id, strength}] newest first}
  const [idx, setIdx] = useState(0);            // 0..layers.length (last = Original)
  const [candidate, setCandidate] = useState(null); // {layer_id, strength, base_layer_id}
  const [strength, setStrength] = useState("medium");
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [aiDeblur, setAiDeblur] = useState(false); // switch on and model downloaded
  const [turn, setTurn] = useState(0); // preview turn (clockwise degrees) not yet kept
  const [tools, setTools] = useState(false); // the 🛠 tools row is open
  const methods = aiDeblur ? [...STRENGTHS, DEBLUR] : STRENGTHS;

  useEffect(() => {
    if (!blurFinderEnabled) return;
    fetchFeatureFlags()
      .then((f) => (f?.ai_deblur?.enabled ? fetchDeblurModel().then((m) => setAiDeblur(!!m.present)) : setAiDeblur(false)))
      .catch(() => setAiDeblur(false));
  }, [blurFinderEnabled]);

  const reload = useCallback(async (keepIdx) => {
    try {
      const r = await fetchLayers(item.id);
      setInfo(r);
      if (!keepIdx) setIdx(0);
      onLayersChanged?.(item.id, { layer_count: r.layers.length, shown_layer_id: r.shown_layer_id });
      return r;
    } catch { setInfo({ layers: [], show_enhanced: true }); return null; }
  }, [item.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setInfo(null); setIdx(0); setCandidate(null); setCompare(false); setMessage(null); setConfirmDelete(false);
    setTurn(0); setTools(false);
    // Only photos the Gallery marked as layered need the extra request; others may still have versions
    // when opened from another tab, so ask unless the Gallery said 0.
    if (item.layer_count === 0) setInfo({ layers: [], show_enhanced: true });
    else reload();
  }, [item.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const layers = info?.layers || [];
  const n = layers.length;
  const onOriginal = idx >= n;
  const current = onOriginal ? null : layers[idx];
  const srcOf = (layer) => (layer ? layerImageUrl(layer.id) : originalMediaUrl(item.id));
  const step = useCallback((d) => { setTurn(0); setIdx((i) => Math.max(0, Math.min(n, i + d))); }, [n]); // a new picture starts unturned

  // ← → step through the versions (the slider handles them itself while it is open).
  useEffect(() => {
    if (!n || compare || candidate) return undefined;
    const onKey = (e) => {
      if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
      if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [n, compare, candidate, step]);

  const makeCandidate = async (s) => {
    setBusy(true); setMessage(null);
    setStrength(s); // before the call, so the busy label names the method
    try {
      const r = await enhanceFile(item.id, s);
      setCandidate(r);
    } catch (e) { setMessage(e.message); } finally { setBusy(false); }
  };
  const decide = async (keepIt) => {
    setBusy(true);
    try {
      if (keepIt) {
        await keepLayer(candidate.layer_id);
        setCandidate(null);
        await reload();
        // No message: the label of the newest version shows what was kept.
      } else {
        await discardLayer(candidate.layer_id);
        setCandidate(null);
        setMessage("Discarded. Nothing was added.");
      }
    } catch (e) { setMessage(e.message); } finally { setBusy(false); }
  };
  const removeCurrent = async () => {
    setConfirmDelete(false); setBusy(true);
    try {
      await deleteLayer(current.id);
      await reload();
      setMessage("That enhanced version was moved to the Bin (restorable for 30 days).");
    } catch (e) { setMessage(e.message); } finally { setBusy(false); }
  };
  const changeShow = async (enhanced) => {
    try { await setLayerShow(item.id, enhanced); await reload(true); } catch (e) { setMessage(e.message); }
  };

  if (!info) return <img src={mediaUrl(item.id)} alt="" style={PLAIN_STYLE} />;

  // Rotate. Presses only turn the preview; Keep writes one version from the picture on screen.
  const keepTurn = async () => {
    setBusy(true); setMessage(null);
    try {
      const base = n ? (current ? current.id : "original") : undefined;
      const r = await rotateFile(item.id, turn, base);
      await keepLayer(r.layer_id);
      setTurn(0);
      await reload();
    } catch (e) { setMessage(e.message); } finally { setBusy(false); }
  };
  const rotateControls = !compare && <Compass turn={turn} onTurn={setTurn} disabled={busy} />;
  // A turned preview always shows Keep / Discard, also with the tools row closed.
  const turnDecision = turn !== 0 && (
    <>
      <button className="layer-keep" disabled={busy} onClick={keepTurn}>{busy ? "Rotating…" : "✓ Keep"}</button>
      <button disabled={busy} onClick={() => setTurn(0)}>✕ Discard</button>
    </>
  );
  // One 🛠 button opens the tools (Rotate, Enhance, Show, Compare, Delete); closed by default.
  const toolsButton = (
    <button className={"layer-tools-btn" + (tools ? " on" : "")} aria-label="Edit tools" aria-expanded={tools}
      title="Edit: rotate, enhance, show, compare, delete" onClick={() => setTools((t) => !t)}>🛠</button>
  );
  const chipRow = (cur, pick) => (
    <span className="layer-seg layer-chips" title="Light / Medium / Strong sharpening, AI deblur">
      {methods.map(([k, t]) => (  /* AI deblur when available */
        <button key={k} className={k === cur ? "on" : ""} disabled={busy} title={t} aria-label={t}
          onClick={() => pick(k)}>{CHIPS[k] || t}</button>
      ))}
    </span>
  );

  // A new version waiting for Keep / Discard.
  if (candidate) {
    const base = candidate.base_layer_id ? layers.find((l) => l.id === candidate.base_layer_id) : null;
    return (
      <div className="layer-viewer">
        <CompareSlider key={candidate.layer_id} left={srcOf(base)} right={layerImageUrl(candidate.layer_id)}
          leftLabel={base ? `Current (${shortLabel(base)})` : "Original"}
          rightLabel={`New (${label(candidate.strength)})`} />
        <div className="layer-bar">
          {busy && <span className="layer-hint">{strength === "deblur" ? "AI deblur… (about a minute)" : "Sharpening…"}</span>}
          {chipRow(candidate.strength, makeCandidate)}
          <button className="layer-keep" disabled={busy} onClick={() => decide(true)}>✓ Keep</button>
          <button disabled={busy} onClick={() => decide(false)}>✕ Discard</button>
        </div>
      </div>
    );
  }

  const sharpenControls = blurFinderEnabled && (
    <>
      {chipRow(strength, setStrength)}
      <button disabled={busy} onClick={() => makeCandidate(strength)}
        title={n ? "Make a new version from the newest enhanced version" : "Make a sharpened version to check. The original is not changed."}>
        {busy ? (strength === "deblur" ? "AI deblur… (about a minute)" : "Sharpening…")
          : n ? "✨ Enhance" : "✨ Sharpen"}
      </button>
    </>
  );

  // No versions: the photo, with Rotate always and Sharpen when Blur finder is on.
  if (!n) {
    return (
      <div className="layer-viewer">
        <RotatedImg src={mediaUrl(item.id)} turn={turn} />
        <div className="layer-bar">{toolsButton}{turnDecision}
          {tools && rotateControls}{tools && turn === 0 && sharpenControls}
          {message && <span className="layer-hint">{message}</span>}</div>
      </div>
    );
  }

  const tag = onOriginal ? "Original" : `${verLabel(current)}${idx === 0 ? " · newest" : ""}`;
  return (
    <div className="layer-viewer">
      {compare ? (
        <CompareSlider left={originalMediaUrl(item.id)} right={srcOf(current || layers[0])}
          leftLabel="Original" rightLabel={shortLabel(current || layers[0])} />
      ) : (
        <div className="layer-flip">
          <button className="layer-arrow" disabled={idx === 0} onClick={() => step(-1)} title="Newer version (←)">‹</button>
          <div className="layer-frame">
            <RotatedImg key={idx} src={srcOf(current)} turn={turn} />{/* preview turn */}
            <span className={"layer-label layer-label-left" + (onOriginal ? "" : " layer-label-enh")}>{tag}</span>
            <span className="layer-dots">{idx + 1} / {n + 1}</span>
          </div>
          <button className="layer-arrow" disabled={onOriginal} onClick={() => step(1)} title="Older version / original (→)">›</button>
        </div>
      )}
      <div className="layer-bar">
        {toolsButton}{turnDecision}
        {compare && <button onClick={() => setCompare(false)}>◫ Back</button>}
        {tools && <>
          {rotateControls}
          {turn === 0 && sharpenControls}
          <span className="layer-seg" title="Which picture the tile, slideshow and memories use">
            <button className={info.show_enhanced ? "on" : ""} onClick={() => changeShow(true)}>Show: Newest</button>
            <button className={info.show_enhanced ? "" : "on"} onClick={() => changeShow(false)}>Original</button>
          </span>
          {!compare && <button onClick={() => setCompare(true)} title="Compare with the original">⇆</button>}
          {!onOriginal && !compare && (
            <button className="layer-delete" disabled={busy || turn !== 0} onClick={() => setConfirmDelete(true)}
              title="Delete this version" aria-label="Delete this version">🗑</button>
          )}
        </>}
        {message && <span className="layer-hint">{message}</span>}
      </div>
      {confirmDelete && (
        <div className="layer-confirm">
          <span>Delete this version? It goes to the Bin (restorable for 30 days). The original photo, its
            faces, names and place stay as they are.</span>
          <button onClick={() => setConfirmDelete(false)}>Cancel</button>
          <button className="layer-delete" onClick={removeCurrent}>Delete version</button>
        </div>
      )}
    </div>
  );
}
