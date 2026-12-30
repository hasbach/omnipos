import React, { useEffect, useRef, useState } from 'react';
import { Camera, X } from 'lucide-react';
import { useI18n } from '../intl/index';

export interface ScanAnswer { ok: boolean; text: string }

const WANTED = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'codabar', 'qr_code'];

/** Watches the video and reports every code it reads. Uses the phone's own reader where there is one
 *  (Android Chrome); iPhone, iPad and the rest load the bundled reader. Returns how to stop. */
async function readCodes(video: HTMLVideoElement, stream: MediaStream, onCode: (code: string) => void): Promise<() => void> {
  const Native = (window as any).BarcodeDetector;
  const supported: string[] = Native ? await Native.getSupportedFormats().catch(() => []) : [];
  if (supported.includes('ean_13')) {
    const detector = new Native({ formats: WANTED.filter((f) => supported.includes(f)) });
    let stopped = false;
    (async () => {
      while (!stopped) {
        try { for (const found of await detector.detect(video)) if (found.rawValue) onCode(found.rawValue); } catch { /* frame not ready */ }
        await new Promise((r) => setTimeout(r, 120));
      }
    })();
    return () => { stopped = true; };
  }
  const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([import('@zxing/browser'), import('@zxing/library')]);
  const hints = new Map<any, any>([[DecodeHintType.TRY_HARDER, true], [DecodeHintType.POSSIBLE_FORMATS, [
    BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.CODE_128, BarcodeFormat.CODE_39,
    BarcodeFormat.ITF, BarcodeFormat.CODABAR, BarcodeFormat.QR_CODE]]]);
  const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 120, delayBetweenScanSuccess: 300 });
  const controls = await reader.decodeFromStream(stream, video, (result) => { if (result) onCode(result.getText()); });
  return () => controls.stop();
}

/**
 * Full-screen barcode camera: stays open so several items can be scanned in a row. onCode answers what
 * happened with the code ("Cola 330 ml added") and that is shown under the picture.
 */
export default function BarcodeCamera({ onCode, onClose }: { onCode: (code: string) => ScanAnswer; onClose: () => void }) {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement>(null);
  const handler = useRef(onCode);
  handler.current = onCode;
  const last = useRef({ code: '', at: 0 });
  const [answer, setAnswer] = useState<ScanAnswer | null>(null);
  const [problem, setProblem] = useState('');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let stream: MediaStream | null = null, stop: (() => void) | null = null, closed = false;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) { setProblem(t('cam_unavailable', 'This device or page gives no access to a camera. Open the monitor with its https address.')); return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      } catch (e: any) {
        if (!closed) setProblem(e?.name === 'NotAllowedError'
          ? t('cam_denied', 'The camera is blocked. Allow it for this page in the browser settings, then try again.')
          : t('cam_missing', 'No camera was found on this device.'));
        return;
      }
      const video = videoRef.current;
      if (closed || !video) { stream.getTracks().forEach((x) => x.stop()); return; }
      video.srcObject = stream;
      await video.play().catch(() => {});
      setReady(true);
      const seen = (code: string) => {
        const now = Date.now();
        // The same code stays in view for a while: count it once until it has been away for a moment.
        const repeat = last.current.code === code && now - last.current.at < 1500;
        last.current = { code, at: now };
        if (closed || repeat) return;
        const result = handler.current(code.trim());
        setAnswer(result);
        try { navigator.vibrate?.(result.ok ? 60 : [60, 60, 60]); } catch { /* not supported */ }
      };
      try { const s = await readCodes(video, stream, seen); if (closed) s(); else stop = s; }
      catch { if (!closed) setProblem(t('cam_reader_failed', 'The barcode reader could not start. Check the connection and try again.')); }
    })();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { closed = true; stop?.(); stream?.getTracks().forEach((x) => x.stop()); window.removeEventListener('keydown', onKey); };
  }, []);

  return (
    <div role="dialog" aria-modal="true" aria-label={t('cam_title', 'Scan a barcode')} className="fixed inset-0 z-50 flex flex-col bg-black text-white">
      <div className="flex items-center justify-between gap-3 p-4">
        <span className="flex items-center gap-2 text-sm font-bold"><Camera size={18} /> {t('cam_title', 'Scan a barcode')}</span>
        <button type="button" autoFocus onClick={onClose} aria-label={t('web_close', 'Close')} className="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 cursor-pointer"><X size={20} /></button>
      </div>
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <video ref={videoRef} muted playsInline className="h-full w-full object-cover" />
        {ready && !problem && <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-40 w-4/5 max-w-md rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
        </div>}
        {problem && <p role="alert" className="absolute inset-0 flex items-center justify-center p-8 text-center text-sm">{problem}</p>}
      </div>
      <div className="p-4 pb-6 space-y-3">
        <p role="status" className={`min-h-12 rounded-xl px-4 py-3 text-center text-sm font-bold ${!answer ? 'bg-white/10' : answer.ok ? 'bg-emerald-600' : 'bg-red-600'}`}>
          {answer?.text || t('cam_hint', 'Hold the barcode inside the frame')}
        </p>
        <button type="button" onClick={onClose} className="h-12 w-full rounded-xl bg-white font-bold text-black cursor-pointer">{t('cam_done', 'Done')}</button>
      </div>
    </div>
  );
}
