import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Droplets,
  Flame,
  Lock,
  RotateCcw,
  Send,
  Undo2,
  X,
} from 'lucide-react';

interface MediaEditorModalProps {
  file: File;
  initialViewOnce?: boolean;
  onSend: (result: {
    blob: Blob;
    width: number;
    height: number;
    caption: string;
    viewOnce: boolean;
  }) => Promise<void>;
  onClose: () => void;
}

const MAX_DIM = 1600;

export const MediaEditorModal: React.FC<MediaEditorModalProps> = ({
  file,
  initialViewOnce = false,
  onSend,
  onClose,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const originalImageDataRef = useRef<ImageData | null>(null);
  const undoStackRef = useRef<ImageData[]>([]);
  const drawingRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [dims, setDims] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [brushSize, setBrushSize] = useState(26);
  const [blurMode, setBlurMode] = useState(true);
  const [canUndo, setCanUndo] = useState(false);
  const [caption, setCaption] = useState('');
  const [viewOnce, setViewOnce] = useState(initialViewOnce);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (cancelled) return;
      const canvas = canvasRef.current;
      if (!canvas) return;

      const scale = Math.min(1, MAX_DIM / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      canvas.width = w;
      canvas.height = h;
      setDims({ width: w, height: h });

      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, w, h);
      const snap = ctx.getImageData(0, 0, w, h);
      originalImageDataRef.current = snap;
      undoStackRef.current = [];
      setCanUndo(false);
      setReady(true);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
    return () => {
      cancelled = true;
    };
  }, [file]);

  const pixelateAt = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const cx = Math.round((clientX - rect.left) * scaleX);
    const cy = Math.round((clientY - rect.top) * scaleY);
    const r = Math.max(8, Math.round((brushSize * (scaleX + scaleY)) / 2));

    const x0 = Math.max(0, cx - r);
    const y0 = Math.max(0, cy - r);
    const x1 = Math.min(canvas.width, cx + r);
    const y1 = Math.min(canvas.height, cy + r);
    const bw = x1 - x0;
    const bh = y1 - y0;
    if (bw <= 0 || bh <= 0) return;

    const block = Math.max(8, Math.round(r / 2.2));
    const imgData = ctx.getImageData(x0, y0, bw, bh);
    const data = imgData.data;

    for (let py = 0; py < bh; py += block) {
      for (let px = 0; px < bw; px += block) {
        const dx = x0 + px + block / 2 - cx;
        const dy = y0 + py + block / 2 - cy;
        if (dx * dx + dy * dy > r * r) continue;

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let count = 0;
        const maxY = Math.min(bh, py + block);
        const maxX = Math.min(bw, px + block);
        for (let yy = py; yy < maxY; yy++) {
          for (let xx = px; xx < maxX; xx++) {
            const idx = (yy * bw + xx) * 4;
            rSum += data[idx];
            gSum += data[idx + 1];
            bSum += data[idx + 2];
            count += 1;
          }
        }
        if (count === 0) continue;
        const ar = Math.round(rSum / count);
        const ag = Math.round(gSum / count);
        const ab = Math.round(bSum / count);
        for (let yy = py; yy < maxY; yy++) {
          for (let xx = px; xx < maxX; xx++) {
            const idx = (yy * bw + xx) * 4;
            data[idx] = ar;
            data[idx + 1] = ag;
            data[idx + 2] = ab;
          }
        }
      }
    }
    ctx.putImageData(imgData, x0, y0);
  };

  const pushUndoSnapshot = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    undoStackRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    if (undoStackRef.current.length > 15) undoStackRef.current.shift();
    setCanUndo(true);
  };

  const handleUndo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    const prev = undoStackRef.current.pop();
    if (!canvas || !ctx || !prev) return;
    ctx.putImageData(prev, 0, 0);
    setCanUndo(undoStackRef.current.length > 0);
  };

  const handleReset = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    const orig = originalImageDataRef.current;
    if (!canvas || !ctx || !orig) return;
    ctx.putImageData(orig, 0, 0);
    undoStackRef.current = [];
    setCanUndo(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas || !ready || sending) return;
    setSending(true);
    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Failed to export image'))),
          'image/webp',
          0.9
        );
      });
      await onSend({
        blob,
        width: dims.width || canvas.width,
        height: dims.height || canvas.height,
        caption: caption.trim(),
        viewOnce,
      });
      onClose();
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[75] bg-black/80 backdrop-blur-md flex items-center justify-center p-3 sm:p-5"
    >
      <motion.div
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="w-full max-w-lg rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl overflow-hidden flex flex-col max-h-[92dvh]"
      >
        {/* Top Bar */}
        <div className="px-4 py-3 border-b border-[var(--tg-border)] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Lock className="w-4 h-4 text-emerald-500 shrink-0" />
            <span className="text-sm font-bold truncate">Privacy Media Editor</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setBlurMode((v) => !v)}
              className={`px-2.5 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition ${
                blurMode
                  ? 'bg-[var(--tg-accent)] text-white'
                  : 'bg-[var(--tg-surface)] text-[var(--tg-muted)]'
              }`}
              title="Toggle Privacy Blur Brush"
            >
              <Droplets className="w-3.5 h-3.5" /> Blur Brush
            </button>
            <button
              type="button"
              disabled={!canUndo}
              onClick={handleUndo}
              className="p-1.5 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] disabled:opacity-35 cursor-pointer"
              title="Undo blur"
            >
              <Undo2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={!canUndo}
              onClick={handleReset}
              className="p-1.5 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] disabled:opacity-35 cursor-pointer"
              title="Reset image"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-xl hover:bg-[var(--tg-surface)] cursor-pointer"
              aria-label="Cancel"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Canvas Preview Area */}
        <div className="flex-1 min-h-0 bg-black/50 flex flex-col items-center justify-center p-3 overflow-hidden relative">
          <canvas
            ref={canvasRef}
            onPointerDown={(e) => {
              if (!blurMode || !ready) return;
              drawingRef.current = true;
              pushUndoSnapshot();
              e.currentTarget.setPointerCapture(e.pointerId);
              pixelateAt(e.clientX, e.clientY);
            }}
            onPointerMove={(e) => {
              if (!drawingRef.current || !blurMode) return;
              pixelateAt(e.clientX, e.clientY);
            }}
            onPointerUp={() => {
              drawingRef.current = false;
            }}
            onPointerCancel={() => {
              drawingRef.current = false;
            }}
            className={`max-h-[52dvh] max-w-full rounded-xl shadow-xl touch-none ${
              blurMode ? 'cursor-crosshair' : ''
            }`}
          />
          {blurMode && (
            <div className="mt-2.5 flex items-center gap-3 px-3 py-1.5 rounded-full bg-black/60 text-white text-[11px]">
              <span>Draw to blur sensitive details</span>
              <input
                type="range"
                min={12}
                max={54}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="w-20 accent-[var(--tg-accent)] cursor-pointer"
                aria-label="Brush size"
              />
            </div>
          )}
        </div>

        {/* Caption + View-Once + Send */}
        <form
          onSubmit={handleSubmit}
          className="p-3.5 border-t border-[var(--tg-border)] flex items-center gap-2 shrink-0"
        >
          <button
            type="button"
            onClick={() => setViewOnce((v) => !v)}
            className={`p-2.5 rounded-full cursor-pointer transition shrink-0 ${
              viewOnce
                ? 'bg-amber-500 text-black'
                : 'bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-amber-400'
            }`}
            title={viewOnce ? 'View-Once ON (burns 10s after read)' : 'Enable View-Once'}
          >
            <Flame className="w-4 h-4" />
          </button>
          <input
            type="text"
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            placeholder="Add a caption (EXIF auto-stripped)..."
            maxLength={500}
            className="flex-1 min-w-0 px-3.5 py-2.5 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm focus:outline-none focus:border-[var(--tg-accent)]"
          />
          <button
            type="submit"
            disabled={!ready || sending}
            className="px-4 py-2.5 rounded-2xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 transition"
          >
            <Send className="w-3.5 h-3.5" />
            {sending ? 'Encrypting...' : 'Send'}
          </button>
        </form>
      </motion.div>
    </div>
  );
};
